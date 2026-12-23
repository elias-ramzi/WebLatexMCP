/**
 * A record key that says which bibliography backend it names. `search_references`
 * returns keys in this shape (`source:id`) and `add_citation` parses them to route
 * the fetch.
 *
 * Every id here is later interpolated into a request URL path by the service layer,
 * so validation is a security boundary, not a convenience: this module never returns a
 * partially-validated value. Pure — no fs, no network, no process/env access.
 */

export const REFERENCE_SOURCES = ['crossref', 'openalex'] as const;
export type ReferenceSourceId = (typeof REFERENCE_SOURCES)[number];

export interface ParsedRecordKey {
  source: ReferenceSourceId;
  id: string;
}

/**
 * True when an already-stripped **record key** (not a URL — see `hasDotSegment` for that, a
 * different input shape with a different contract) contains a path segment that is exactly `.`
 * or exactly `..`.
 *
 * Both spellings, because both are rewritten away downstream. `..` is the traversal case; a
 * lone `.` cannot ascend, but it is the same silent-rewrite failure this module refuses on the
 * URL route: every id here is interpolated into a request path, and Crossref's per-segment
 * `encodeURIComponent` does not stop `.` (`encodeURIComponent('.')` is `'.'`).
 *
 * Per *segment*, never `includes('.')`: a dot **inside** a segment is what real identifiers are
 * made of (`10.1109/CVPR.2016.90`), and only a whole segment is a dot segment.
 */
function hasDotSegmentInKey(key: string): boolean {
  return key.split('/').some((segment) => segment === '.' || segment === '..');
}

/**
 * A DOI's registrant + suffix. DOIs legitimately contain `/`, so the explicit dot-segment check
 * below (not this allowlist) is what rejects traversal.
 *
 * The suffix class is an explicit allowlist, not a negated one, so a reader can see exactly
 * what is admitted — and it has to cover what registrars actually mint, because
 * `CrossrefService.search` emits `formatRecordKey('crossref', item.DOI)` for whatever DOI the
 * API returned: anything this rejects is a key the server prints and then refuses one
 * `add_citation` later. SICI-class DOIs alone need `()`, `<>`, `:`, `;` and `#`
 * (`10.1002/(SICI)1097-0142(19960101)77:1<50::AID-CNCR10>3.0.CO;2-#`), and `,`, `'`, `~`, `*`,
 * `!`, `$`, `=`, `@` all occur in the wild.
 *
 * Three things stay out, deliberately:
 *   - whitespace and control characters — a DOI never contains them, and they are what would
 *     let a header or a second path component be smuggled into a request;
 *   - `%` — this is the load-bearing one. It is what stops a double-encoded `%252e%252e` from
 *     decoding, downstream, into the `..` the explicit check looks for; the check runs on the
 *     literal string, so it can only see traversal that is already literal. Nothing needs `%`
 *     to survive: `CrossrefService.fetchBibtex` per-segment `encodeURIComponent`s the DOI
 *     before it reaches a URL, so a genuine `%` in a suffix round-trips as `%25` anyway.
 * Widening this class further is a security decision, not a convenience one — `%` especially.
 */
const DOI_KEY = /^10\.\d{4,9}\/[A-Za-z0-9._;()/:<>+,'~*!$=@#[\]-]+$/i;

/** Loose "this looks like someone attempting a DOI" shape — deliberately looser than
 * `DOI_KEY` (1+ digits, not 4-9), so a too-short registrant is routed to crossref
 * validation (and rejected there with a specific reason). */
const DOI_ATTEMPT = /^10\.\d+\//;

const OPENALEX_KEY = /^W\d+$/i;

/** Loose "this looks like someone attempting an OpenAlex id" shape, claimed for strict validation. */
const OPENALEX_ATTEMPT = /^w(?:\d[^/]*)?$/i;

/**
 * The hosts `tryParseUrl` routes, spelled without a scheme — see the retry in `tryParseUrl`.
 * The optional trailing dot matches the one `tryParseUrl` strips from `url.hostname`.
 */
const SCHEMELESS_KNOWN_HOST =
  /^(?:doi\.org|dx\.doi\.org|api\.crossref\.org|openalex\.org|api\.openalex\.org)\.?\//i;

const REFERENCE_SOURCE_SET: ReadonlySet<string> = new Set(REFERENCE_SOURCES);

function isReferenceSource(value: string): value is ReferenceSourceId {
  return REFERENCE_SOURCE_SET.has(value);
}

function acceptedFormsMessage(input: string): string {
  return (
    `"${input}" is not a valid reference key. Accepted forms: a source-prefixed key ` +
    `(${REFERENCE_SOURCES.map((s) => `"${s}:<id>"`).join(', ')}, or "doi:<doi>" as an ` +
    `alias for crossref), a bare DOI (e.g. "10.1109/CVPR.2016.90"), a bare OpenAlex work id ` +
    `(e.g. "W2194775991"), or a recognised URL (doi.org/<doi>, dx.doi.org/<doi>, ` +
    `api.crossref.org/works/<doi>, openalex.org/<id> or api.openalex.org/works/<id>).`
  );
}

/** Validate a DOI strictly. The suffix's case is never touched — only the *decision* to
 * treat a string as a DOI is made case-insensitively; the returned id is verbatim. */
function normalizeDoi(raw: string, original: string): string {
  const id = raw.trim();
  if (!id || hasDotSegmentInKey(id) || !DOI_KEY.test(id)) {
    throw new Error(acceptedFormsMessage(original));
  }
  return id;
}

/**
 * Validate a bare DOI (no prefix, no URL) by the same strict rule a `crossref:` key's id is held
 * to, returning it verbatim. For a backend that is handed a DOI rather than a record key —
 * DataCite's BibTeX fetch, reached with a DOI the resolver already holds — so it interpolates
 * nothing this boundary has not judged.
 */
export function parseDoi(raw: string): string {
  return normalizeDoi(raw, raw);
}

/** Validate an OpenAlex work id, normalising only the leading `W` to uppercase. */
function normalizeOpenAlex(raw: string, original: string): string {
  const id = raw.trim();
  if (!id || !OPENALEX_KEY.test(id)) {
    throw new Error(acceptedFormsMessage(original));
  }
  return 'W' + id.slice(1);
}

function normalizeBySource(source: ReferenceSourceId, raw: string, original: string): string {
  switch (source) {
    case 'crossref':
      return normalizeDoi(raw, original);
    case 'openalex':
      return normalizeOpenAlex(raw, original);
  }
}

/**
 * Decode a URL path, so an *encoded separator* still goes through the same validation
 * everything else does: `..%2f..%2fetc` is a single path segment as far as the URL parser is
 * concerned, so it survives into `url.pathname` intact and only decoding turns it back into
 * the `..` the guards look for.
 */
function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * True when the *raw* path of `input` contains a dot segment, in any spelling WHATWG `URL`
 * recognises (`.`, `..`, and their `%2e` forms, case-insensitively).
 *
 * This has to be judged on the raw input, because the parser collapses such a segment before
 * `url.pathname` exists. Special schemes treat `\` as a path separator too, so split on both.
 * Deliberately narrow: it asks only "is there a dot segment here", never "does the parsed path
 * equal the raw one" — the parser also percent-encodes `<`, `>` and friends, which real SICI DOI
 * URLs carry.
 */
function hasDotSegment(input: string): boolean {
  const afterScheme = input.replace(/^[A-Za-z][A-Za-z0-9+.-]*:/, '');
  const afterAuthority = afterScheme.replace(/^[/\\]{2}[^/\\?#]*/, '');
  const rawPath = afterAuthority.split(/[?#]/)[0] ?? '';
  return rawPath.split(/[/\\]/).some((segment) => {
    const decoded = decodeSegment(segment).toLowerCase();
    return decoded === '.' || decoded === '..';
  });
}

/** Route a recognised URL to its backend by host. Returns `null` only for input that isn't an
 * absolute `http(s)` URL at all (a `scopus:123`-shaped prefix, a bare DOI/OpenAlex id) — the
 * caller falls through to the bare-key checks, which throw if nothing else matches either. An
 * `http(s)` URL this module doesn't recognise throws rather than returning `null`. */
function tryParseUrl(trimmed: string, original: string): ParsedRecordKey | null {
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    if (!SCHEMELESS_KNOWN_HOST.test(trimmed)) return null;
    try {
      url = new URL(`https://${trimmed}`);
    } catch {
      return null;
    }
  }
  const isHttp = url.protocol === 'http:' || url.protocol === 'https:';
  // Refuse before routing, not after: a dot segment is already gone from `url.pathname`.
  if (hasDotSegment(trimmed)) {
    throw new Error(acceptedFormsMessage(original));
  }
  if (!isHttp) return null;
  // A single trailing dot is the fully-qualified spelling of the same host.
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const path = decodeSegment(url.pathname.replace(/^\/+/, ''));

  // A DOI may legitimately contain `#` (the Wiley/AGU SICI class ends `3.0.CO;2-#`) and `?`,
  // and `URL` reads everything from either as a fragment or a query — so `url.pathname`
  // silently hands back a *truncated* DOI that names a different, perfectly valid record.
  // Refuse instead: the bare and `crossref:`-prefixed forms carry the same DOI losslessly.
  if (host === 'doi.org' || host === 'dx.doi.org') {
    if (trimmed.includes('#') || trimmed.includes('?')) {
      throw new Error(acceptedFormsMessage(original));
    }
    return { source: 'crossref', id: normalizeDoi(path, original) };
  }
  if (host === 'api.crossref.org') {
    if (trimmed.includes('#') || trimmed.includes('?')) {
      throw new Error(acceptedFormsMessage(original));
    }
    const match = path.match(/^works\/(.+)$/i);
    if (!match?.[1]) throw new Error(acceptedFormsMessage(original));
    return { source: 'crossref', id: normalizeDoi(match[1], original) };
  }
  if (host === 'openalex.org') {
    return { source: 'openalex', id: normalizeOpenAlex(path, original) };
  }
  if (host === 'api.openalex.org') {
    const match = path.match(/^works\/(.+)$/i);
    if (!match?.[1]) throw new Error(acceptedFormsMessage(original));
    return { source: 'openalex', id: normalizeOpenAlex(match[1], original) };
  }
  throw new Error(acceptedFormsMessage(original));
}

/**
 * Parse any of the accepted record key forms — source-prefixed (`crossref:...`, `openalex:...`,
 * or `doi:...` as a crossref alias), a recognised URL, a bare DOI, or a bare OpenAlex id — into
 * a `{source, id}` pair with `id` validated for its source. Throws on anything that validates for
 * no source; never returns a partially-validated value.
 */
export function parseRecordKey(input: string): ParsedRecordKey {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error(acceptedFormsMessage(input));
  }

  const prefixMatch = trimmed.match(/^([A-Za-z]+):([\s\S]*)$/);
  if (prefixMatch) {
    const prefix = (prefixMatch[1] ?? '').toLowerCase();
    const rest = prefixMatch[2] ?? '';
    if (prefix === 'doi') {
      return { source: 'crossref', id: normalizeDoi(rest, input) };
    }
    if (isReferenceSource(prefix)) {
      return { source: prefix, id: normalizeBySource(prefix, rest, input) };
    }
    // Not a recognised source prefix — it may still be a URL scheme (e.g. "https:").
  }

  const fromUrl = tryParseUrl(trimmed, input);
  if (fromUrl) return fromUrl;

  if (DOI_ATTEMPT.test(trimmed)) {
    return { source: 'crossref', id: normalizeDoi(trimmed, input) };
  }
  if (OPENALEX_ATTEMPT.test(trimmed)) {
    return { source: 'openalex', id: normalizeOpenAlex(trimmed, input) };
  }
  throw new Error(acceptedFormsMessage(input));
}

/** Format a `{source, id}` pair as the `source:id` string `parseRecordKey` accepts back. */
export function formatRecordKey(source: ReferenceSourceId, id: string): string {
  return `${source}:${id}`;
}
