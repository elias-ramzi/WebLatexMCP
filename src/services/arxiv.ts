/**
 * Minimal client for the public arXiv API (https://export.arxiv.org/api/query), used as a
 * separate author-verification stream alongside Crossref and OpenAlex.
 *
 * arXiv returns Atom XML directly from preprint submissions — including the complete author list
 * straight from the authors, even before (or without) a conference/journal DOI. It does NOT serve
 * canonical BibTeX and is NOT a `ReferenceSourceId` for `add_citation`:
 *
 * - Use `search_arxiv` to look up a paper on arXiv and verify its full author list (and submission
 *   date, comments, or journal_ref when recorded).
 * - Use `search_references` (Crossref / OpenAlex) to verify published venues and DOIs, and
 *   `add_citation` to append canonical BibTeX verbatim.
 *
 * A `<arxiv:doi>` field is returned ONLY when arXiv's Atom entry explicitly includes one — never
 * synthesized from the arXiv id.
 *
 * Keeping the fetch injectable lets unit tests feed canned Atom XML responses with no network.
 */

import { getServerVersion } from '../lib/version.js';
import {
  BODY_EXCERPT,
  REQUEST_TIMEOUT_MS,
  BackendUnavailableError,
  fetchOrUnavailable,
  readBodyOrUnavailable,
  httpHint,
  type FetchLike,
} from './referenceBackend.js';

export type { FetchResponse, FetchLike } from './referenceBackend.js';

const SERVICE = 'arXiv';

const DEFAULT_BASE_URL = 'https://export.arxiv.org/api/query';
const USER_AGENT_URL = '+https://github.com/elias-ramzi/WebLatexMCP';

/** One preprint returned by the arXiv Atom API. */
export interface ArxivHit {
  /** Base arXiv identifier without the version suffix (e.g. "1706.03762" or "hep-th/9901001"). */
  arxivId: string;
  /** Entry version when arXiv included one (e.g. 7 for "1706.03762v7"). */
  version?: number;
  title: string;
  /** Complete author list from the Atom `<entry>`, in the order arXiv lists them. */
  authors: string[];
  /** Four-digit UTC year parsed from `<published>`, when present. */
  year?: number;
  /** Submission date (`YYYY-MM-DD`) parsed from `<published>`, when present. */
  published?: string;
  /** Last update date (`YYYY-MM-DD`) parsed from `<updated>`, when present. */
  updated?: string;
  primaryCategory?: string;
  journalRef?: string;
  comment?: string;
  /** Publisher DOI ONLY when explicitly listed in `<arxiv:doi>`; never synthesized. */
  doi?: string;
  /** Canonical abstract page URL on arxiv.org. */
  url: string;
}

const MODERN_ID_RE = /^(\d{4}\.\d{4,5})(?:v(\d+))?$/i;
const LEGACY_ID_RE = /^([a-z-]+(?:\.[A-Z]{2})?\/\d{7})(?:v(\d+))?$/i;
const ARXIV_URL_RE = /^https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\/([^\s?#]+?)(?:\.pdf)?$/i;

/**
 * If `raw` names a specific arXiv paper id (bare, `arXiv:`-prefixed, or an `arxiv.org/abs|pdf/`
 * URL), return the normalized id (preserving an explicit version suffix when given). Otherwise
 * return `null` so the caller runs a free-text search.
 */
export function parseArxivId(raw: string): string | null {
  let candidate = raw.trim();
  const urlMatch = ARXIV_URL_RE.exec(candidate);
  if (urlMatch?.[1]) {
    candidate = urlMatch[1];
  } else {
    candidate = candidate.replace(/^arxiv:\s*/i, '').trim();
  }
  if (MODERN_ID_RE.test(candidate) || LEGACY_ID_RE.test(candidate)) {
    return candidate;
  }
  return null;
}

/** Split an arXiv `<id>` URL or id string into base id, optional version, and abstract URL. */
function parseEntryId(rawId: string): { arxivId: string; version?: number; url: string } | null {
  const cleaned = rawId
    .trim()
    .replace(/^https?:\/\/(?:www\.)?arxiv\.org\/abs\//i, '')
    .replace(/^arxiv:\s*/i, '')
    .trim();
  const modern = MODERN_ID_RE.exec(cleaned);
  if (modern?.[1]) {
    const version = modern[2] !== undefined ? Number(modern[2]) : undefined;
    const suffix = version !== undefined ? `v${version}` : '';
    return {
      arxivId: modern[1],
      ...(version !== undefined && Number.isFinite(version) ? { version } : {}),
      url: `https://arxiv.org/abs/${modern[1]}${suffix}`,
    };
  }
  const legacy = LEGACY_ID_RE.exec(cleaned);
  if (legacy?.[1]) {
    const version = legacy[2] !== undefined ? Number(legacy[2]) : undefined;
    const suffix = version !== undefined ? `v${version}` : '';
    return {
      arxivId: legacy[1],
      ...(version !== undefined && Number.isFinite(version) ? { version } : {}),
      url: `https://arxiv.org/abs/${legacy[1]}${suffix}`,
    };
  }
  return null;
}

/** Decode XML character entities (the five predefined names plus numeric references). */
function decodeXml(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (match, entity: string) => {
    switch (entity) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default: {
        const code = entity.startsWith('#x')
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10);
        if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return match;
        return String.fromCodePoint(code);
      }
    }
  });
}

/** Collapse internal whitespace (arXiv titles and author names frequently wrap across lines). */
function cleanText(raw: string): string {
  return decodeXml(raw).replace(/\s+/g, ' ').trim();
}

/** Extract the text of the first `<tag>...</tag>` inside `block`, or `undefined` when absent. */
function firstTag(block: string, tag: string): string | undefined {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, 'i').exec(block);
  if (!match?.[1]) return undefined;
  const cleaned = cleanText(match[1]);
  return cleaned || undefined;
}

/** Extract the value of `attr="..."` (or single-quoted) on the first self-closing/opening `<tag>`. */
function firstTagAttr(block: string, tag: string, attr: string): string | undefined {
  const escapedTag = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedAttr = attr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const tagMatch = new RegExp(`<${escapedTag}(\\s[^>]*?)\\/?>`, 'i').exec(block);
  if (!tagMatch?.[1]) return undefined;
  const attrMatch = new RegExp(`${escapedAttr}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(
    tagMatch[1],
  );
  const value = attrMatch?.[1] ?? attrMatch?.[2];
  if (!value) return undefined;
  const cleaned = cleanText(value);
  return cleaned || undefined;
}

/** Extract all author `<name>` strings from `<author>...</author>` blocks in order. */
function parseAuthors(entry: string): string[] {
  const authors: string[] = [];
  for (const match of entry.matchAll(/<author(?:\s[^>]*)?>([\s\S]*?)<\/author>/gi)) {
    const name = firstTag(match[1] ?? '', 'name');
    if (name) authors.push(name);
  }
  return authors;
}

/** Parse ISO date prefix (`YYYY-MM-DD`) and 4-digit year from an Atom timestamp. */
function parseDate(raw: string | undefined): { date?: string; year?: number } {
  if (!raw) return {};
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw.trim());
  if (!match) return {};
  const year = Number(match[1]);
  return {
    date: `${match[1]}-${match[2]}-${match[3]}`,
    ...(Number.isFinite(year) ? { year } : {}),
  };
}

/** Build an arXiv `search_query` string from free text (title words, author surnames). */
function buildSearchQuery(query: string): string {
  // Strip Lucene/arXiv query syntax punctuation so titles like "Foo (Bar): Baz" search cleanly.
  const terms = query
    .replace(/[()[\]{}"\\:]+/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && !/^(AND|OR|ANDNOT)$/i.test(t));
  if (terms.length === 0) {
    throw new Error('arXiv search query must contain at least one search term.');
  }
  return terms.map((t) => `all:${t}`).join(' AND ');
}

/** Reject HTML pages or non-Atom bodies with `BackendUnavailableError`. */
function assertAtomFeed(body: string, what: string): void {
  const head = body.trimStart();
  if (/<feed(?:\s|>)/i.test(head)) return;
  const challenge = /not a bot|proof[- ]of[- ]work|anubis/i.test(head.slice(0, 2000));
  const isHtml = /^<(?:!doctype\s+html|html)/i.test(head);
  throw new BackendUnavailableError(
    SERVICE,
    `${SERVICE} answered ${what} with ${isHtml ? 'an HTML page' : 'unexpected content'} instead of an Atom feed` +
      (challenge ? `, and it looks like an anti-bot challenge.` : '.') +
      ' Body began: ' +
      JSON.stringify(head.slice(0, BODY_EXCERPT)),
  );
}

/** Parse an arXiv Atom XML response into structured hits. */
export function parseArxivFeed(xml: string, what = 'search'): ArxivHit[] {
  assertAtomFeed(xml, what);
  const hits: ArxivHit[] = [];
  for (const match of xml.matchAll(/<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi)) {
    const entry = match[1] ?? '';
    const rawId = firstTag(entry, 'id');
    if (rawId && /arxiv\.org\/api\/errors#/i.test(rawId)) {
      const summary = firstTag(entry, 'summary') ?? firstTag(entry, 'title') ?? 'unknown error';
      throw new Error(`arXiv API error: ${summary}`);
    }
    if (!rawId) continue;
    const parsedId = parseEntryId(rawId);
    if (!parsedId) continue;
    const title = firstTag(entry, 'title');
    if (!title) continue;
    const authors = parseAuthors(entry);
    const published = parseDate(firstTag(entry, 'published'));
    const updated = parseDate(firstTag(entry, 'updated'));
    const primaryCategory =
      firstTagAttr(entry, 'arxiv:primary_category', 'term') ??
      firstTagAttr(entry, 'category', 'term');
    const journalRef = firstTag(entry, 'arxiv:journal_ref');
    const comment = firstTag(entry, 'arxiv:comment');
    const doi = firstTag(entry, 'arxiv:doi');
    hits.push({
      arxivId: parsedId.arxivId,
      ...(parsedId.version !== undefined ? { version: parsedId.version } : {}),
      title,
      authors,
      ...(published.year !== undefined ? { year: published.year } : {}),
      ...(published.date ? { published: published.date } : {}),
      ...(updated.date ? { updated: updated.date } : {}),
      ...(primaryCategory ? { primaryCategory } : {}),
      ...(journalRef ? { journalRef } : {}),
      ...(comment ? { comment } : {}),
      ...(doi ? { doi } : {}),
      url: parsedId.url,
    });
  }
  return hits;
}

export class ArxivService {
  readonly id = 'arxiv';
  readonly name = SERVICE;

  private readonly fetchImpl: FetchLike;
  private readonly baseUrl: string;
  private readonly contactEmail: string | undefined;

  constructor(fetchImpl?: FetchLike, opts: { baseUrl?: string; contactEmail?: string } = {}) {
    this.fetchImpl =
      fetchImpl ??
      ((url, init) =>
        fetch(url, { headers: init?.headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }));
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.contactEmail = opts.contactEmail;
  }

  private headers(): Record<string, string> {
    const contact = this.contactEmail ? `; mailto:${this.contactEmail}` : '';
    return {
      Accept: 'application/atom+xml, application/xml, text/xml',
      'User-Agent': `WebLatexMCP/${getServerVersion()} (${USER_AGENT_URL}${contact})`,
    };
  }

  /**
   * Look up papers on arXiv by free-text query (title words, author surnames) or directly by arXiv
   * id / URL. Returns matching preprints with their complete author list.
   */
  async search(query: string, opts: { maxResults?: number } = {}): Promise<ArxivHit[]> {
    const trimmed = query.trim();
    if (!trimmed) {
      throw new Error('arXiv search query must not be empty.');
    }
    const maxResults = Math.min(Math.max(Math.trunc(opts.maxResults ?? 5), 1), 30);
    const id = parseArxivId(trimmed);
    const url = new URL(this.baseUrl);
    if (id !== null) {
      url.searchParams.set('id_list', id);
    } else {
      url.searchParams.set('search_query', buildSearchQuery(trimmed));
      url.searchParams.set('start', '0');
      url.searchParams.set('max_results', String(maxResults));
    }

    const what = id !== null ? `arXiv id "${id}"` : `search "${trimmed}"`;
    const res = await fetchOrUnavailable(
      SERVICE,
      this.fetchImpl,
      url.toString(),
      { headers: this.headers() },
      what,
    );
    if (!res.ok) {
      throw new BackendUnavailableError(
        SERVICE,
        `${SERVICE} ${what} failed (${res.status} ${res.statusText}).${httpHint(SERVICE, res.status, 'query')}`,
      );
    }
    const body = await readBodyOrUnavailable(SERVICE, res, what);
    return parseArxivFeed(body, what);
  }
}
