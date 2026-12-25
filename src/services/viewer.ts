import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import type { Comment, NewComment } from './commentStore.js';
import type { NewSharedComment, SharedCommentThread } from './sharedCommentStore.js';
import type { ResolvedRoot } from '../lib/rootFile.js';
import { renderMarkdown } from '../lib/markdownRender.js';
import { isViewableDocument, normalizeDocPath, resolveDocLine } from '../lib/docComments.js';
import { splitLines } from '../lib/lines.js';
import { sendStaticFile } from '../lib/staticFiles.js';
import { quoteId } from '../lib/projectId.js';
import { isLoopbackHost } from '../lib/loopbackHost.js';
import type { SyncTexView } from '../lib/synctexReader.js';
import type { SyncTexLocation } from './synctex.js';

/**
 * A lazily-started localhost web server that shows a project's compiled PDF in the browser and
 * hot-reloads it on every compile. Aimed at Claude Desktop, which has no PDF surface: instead of
 * squeezing rasterized page images through the tool-result channel (size-capped, and not reliably
 * rendered in the transcript), the `viewer` tool hands back a `http://127.0.0.1:<port>/p/<id>` URL
 * the user opens once.
 *
 * The page is a small viewer built on pdf.js's virtualized `PDFViewer` component (the engine
 * Firefox ships): it renders only visible pages, and polls a version endpoint so that when
 * `compile` writes a fresh PDF it reloads the document **in place, preserving the current page and
 * scroll position** — a plain `<embed>` can't do that (no scroll/page API). pdf.js's own assets
 * are served from the bundled `pdfjs-dist` package under `/pdfjs/`.
 *
 * Bound to loopback only — the PDF never leaves the machine. Started on demand from the tool (not
 * at boot), so no listener exists until the user asks for the viewer.
 */

/**
 * What one root resolution tells the viewer about a project: the PDF it shows (null when nothing
 * is compiled yet) and the root it follows (null when that cannot be told — not cloned, no .tex).
 */
export interface ViewerLocation {
  pdf: string | null;
  root: ResolvedRoot | null;
}

export interface ViewerDeps {
  /** Known project ids, for routing/validation (configured + runtime-registered). */
  knownIds(): string[];
  /**
   * The project's current PDF and the root it was located from, from ONE root resolution — the
   * page polls `/version` every 1.5 s, and while nothing is built that request needs both (the
   * 404 names the root), so resolving the root once for each (an auto-detection lists the tree
   * and reads .tex files) doubled the work. Never throws: what cannot be told is null.
   */
  locatePdf(id: string): Promise<ViewerLocation>;
  /**
   * The root whose build the viewer shows — the registered `rootFile`, else the auto-detected one
   * — or null when it cannot be told (not cloned, no .tex). Used only to NAME that root in the
   * `viewer` tool's result ({@link ViewerService.rootFor}), so no PDF is looked for; optional for
   * that reason.
   */
  resolveRoot?(id: string): Promise<ResolvedRoot | null>;
  /** Store a viewer comment (resolving its source location via synctex); returns the stored comment. */
  addComment(id: string, input: NewComment): Promise<Comment>;
  /**
   * Open comments for a project (for the viewer to render markers). `document`: `null` the PDF's
   * only, a string that document's only, `undefined` every surface.
   */
  listComments(id: string, document?: string | null): Comment[];
  /** Edit a comment's note; returns the updated comment or null if not found. */
  updateComment(id: string, commentId: string, note: string): Comment | null;
  /** Delete a single comment; returns whether it existed. */
  deleteComment(id: string, commentId: string): boolean;
  /** Restore the most recently deleted comment of a surface; null if there is nothing to undo. */
  undoDelete(id: string, document?: string | null): Comment | null;
  /**
   * Mark comments resolved (all open ones of the surface when `ids` omitted); returns the count.
   */
  resolveComments(id: string, ids?: string[], document?: string | null): number;
  /**
   * A markdown document of a project, read through the project sandbox for display. Throws an
   * Error whose message is safe to show (it already quotes the path). Absent: the document routes
   * answer 404 "Document viewing is not available.".
   */
  readDocument?(id: string, relPath: string): Promise<ViewerDocument>;
  /** The source line typeset at a point of the PDF (points from the page's top-left), or null. */
  sourceAt?(id: string, page: number, x: number, y: number): Promise<SyncTexLocation | null>;
  /** Where a source line is in the PDF, or null. */
  pageOf?(id: string, file: string, line: number): Promise<SyncTexView | null>;
  /** Store a fully-resolved document comment (its `line` computed by the viewer from the file). */
  addDocComment?(id: string, input: NewComment): Promise<Comment> | Comment;
  /** Optional Git-backed shared comments adapter (`<projectDir>/.weblatexmcp/comments/`). */
  sharedComments?: ViewerSharedComments;
}

/** Git-backed shared comment operations exposed by the viewer HTTP API. */
export interface ViewerSharedComments {
  list(id: string, surface?: string): Promise<SharedCommentThread[]>;
  add(id: string, input: NewSharedComment): Promise<SharedCommentThread>;
  reply(
    id: string,
    threadId: string,
    input: { text: string; author?: string },
  ): Promise<SharedCommentThread | null>;
  setResolved(
    id: string,
    threadId: string,
    resolved: boolean,
    by?: string,
  ): Promise<SharedCommentThread | null>;
  remove(id: string, threadId: string): Promise<boolean>;
  author(id: string): Promise<string>;
}

/** A markdown document of a project, read through the project sandbox for display. */
export interface ViewerDocument {
  path: string;
  text: string;
}

/** Longest document path the viewer accepts in `?path=`. */
const MAX_DOC_PATH_CHARS = 1024;
/** Longest quote stored with a document or PDF comment (the page sends no more). */
const MAX_DOC_QUOTE_CHARS = 2000;
/** Longest note stored with a PDF comment (matches `sharedCommentStore.ts`). */
const MAX_COMMENT_NOTE_CHARS = 8000;
const DOC_UNAVAILABLE = 'Document viewing is not available.';

/** Decode a URL path component, returning null on malformed percent-encoding instead of throwing. */
function safeDecode(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

/**
 * The document page's CSP: its one nonce'd inline script, inline styles, same-origin fetches, and
 * nothing else — no image (the renderer emits none either), no base, no form target.
 */
function docPageCsp(nonce: string): string {
  return (
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; ` +
    `connect-src 'self'; img-src 'none'; base-uri 'none'; form-action 'none'`
  );
}
/** The document route's error page runs nothing at all. */
const DOC_ERROR_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'";

/** Cap on a comment POST body so a bad client can't stream unbounded data into the server. */
const MAX_BODY_BYTES = 256 * 1024;

/** Keep only well-formed `[x1,y1,x2,y2]` finite-number rects (bounded), else undefined. */
function sanitizeRects(raw: unknown): number[][] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const rects = raw
    .filter(
      (r): r is number[] =>
        Array.isArray(r) &&
        r.length === 4 &&
        r.every((n) => typeof n === 'number' && Number.isFinite(n)),
    )
    .slice(0, 500);
  return rects.length ? rects : undefined;
}

/** Root of the installed `pdfjs-dist` package, whose `build/`, `web/`, `cmaps/`… we serve. */
const PDFJS_ROOT = path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));

const NOT_FOUND = 'Not found.\n';

/** Read a request body (bounded) and JSON-parse it; resolves null on overflow or invalid JSON. */
function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let aborted = false;
    req.on('data', (c: Buffer) => {
      if (aborted) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        aborted = true;
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (aborted) return;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}

function escapeHtml(s: string): string {
  return s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
}

/**
 * `value` as a JavaScript literal safe inside an inline `<script>`: JSON, with `<`, `>` and `&`
 * written as `\u003c`… so a `</script>` (or `<!--`) in a project id or a file name cannot end the
 * script, and U+2028/U+2029 escaped for pre-ES2019 parsers. Ids and paths are caller-controlled:
 * Linux allows `a</script>.md` as a file name.
 */
export function jsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(
    /[<>&\u2028\u2029]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

function contentType(file: string): string {
  switch (path.extname(file).toLowerCase()) {
    case '.mjs':
    case '.js':
      return 'text/javascript; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.wasm':
      return 'application/wasm';
    case '.json':
      return 'application/json; charset=utf-8';
    case '.png':
      return 'image/png';
    case '.gif':
      return 'image/gif';
    case '.svg':
      return 'image/svg+xml';
    case '.otf':
      return 'font/otf';
    case '.ttf':
      return 'font/ttf';
    default:
      // .bcmap, .pfb, .icc, and anything else pdf.js fetches as bytes.
      return 'application/octet-stream';
  }
}

/** Top-bar CSS shared by the PDF and document pages (inserted verbatim into each <style>). */
const BAR_CSS = `  #bar { position: absolute; top: 0; left: 0; right: 0; height: 22px; z-index: 5;
    font: 0.8125rem/1.4 -apple-system, system-ui, sans-serif; color: #ddd; background: #111;
    padding: 6px 12px; display: flex; gap: 10px; align-items: center; }
  #bar b { color: #fff; } #msg { color: #9aa; }
  #bar.pdf-bar b, #bar.pdf-bar #msg { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  #dot { width: 8px; height: 8px; border-radius: 50%; background: #3fb950; transition: background .3s; }
  #tools { margin-left: auto; display: flex; gap: 6px; align-items: center; }
  #bar button, #download-pdf { display: inline-flex; align-items: center; justify-content: center;
    font: 0.8125rem/1.3 system-ui, sans-serif; color: #ddd; background: #2a2a2a; border: 1px solid #444;
    border-radius: 4px; padding: 0 8px; height: 20px; cursor: pointer; }
  #bar button:hover, #download-pdf:hover { background: #3a3a3a; }
  #download-pdf { box-sizing: border-box; text-decoration: none; }
  #zlvl { color: #9aa; min-width: 40px; text-align: center; font-variant-numeric: tabular-nums; cursor: default; }`;

/**
 * Framed with `?embed=1` (the WebLatexMCP UI, cc-servers' LaTeX tab), a page takes its frame's
 * colours: the parent sends `{type: "cc-theme", vars, scheme}` (cc-servers' message to the apps it
 * frames) once the page posts `wlm-ready`. Only the bar and the background change, and only values
 * that look like colours are taken; a page not framed, or framed without `embed=1`, looks as before.
 */
// The pages sit on the frame's line colour, not its background: a white page on a white
// background would lose its edges in a light theme.
const EMBED_CSS = `  :root[data-embed] html, :root[data-embed] body { background: var(--wlm-line); }
  :root[data-embed] #bar { background: var(--wlm-panel); color: var(--wlm-text);
    box-shadow: inset 0 -1px 0 var(--wlm-line); }
  :root[data-embed] #bar b { color: var(--wlm-text); }
  :root[data-embed] #msg, :root[data-embed] #zlvl, :root[data-embed] #pagetotal, :root[data-embed] #empty { color: var(--wlm-muted); }
  :root[data-embed] #bar button, :root[data-embed] #download-pdf, :root[data-embed] #pageinput {
    background: var(--wlm-bg); color: var(--wlm-text); border-color: var(--wlm-line); }
  :root[data-embed] #bar.pdf-bar { gap: 8px; padding: 6px 10px; }
  :root[data-embed] #bar.pdf-bar b, :root[data-embed] #bar.pdf-bar #download-pdf { display: none; }
  :root[data-embed] #bar.pdf-bar #msg { display: none; font-size: 0.75rem; }
  :root[data-embed] #bar.pdf-bar #msg.show { display: inline; }
  :root[data-embed] #bar.pdf-bar #dot { flex: none; width: 7px; height: 7px; }
  :root[data-embed] #bar.pdf-bar #tools { margin-left: auto; gap: 4px; }
  :root[data-embed] #bar.pdf-bar button { height: 22px; line-height: 1.35; font-size: 0.75rem;
    transition: background .15s ease, color .15s ease, border-color .15s ease, filter .15s ease; }
  :root[data-embed] #bar.pdf-bar #outlinetoggle,
  :root[data-embed] #bar.pdf-bar #findtoggle,
  :root[data-embed] #bar.pdf-bar #zout,
  :root[data-embed] #bar.pdf-bar #zin,
  :root[data-embed] #bar.pdf-bar #fit {
    display: inline-flex; align-items: center; justify-content: center;
    background: transparent; border: 1px solid transparent; border-radius: 7px;
    color: var(--wlm-muted); padding: 0 6px; min-width: 22px; }
  :root[data-embed] #bar.pdf-bar #outlinetoggle:hover,
  :root[data-embed] #bar.pdf-bar #findtoggle:hover,
  :root[data-embed] #bar.pdf-bar #zout:hover,
  :root[data-embed] #bar.pdf-bar #zin:hover,
  :root[data-embed] #bar.pdf-bar #fit:hover {
    background: color-mix(in srgb, var(--wlm-text) 10%, transparent); color: var(--wlm-text); }
  :root[data-embed] #bar.pdf-bar #outlinetoggle.on,
  :root[data-embed] #bar.pdf-bar #findtoggle.on {
    background: color-mix(in srgb, var(--wlm-accent, light-dark(#b54c2c, #e3825f)) 16%, transparent);
    border-color: color-mix(in srgb, var(--wlm-accent, light-dark(#b54c2c, #e3825f)) 32%, transparent);
    color: var(--wlm-accent-text, var(--wlm-accent, light-dark(#9f3f22, #f09978))); }
  :root[data-embed] #bar.pdf-bar #ctoggle {
    display: inline-flex; align-items: center; gap: 4px; margin-left: 8px;
    background: color-mix(in srgb, var(--wlm-text) 6%, transparent);
    border: 1px solid transparent; border-radius: 99px; color: var(--wlm-text); padding: 0 9px; }
  :root[data-embed] #bar.pdf-bar #ctoggle:hover {
    background: color-mix(in srgb, var(--wlm-text) 12%, transparent); }
  :root[data-embed] #bar.pdf-bar #ctoggle.has-comments {
    background: var(--wlm-annotate-bg, light-dark(#fef0d5, #3b2c12));
    border-color: color-mix(in srgb, var(--wlm-annotate, light-dark(#8a4f00, #f5be62)) 35%, transparent);
    color: var(--wlm-annotate, light-dark(#8a4f00, #f5be62)); }
  :root[data-embed] #bar.pdf-bar #ctoggle.has-comments:hover {
    background: color-mix(in srgb, var(--wlm-annotate, light-dark(#8a4f00, #f5be62)) 24%, transparent); }
  :root[data-embed] #bar.pdf-bar #ctoggle.on {
    background: var(--wlm-annotate-bg, light-dark(#fef0d5, #3b2c12));
    border-color: color-mix(in srgb, var(--wlm-annotate, light-dark(#8a4f00, #f5be62)) 55%, transparent);
    color: var(--wlm-annotate, light-dark(#8a4f00, #f5be62)); }
  :root[data-embed] #bar.pdf-bar #ccount { font-variant-numeric: tabular-nums; font-weight: 600; }
  :root[data-embed] #bar.pdf-bar #stoggle {
    display: inline-flex; align-items: center; gap: 4px; margin-left: 4px;
    background: color-mix(in srgb, var(--wlm-text) 6%, transparent);
    border: 1px solid transparent; border-radius: 99px; color: var(--wlm-text); padding: 0 9px; }
  :root[data-embed] #bar.pdf-bar #stoggle:hover {
    background: color-mix(in srgb, var(--wlm-text) 12%, transparent); }
  :root[data-embed] #bar.pdf-bar #stoggle.has-shared {
    background: var(--wlm-comment-bg, light-dark(#e8e7fb, #252647));
    border-color: color-mix(in srgb, var(--wlm-comment, light-dark(#3730a3, #b4b9ff)) 38%, transparent);
    color: var(--wlm-comment, light-dark(#3730a3, #b4b9ff)); }
  :root[data-embed] #bar.pdf-bar #stoggle.has-shared:hover {
    background: color-mix(in srgb, var(--wlm-comment, light-dark(#3730a3, #b4b9ff)) 24%, transparent); }
  :root[data-embed] #bar.pdf-bar #stoggle.on {
    background: var(--wlm-comment-bg, light-dark(#e8e7fb, #252647));
    border-color: color-mix(in srgb, var(--wlm-comment, light-dark(#3730a3, #b4b9ff)) 58%, transparent);
    color: var(--wlm-comment, light-dark(#3730a3, #b4b9ff)); }
  :root[data-embed] #bar.pdf-bar #scount { font-variant-numeric: tabular-nums; font-weight: 600; }
  :root[data-embed][data-agent] #bar.pdf-bar #send-comments {
    background: var(--wlm-accent-fill, #a84426); color: var(--wlm-accent-fg, #fff);
    border: 1px solid transparent; border-radius: 99px; min-width: 28px; padding: 0 9px; }
  :root[data-embed][data-agent] #bar.pdf-bar #send-comments:hover:not(:disabled) {
    background: var(--wlm-accent-fill, #a84426); filter: brightness(1.08); }
  :root[data-embed][data-agent] #bar.pdf-bar #send-comments:disabled {
    background: color-mix(in srgb, var(--wlm-text) 7%, transparent);
    color: var(--wlm-muted); border-color: transparent; opacity: .55; }
  :root[data-embed] #bar.pdf-bar #pagewrap {
    margin-left: 8px; height: 22px; box-sizing: border-box; gap: 2px; padding: 0 7px 0 4px;
    background: var(--wlm-bg); border: 1px solid color-mix(in srgb, var(--wlm-line) 75%, transparent);
    border-radius: 99px; font-size: 0.75rem; }
  :root[data-embed] #bar.pdf-bar #pagewrap:focus-within {
    border-color: var(--wlm-accent, light-dark(#b54c2c, #e3825f)); }
  :root[data-embed] #bar.pdf-bar #pageinput {
    width: 28px; height: 18px; padding: 0; border: none; background: transparent;
    color: var(--wlm-text); font-weight: 500; outline: none; }
  :root[data-embed] #bar.pdf-bar #pagetotal { font-size: 0.71875rem; }
  :root[data-embed] #bar.pdf-bar #zout { margin-left: 8px; padding: 0 5px; }
  :root[data-embed] #bar.pdf-bar #zlvl { margin: 0 -2px; min-width: 36px; font-size: 0.75rem; }
  :root[data-embed] #bar.pdf-bar #zin { padding: 0 5px; }
  :root[data-embed] #bar.pdf-bar #fit { margin-left: 2px; }
  :root[data-embed] #bar.pdf-bar button:focus-visible {
    outline: 2px solid var(--wlm-accent, #e3825f); outline-offset: 2px; }
  :root[data-merged-bar] #bar.pdf-bar { display: none; }
  :root[data-merged-bar] #viewerContainer, :root[data-merged-bar] #empty { inset: 0; }
  :root[data-merged-bar] #findbar, :root[data-merged-bar] .wlm-outline,
  :root[data-merged-bar] .wlm-panel, :root[data-merged-bar] #spanel { top: 0; }
  :root[data-embed] #findbar { background: var(--wlm-panel); color: var(--wlm-text); border-color: var(--wlm-line); }
  :root[data-embed] #findinput { background: var(--wlm-bg); color: var(--wlm-text); border-color: var(--wlm-line); }
  :root[data-embed] #findcount { color: var(--wlm-muted); }
  :root[data-embed] #findbar button { background: var(--wlm-bg); color: var(--wlm-text); border-color: var(--wlm-line); }
  :root[data-embed] .wlm-outline { background: var(--wlm-panel); color: var(--wlm-text); border-color: var(--wlm-line); }
  :root[data-embed] .wlm-ohead { background: var(--wlm-panel); color: var(--wlm-muted); border-color: var(--wlm-line); }
  :root[data-embed] .wlm-ohead button { background: var(--wlm-bg); color: var(--wlm-text); border-color: var(--wlm-line); }
  :root[data-embed] .wlm-outline-item:hover { background: var(--wlm-bg); }
  :root[data-embed] .wlm-outline-title, :root[data-embed] .wlm-outline-toggle { color: var(--wlm-text); }
  :root[data-embed] .wlm-outline-empty { color: var(--wlm-muted); }
  :root[data-embed] .wlm-panel { background: var(--wlm-panel); color: var(--wlm-text); border-color: var(--wlm-line); }
  :root[data-embed] .wlm-phead { background: var(--wlm-panel); color: var(--wlm-muted); border-color: var(--wlm-line); }
  :root[data-embed] .wlm-spanel .wlm-phead { color: var(--wlm-comment, light-dark(#3730a3, #b4b9ff)); }
  :root[data-embed] #undodel { color: var(--wlm-text); background: var(--wlm-bg); border-color: var(--wlm-line); }
  :root[data-embed] #undodel:hover { background: color-mix(in srgb, var(--wlm-text) 10%, var(--wlm-bg)); }
  :root[data-embed] #askclaude { background: var(--wlm-accent-fill, #a84426); color: var(--wlm-accent-fg, #fff); border-color: transparent; }
  :root[data-embed] #askclaude:hover { background: var(--wlm-accent-fill, #a84426); filter: brightness(1.08); }
  :root[data-embed] .wlm-hint { color: var(--wlm-muted); }
  :root[data-embed] .wlm-item { border-color: var(--wlm-line); }
  :root[data-embed] .wlm-item:hover { background: color-mix(in srgb, var(--wlm-text) 5%, transparent); }
  :root[data-embed] .wlm-item .loc { color: var(--wlm-accent-text, var(--wlm-accent, light-dark(#9f3f22, #f09978))); }
  :root[data-embed] .wlm-num { color: var(--wlm-annotate, light-dark(#8a4f00, #f5be62)); }
  :root[data-embed] .wlm-item .note:hover { background: color-mix(in srgb, var(--wlm-text) 6%, transparent); }
  :root[data-embed] .wlm-sitem { border-color: var(--wlm-line); }
  :root[data-embed] .wlm-sitem:hover { background: color-mix(in srgb, var(--wlm-comment, light-dark(#3730a3, #b4b9ff)) 8%, transparent); }
  :root[data-embed] .wlm-sitem-loc { color: var(--wlm-comment, light-dark(#3730a3, #b4b9ff)); }
  :root[data-embed] .wlm-sreply-inline input { background: var(--wlm-bg); color: var(--wlm-text); border-color: var(--wlm-line); }
  :root[data-embed] .wlm-sreply-inline button { background: #4f46e5; border-color: #6366f1; color: #fff; }
  :root[data-embed] .wlm-sreply-inline button:hover { background: #4338ca; }
  :root[data-embed] .wlm-pop { background: var(--wlm-panel); color: var(--wlm-text); border-color: var(--wlm-line); }
  :root[data-embed] .wlm-pop .q { color: var(--wlm-muted); border-left-color: var(--wlm-annotate, light-dark(#8a4f00, #f5be62)); }
  :root[data-embed] .wlm-pop textarea { background: var(--wlm-bg); color: var(--wlm-text); border-color: var(--wlm-line); }
  :root[data-embed] .wlm-pop .row button { background: var(--wlm-bg); color: var(--wlm-text); border-color: var(--wlm-line); }
  :root[data-embed] .wlm-pop .row button:hover { background: color-mix(in srgb, var(--wlm-text) 10%, var(--wlm-bg)); }
  :root[data-embed] .wlm-pop #popdel:hover { background: var(--wlm-bad-fill, light-dark(#b3261e, #c93b35)); border-color: transparent; color: #fff; }
  :root[data-embed] .wlm-acts button { background: var(--wlm-bg); color: var(--wlm-text); border-color: var(--wlm-line); }
  :root[data-embed] .wlm-acts button:hover { background: color-mix(in srgb, var(--wlm-text) 10%, var(--wlm-bg)); }
  :root[data-embed] .wlm-acts .wlm-del:hover { background: var(--wlm-bad-fill, light-dark(#b3261e, #c93b35)); border-color: transparent; color: #fff; }
  :root[data-embed] .wlm-edit textarea { background: var(--wlm-bg); color: var(--wlm-text); border-color: var(--wlm-line); }
  :root[data-embed] .wlm-edit .row button { background: var(--wlm-bg); color: var(--wlm-text); border-color: var(--wlm-line); }
  :root[data-embed] .wlm-edit .row button:hover { background: color-mix(in srgb, var(--wlm-text) 10%, var(--wlm-bg)); }
  :root[data-embed] .wlm-edit .row .wlm-del:hover { background: var(--wlm-bad-fill, light-dark(#b3261e, #c93b35)); border-color: transparent; color: #fff; }`;

/**
 * The script half of `EMBED_CSS`, inlined in each page's own script.
 *
 * The host can advertise an agent with `{type: "wlm-host", claude: true}`. The viewer then sends
 * `{type: "wlm-send", all: true, document}` and the host replies with
 * `{type: "wlm-sent", ids, ok, error?}`. The host reads and formats the stored comments.
 *
 * A frame with an editor adds `source: true`: a double-click in the PDF then posts
 * `{type: "wlm-source", page, x, y}`, clicking a comment's source location posts
 * `{type: "wlm-open-source", file, line}`, Ctrl+S posts `{type: "wlm-compile"}`, and the frame
 * may send `{type: "wlm-goto", page, rects}` to show a place.
 */
const EMBED_JS = `
let agentHost = null; // the origin of a host with an agent
let onAgent = () => {}; // set by the comment script: a frame message about it came
let sourceHost = null; // the origin of a frame that has an editor
let onGoto = () => {}; // set by the PDF page
let onHostCmd = () => {}; // set by the PDF page: merged toolbar actions from the host
let onStateRequest = () => {}; // set by the PDF page: push toolbar state once host is ready
if (new URLSearchParams(location.search).get('embed') === '1' && window.parent !== window) {
  const COLOUR = /^(#[0-9a-fA-F]{3,8}|(rgb|rgba|hsl|hsla)\\([0-9.,%\\s]{1,60}\\))$/;
  window.addEventListener('message', (e) => {
    if (e.source !== window.parent || !e.data || e.data.type !== 'cc-theme') return;
    const v = e.data.vars || {};
    const root = document.documentElement;
    for (const k of ['bg', 'panel', 'text', 'muted', 'line', 'accent', 'accent-fg', 'accent-fill', 'accent-text', 'annotate', 'annotate-bg', 'comment', 'comment-bg', 'bad-fill']) {
      if (typeof v[k] === 'string' && COLOUR.test(v[k].trim())) root.style.setProperty('--wlm-' + k, v[k].trim());
    }
    root.dataset.embed = e.data.scheme === 'light' ? 'light' : 'dark';
    root.style.colorScheme = root.dataset.embed;
  });
  window.addEventListener('message', (e) => {
    if (e.source !== window.parent || !e.data) return;
    if (e.data.type === 'wlm-host') {
      if (e.data.source === true) {
        sourceHost = e.origin;
        document.documentElement.dataset.source = '';
      }
      if (e.data.mergedBar === true && document.getElementById('bar')?.classList.contains('pdf-bar')) {
        document.documentElement.dataset.mergedBar = '';
      }
      if (e.data.claude !== true) return;
      agentHost = e.origin;
      document.documentElement.dataset.agent = '';
      onAgent(null);
      onStateRequest();
    } else if (e.data.type === 'wlm-goto' && e.origin === sourceHost) onGoto(e.data);
    else if (e.data.type === 'wlm-cmd' && e.origin === sourceHost) onHostCmd(e.data);
    else if (e.data.type === 'wlm-sent' && e.origin === agentHost) onAgent(e.data);
  });
  window.addEventListener('keydown', (e) => {
    if (!sourceHost || e.key.toLowerCase() !== 's' || !(e.ctrlKey || e.metaKey) || e.altKey) return;
    e.preventDefault();
    window.parent.postMessage({ type: 'wlm-compile' }, sourceHost);
  });
  window.parent.postMessage({ type: 'wlm-ready' }, '*');
}
`;

const SEND_ARROW =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" ' +
  'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M12 19V5m-6 6 6-6 6 6"/></svg>';

const POP_SEND =
  '<button id="popsend" class="wlm-send" title="Save and send all open annotations to the assistant" ' +
  `aria-label="Save and send all open annotations to the assistant">${SEND_ARROW}</button>`;
const TOOLBAR_SEND =
  '<button type="button" id="send-comments" class="wlm-send" title="Send all open annotations to the assistant" ' +
  `aria-label="Send all open comments to the agent" disabled>${SEND_ARROW}</button>`;

/** The shared comment actions for the PDF and Markdown viewers. */
const SEND_COMMENTS_JS = `
let sending = null; // comment id -> note at the time of this send
let savingForSend = false;
const toolbarSend = document.getElementById('send-comments');
const sentNotes = new Map();
const isSent = (c) => sentNotes.get(c.id) === c.note;
function updateToolbarSend() {
  toolbarSend.disabled = !lastComments.length || Boolean(sending) || savingForSend;
}
function commentShortcut(e, save, send, cancel) {
  if (e.isComposing) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    cancel();
  } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey || e.shiftKey)) {
    e.preventDefault();
    if (e.repeat) return;
    if (agentHost && (e.ctrlKey || e.metaKey)) send();
    else save();
  }
}
// Ctrl/⌘+Enter elsewhere in the page is the list's ↑. A field's own shortcut (the note popup, an
// edited note) handles it first and marks it handled.
function pageSendShortcut(e, send) {
  if (e.defaultPrevented || e.isComposing || e.repeat || e.key !== 'Enter') return;
  if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || !agentHost) return;
  const t = e.target;
  if (t && t.closest && t.closest('input, textarea, [contenteditable]')) return;
  e.preventDefault();
  send();
}
window.addEventListener('keydown', (e) => pageSendShortcut(e, () => {
  if (lastComments.length) sendAllComments();
  else flash('No open annotations');
}));
function sendAllComments(saved) {
  if (!agentHost || sending || savingForSend) return;
  sending = new Map(lastComments.map((c) => [c.id, c.note]));
  if (saved) sending.set(saved.id, saved.note);
  updateToolbarSend();
  window.parent.postMessage({ type: 'wlm-send', all: true, document: SURFACE }, agentHost);
}
function commentSendButton(c) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'wlm-send';
  b.title = isSent(c) ? 'Annotation sent… click to send again' : 'Send all open annotations to the assistant';
  b.setAttribute('aria-label', b.title);
  b.classList.toggle('sent', isSent(c));
  b.append(document.querySelector('#popsend svg').cloneNode(true));
  b.onclick = () => sendAllComments();
  return b;
}
async function saveAndSend() {
  if (!agentHost || sending || savingForSend) return;
  savingForSend = true;
  updateToolbarSend();
  let c;
  try { c = await savePop(); }
  finally { savingForSend = false; updateToolbarSend(); }
  if (c) sendAllComments(c);
}
document.getElementById('popsend').onclick = saveAndSend;
toolbarSend.onclick = () => {
  if (pop.style.display === 'block' && popnote.value.trim()) return saveAndSend();
  sendAllComments();
};
onAgent = (answer) => {
  if (!answer) {
    const ask = document.getElementById('askclaude');
    ask.replaceChildren(document.querySelector('#popsend svg').cloneNode(true), ' Send all');
    ask.title = 'Send all open annotations to the assistant (Ctrl/⌘+⏎)';
    document.getElementById('popnote').placeholder =
      'Private note for your assistant… (⇧⏎ to save, Ctrl/⌘+⏎ to send, Esc to cancel)';
  } else {
    if (answer.ok === true && sending && Array.isArray(answer.ids)) {
      for (const id of answer.ids) if (sending.has(id)) sentNotes.set(id, sending.get(id));
    }
    sending = null;
    flash(answer.ok === true ? 'Sent annotations to the assistant' : 'Not sent: ' + String(answer.error || 'no answer'));
  }
  updateToolbarSend();
  refreshComments();
};
if (agentHost) onAgent(null);
`;

/** Comment UI CSS (button, note popup, panel) shared by the PDF and document pages. */
const COMMENT_CSS = `  button.wlm-send { display: none; }
  button.wlm-open-src { display: none; }
  :root[data-source] button.wlm-open-src { display: inline-flex; align-items: center; justify-content: center; }
  :root[data-agent] button.wlm-send { display: inline-flex; align-items: center; justify-content: center;
    background: var(--wlm-panel, #292929); color: var(--wlm-text, #fff); border: 1px solid var(--wlm-line, #555);
    border-radius: 4px; padding: 0 6px; cursor: pointer; }
  :root[data-agent] button.wlm-send:hover:not(:disabled) { background: var(--wlm-bg, #383838); }
  :root[data-agent] button.wlm-send:disabled { opacity: .5; cursor: default; }
  :root[data-agent] button.wlm-send.sent { background: none; color: var(--wlm-muted, #aaa); border-color: transparent; }
  :root[data-agent] #askclaude { display: inline-flex; align-items: center; gap: 4px; }
  #ctoggle.on, #findtoggle.on, #outlinetoggle.on { background: #2d4a7a; border-color: #3a5f9a; color: #fff; }
  #pagewrap { display: inline-flex; align-items: center; gap: 4px; font-variant-numeric: tabular-nums; }
  #pageinput { width: 34px; height: 20px; box-sizing: border-box; text-align: center;
    font: 0.75rem/1.3 system-ui, sans-serif; font-variant-numeric: tabular-nums;
    color: #ddd; background: #2a2a2a; border: 1px solid #444; border-radius: 4px; padding: 0 3px;
    appearance: textfield; }
  #pageinput::-webkit-inner-spin-button, #pageinput::-webkit-outer-spin-button { -webkit-appearance: none; margin: 0; }
  #pageinput:disabled { opacity: .5; }
  #pagetotal { color: #9aa; white-space: nowrap; font-size: 0.75rem; }
  #findbar { position: absolute; top: 34px; right: 12px; z-index: 16; display: flex; align-items: center;
    gap: 5px; padding: 6px 8px; max-width: calc(100vw - 24px); box-sizing: border-box;
    background: #1e1e1e; color: #ddd; border: 1px solid #444; border-top: none;
    border-radius: 0 0 6px 6px; box-shadow: 0 4px 12px rgba(0,0,0,.4); font: 0.75rem/1.35 system-ui, sans-serif; }
  #findbar[hidden] { display: none; }
  #findinput { width: 170px; max-width: 40vw; height: 22px; box-sizing: border-box;
    background: #111; color: #eee; border: 1px solid #444; border-radius: 4px; padding: 0 6px;
    font: 0.75rem/1.35 system-ui, sans-serif; }
  #findinput.not-found { border-color: #d9534f; box-shadow: 0 0 0 1px rgba(217,83,79,.35); }
  #findcount { color: #9aa; min-width: 42px; text-align: center; font-variant-numeric: tabular-nums; white-space: nowrap; }
  #findbar button { display: inline-flex; align-items: center; justify-content: center;
    font: 0.75rem/1.35 system-ui, sans-serif; color: #ddd; background: #2a2a2a;
    border: 1px solid #444; border-radius: 4px; padding: 0 6px; height: 22px; cursor: pointer; }
  #findbar button:hover { background: #3a3a3a; }
  #findcase.on { background: #2d4a7a; border-color: #3a5f9a; color: #fff; }
  .wlm-outline { position: absolute; top: 34px; left: 0; bottom: 0; width: 260px; max-width: 80vw; z-index: 14;
    background: #181818; border-right: 1px solid #333; overflow: auto;
    font: 0.8125rem/1.35 system-ui, sans-serif; color: #ddd; }
  .wlm-outline[hidden] { display: none; }
  .wlm-ohead { position: sticky; top: 0; z-index: 1; background: #181818; display: flex; align-items: center;
    justify-content: space-between; gap: 8px; padding: 8px 10px 8px 12px; border-bottom: 1px solid #262626;
    font: 600 0.75rem/1.3 system-ui, sans-serif; color: #9aa; text-transform: uppercase; letter-spacing: .04em; }
  .wlm-ohead button { display: inline-flex; align-items: center; justify-content: center;
    font: 0.8125rem/1.3 system-ui, sans-serif; color: #ddd; background: #2a2a2a;
    border: 1px solid #444; border-radius: 4px; padding: 0 6px; height: 20px; cursor: pointer; }
  .wlm-outline-list { list-style: none; margin: 0; padding: 4px 0; }
  .wlm-outline-list .wlm-outline-list { padding: 0 0 0 14px; }
  .wlm-outline-item { display: flex; align-items: flex-start; gap: 2px; padding: 1px 6px; }
  .wlm-outline-item:hover { background: #222; }
  .wlm-outline-toggle { flex: none; width: 18px; height: 22px; display: inline-flex; align-items: center; justify-content: center;
    border: none; background: none; color: #9aa; cursor: pointer; padding: 0; font-size: 0.6875rem; line-height: 1.4; }
  .wlm-outline-spacer { flex: none; width: 18px; height: 22px; }
  .wlm-outline-title { flex: 1; min-width: 0; border: none; background: none; color: #ddd;
    text-align: left; cursor: pointer; padding: 3px 4px; font: 0.8125rem/1.35 system-ui, sans-serif;
    overflow-wrap: anywhere; border-radius: 3px; }
  .wlm-outline-title:disabled { opacity: .55; cursor: default; }
  .wlm-outline-title.bold { font-weight: 600; }
  .wlm-outline-title.italic { font-style: italic; }
  .wlm-outline-node.collapsed > .wlm-outline-list { display: none; }
  .wlm-outline-empty { padding: 12px; color: #9ba1ad; font-size: 0.75rem; }
  .wlm-fab { position: fixed; z-index: 20; display: none; font: 0.75rem/1.3 system-ui, sans-serif;
    background: #b45309; color: #fff; border: 1px solid #d97706; border-radius: 6px;
    padding: 4px 9px; cursor: pointer; box-shadow: 0 2px 8px rgba(0,0,0,.4); white-space: nowrap; }
  .wlm-fab:hover { background: #92400e; }
  .wlm-sfab { position: fixed; z-index: 20; display: none; font: 0.75rem/1.3 system-ui, sans-serif;
    background: #4f46e5; color: #fff; border: 1px solid #6366f1; border-radius: 6px;
    padding: 4px 9px; cursor: pointer; box-shadow: 0 2px 8px rgba(0,0,0,.4); white-space: nowrap; }
  .wlm-sfab:hover { background: #4338ca; }
  #stoggle.on { background: #3730a3; border-color: #6366f1; color: #fff; }
  #stoggle.has-shared { border-color: #6366f1; }
  .wlm-shl-layer { position: absolute; left: 0; top: 0; right: 0; bottom: 0; pointer-events: none; z-index: 2; }
  .wlm-shl { position: absolute; background: rgba(79, 114, 229, 0.24); border-radius: 2px;
    mix-blend-mode: multiply; transition: background .1s, opacity .1s; }
  .wlm-shl.hot { background: rgba(79, 114, 229, 0.44); }
  .wlm-shl.resolved { background: rgba(79, 114, 229, 0.11); opacity: 0.5; }
  .wlm-spin { position: absolute; pointer-events: auto; z-index: 4;
    min-width: 20px; height: 20px; padding: 0 5px; box-sizing: border-box;
    border-radius: 99px; border: 1.5px solid #fff; background: #4f46e5; color: #fff;
    font: 600 0.6875rem/1.3 system-ui, sans-serif; cursor: pointer;
    box-shadow: 0 2px 6px rgba(30, 27, 75, 0.42);
    display: inline-flex; align-items: center; justify-content: center;
    transform: translate(-50%, -50%); transition: transform .12s, background .12s, opacity .12s; }
  .wlm-spin:hover, .wlm-spin.hot { background: #4338ca; transform: translate(-50%, -50%) scale(1.12); z-index: 6; }
  .wlm-spin.resolved { background: #64748b; opacity: 0.5; }
  .wlm-scard { position: absolute; pointer-events: auto; z-index: 5; box-sizing: border-box;
    width: 220px; max-width: calc(100% - 16px);
    background: color-mix(in srgb, var(--wlm-panel, #1e1e22) 94%, transparent);
    backdrop-filter: blur(10px);
    border: 1px solid color-mix(in srgb, var(--wlm-comment, #6366f1) 42%, var(--wlm-line, #444));
    border-left: 3px solid var(--wlm-comment, #6366f1);
    border-radius: 9px; padding: 8px 9px;
    box-shadow: 0 4px 16px rgba(0,0,0,.28);
    font: 0.75rem/1.38 system-ui, sans-serif; color: var(--wlm-text, #e5e7eb);
    transition: opacity .15s ease-out, translate .15s ease-out, box-shadow .12s, border-color .12s; }
  @starting-style {
    .wlm-scard { opacity: 0; translate: 0 4px; }
  }
  .wlm-scard:hover, .wlm-scard.hot {
    z-index: 8;
    border-color: var(--wlm-comment, #6366f1);
    box-shadow: 0 6px 20px rgba(30, 27, 75, 0.36); }
  .wlm-scard.resolved { border-left-color: #64748b; opacity: 0.82; }
  .wlm-scard.dragging { z-index: 12; transition: none; box-shadow: 0 10px 28px rgba(0,0,0,.42); }
  .wlm-scard-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 4px;
    cursor: grab; user-select: none; touch-action: none; }
  .wlm-scard.dragging .wlm-scard-head { cursor: grabbing; }
  .wlm-scard-grip { flex: none; opacity: 0.45; color: var(--wlm-muted, #9aa); display: inline-flex; }
  .wlm-scard-head:hover .wlm-scard-grip { opacity: 0.85; }
  .wlm-scard-title { font-size: 0.6875rem; font-weight: 600; color: var(--wlm-comment, light-dark(#3730a3, #b4b9ff));
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0;
    display: inline-flex; align-items: center; gap: 4px; flex: 1; }
  .wlm-scard-hide { flex: none; border: 1px solid transparent; background: transparent;
    color: var(--wlm-muted, #9aa); font: 500 0.6875rem/1.3 system-ui, sans-serif;
    padding: 3px 6px; border-radius: 5px; cursor: pointer; }
  .wlm-scard-hide:hover { color: var(--wlm-text, #fff);
    background: color-mix(in srgb, var(--wlm-text, #fff) 10%, transparent);
    border-color: color-mix(in srgb, var(--wlm-line, #444) 60%, transparent); }
  .wlm-scard-msgs { display: flex; flex-direction: column; gap: 5px; max-height: 150px; overflow: auto; }
  .wlm-scard-msg { background: color-mix(in srgb, var(--wlm-comment, #6366f1) 8%, var(--wlm-bg, #141418));
    border-radius: 6px; padding: 5px 7px; }
  .wlm-scard-meta { display: flex; justify-content: space-between; gap: 6px;
    font-size: 0.6875rem; color: var(--wlm-muted, #9aa); margin-bottom: 1px; }
  .wlm-scard-meta b { color: var(--wlm-text, #e5e7eb); font-weight: 600; }
  .wlm-scard-text { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 0.71875rem; line-height: 1.38; }
  .wlm-scard-foot { display: flex; align-items: center; justify-content: flex-end; gap: 5px; margin-top: 6px; }
  .wlm-scard-foot button { font: 500 0.6875rem/1.3 system-ui, sans-serif; padding: 3px 8px; border-radius: 5px;
    cursor: pointer; background: var(--wlm-bg, #26262a); color: var(--wlm-text, #ddd);
    border: 1px solid var(--wlm-line, #444); }
  .wlm-scard-foot button:hover { background: color-mix(in srgb, var(--wlm-text, #fff) 10%, var(--wlm-bg, #26262a)); }
  .wlm-scard-foot .wlm-sreply { background: #4f46e5; border-color: #6366f1; color: #fff; }
  .wlm-scard-foot .wlm-sreply:hover { background: #4338ca; }
  .wlm-spop { position: fixed; z-index: 22; display: none; width: 296px; max-width: calc(100vw - 16px);
    max-height: min(460px, calc(100vh - 24px)); overflow: auto; box-sizing: border-box;
    background: var(--wlm-panel, #1e1e1e); border: 1px solid color-mix(in srgb, var(--wlm-comment, #6366f1) 55%, var(--wlm-line, #444));
    border-radius: 10px; padding: 10px; box-shadow: 0 8px 24px rgba(0,0,0,.45);
    font: 0.78125rem/1.4 system-ui, sans-serif; color: var(--wlm-text, #e5e7eb); }
  .wlm-spop-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 6px; }
  .wlm-spop-title { font-weight: 600; font-size: 0.75rem; color: var(--wlm-comment, light-dark(#3730a3, #b4b9ff)); display: flex; align-items: center; gap: 6px; min-width: 0; }
  .wlm-spop-close { border: none; background: transparent; color: var(--wlm-muted, #9aa); font-size: 1rem;
    line-height: 1; padding: 0 3px; cursor: pointer; border-radius: 4px; }
  .wlm-spop-close:hover { color: var(--wlm-text, #fff); background: rgba(128,128,128,.2); }
  .wlm-squote { color: var(--wlm-muted, #9aa); font-size: 0.6875rem; margin-bottom: 6px; max-height: 44px; overflow: auto;
    border-left: 2px solid var(--wlm-comment, #6366f1); padding-left: 6px; }
  .wlm-sauthor { width: 100%; box-sizing: border-box; margin-bottom: 6px;
    background: var(--wlm-bg, #111); color: var(--wlm-text, #eee); border: 1px solid var(--wlm-line, #444);
    border-radius: 5px; padding: 4px 7px; font: 0.75rem/1.35 system-ui, sans-serif; }
  .wlm-spop textarea { width: 100%; box-sizing: border-box; height: 58px; resize: vertical;
    background: var(--wlm-bg, #111); color: var(--wlm-text, #eee); border: 1px solid var(--wlm-line, #444);
    border-radius: 5px; padding: 6px 7px; font: 0.78125rem/1.4 system-ui, sans-serif; }
  .wlm-spop-row { display: flex; justify-content: flex-end; align-items: center; gap: 6px; margin-top: 8px; }
  .wlm-spop-row button { font: 0.71875rem/1.3 system-ui, sans-serif; padding: 3px 9px; border-radius: 5px;
    cursor: pointer; background: var(--wlm-bg, #2a2a2a); color: var(--wlm-text, #ddd); border: 1px solid var(--wlm-line, #444); }
  .wlm-spop-row button:hover { background: color-mix(in srgb, var(--wlm-text, #fff) 10%, var(--wlm-bg, #2a2a2a)); }
  .wlm-spop-row .wlm-sprimary { background: #4f46e5; border-color: #6366f1; color: #fff; font-weight: 500; }
  .wlm-spop-row .wlm-sprimary:hover { background: #4338ca; }
  .wlm-spop-row .wlm-sdel { margin-right: auto; }
  .wlm-spop-row .wlm-sdel:hover { background: var(--wlm-bad-fill, light-dark(#b3261e, #c93b35)); border-color: transparent; color: #fff; }
  .wlm-smsgs { display: flex; flex-direction: column; gap: 6px; margin-bottom: 8px; max-height: 190px; overflow: auto; }
  .wlm-smsg { background: color-mix(in srgb, var(--wlm-comment, #6366f1) 8%, var(--wlm-bg, #141418)); border-radius: 6px; padding: 6px 8px; }
  .wlm-smsg-meta { display: flex; justify-content: space-between; gap: 6px; font-size: 0.6875rem; color: var(--wlm-muted, #9aa); margin-bottom: 2px; }
  .wlm-smsg-meta b { color: var(--wlm-text, #e5e7eb); font-weight: 600; }
  .wlm-smsg-text { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 0.75rem; line-height: 1.4; }
  .wlm-sbadge { font-size: 0.6875rem; font-weight: 600; padding: 1px 5px; border-radius: 99px;
    background: color-mix(in srgb, #64748b 28%, transparent); color: var(--wlm-muted, #cbd5e1); }
  .wlm-spanel { width: 300px; max-width: 90vw; }
  .wlm-spanel .wlm-phead { color: var(--wlm-comment, light-dark(#3730a3, #b4b9ff)); }
  .wlm-sfilter { font: 0.6875rem/1.3 system-ui, sans-serif; color: var(--wlm-muted, #9aa); display: inline-flex;
    align-items: center; gap: 4px; text-transform: none; letter-spacing: 0; cursor: pointer; font-weight: 400; }
  .wlm-sitem { padding: 9px 12px; border-top: 1px solid #262626; }
  .wlm-sitem:hover { background: color-mix(in srgb, var(--wlm-comment, #6366f1) 8%, transparent); }
  .wlm-sitem.resolved { opacity: 0.62; }
  .wlm-sitem-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 4px; }
  .wlm-sitem-loc { font: 0.6875rem/1.35 ui-monospace, SFMono-Regular, monospace; color: var(--wlm-comment, light-dark(#3730a3, #b4b9ff));
    cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; display: inline-flex; align-items: center; gap: 5px; }
  .wlm-sdot { width: 7px; height: 7px; border-radius: 50%; background: var(--wlm-comment, #6366f1); flex: none; }
  .wlm-sitem.resolved .wlm-sdot { background: #64748b; }
  .wlm-sreply-inline { display: flex; gap: 4px; margin-top: 6px; }
  .wlm-sreply-inline input { flex: 1; min-width: 0; background: #111; color: #eee; border: 1px solid #3a3a44;
    border-radius: 4px; padding: 3px 6px; font: 0.71875rem/1.35 system-ui, sans-serif; }
  .wlm-sreply-inline button { background: #4f46e5; color: #fff; border: 1px solid #6366f1;
    border-radius: 4px; padding: 2px 8px; font: 0.6875rem/1.3 system-ui, sans-serif; cursor: pointer; }
  .wlm-sreply-inline button:hover { background: #4338ca; }
  .wlm-pop { position: fixed; z-index: 21; display: none; width: 264px; background: #1e1e1e;
    border: 1px solid #444; border-radius: 8px; padding: 10px; box-shadow: 0 4px 16px rgba(0,0,0,.5);
    font: 0.8125rem/1.4 system-ui, sans-serif; color: #ddd; }
  .wlm-pop .q { color: #9aa; font-size: 0.6875rem; margin-bottom: 6px; max-height: 44px; overflow: auto;
    border-left: 2px solid #3a5f9a; padding-left: 6px; }
  .wlm-pop textarea { width: 100%; box-sizing: border-box; height: 64px; resize: vertical;
    background: #111; color: #eee; border: 1px solid #444; border-radius: 4px; padding: 6px;
    font: 0.8125rem/1.4 system-ui, sans-serif; }
  .wlm-pop .row { display: flex; justify-content: flex-end; gap: 6px; margin-top: 8px; }
  .wlm-pop #popdel { display: none; margin-right: auto; }
  .wlm-pop.editing #popdel { display: inline-block; }
  .wlm-pop #popdel:hover { background: #5a2020; border-color: #7a3030; color: #fff; }
  .wlm-panel { position: absolute; top: 34px; right: 0; bottom: 0; width: 280px; z-index: 15;
    background: #181818; border-left: 1px solid #333; overflow: auto; display: none;
    font: 0.8125rem/1.4 system-ui, sans-serif; color: #ddd; }
  .wlm-panel.open { display: block; }
  .wlm-phead { position: sticky; top: 0; background: #181818; display: flex; align-items: center;
    justify-content: space-between; gap: 8px; padding: 9px 12px; border-bottom: 1px solid #262626;
    font: 600 0.75rem/1.3 system-ui, sans-serif; color: #9aa; text-transform: uppercase; letter-spacing: .04em; }
  .wlm-phbtns { display: flex; gap: 6px; }
  .wlm-phbtns button { font: 0.6875rem/1.3 system-ui, sans-serif; text-transform: none; letter-spacing: 0;
    border-radius: 5px; padding: 3px 8px; cursor: pointer; white-space: nowrap; }
  #askclaude { color: #fff; background: #2d4a7a; border: 1px solid #3a5f9a; }
  #askclaude:hover { background: #345489; }
  #undodel { color: #ddd; background: #2a2a2a; border: 1px solid #444; }
  #undodel:hover { background: #333; }
  .wlm-hint { padding: 10px 12px; color: #9ba1ad; font-size: 0.75rem; }
  .wlm-item { padding: 8px 12px; border-top: 1px solid #262626; }
  .wlm-item:hover { background: #202020; }
  .wlm-itop { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
  .wlm-item .loc { color: #6ea8fe; font: 0.6875rem/1.35 ui-monospace, SFMono-Regular, monospace;
    cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .wlm-item .note { margin-top: 2px; cursor: pointer; white-space: pre-wrap; }
  .wlm-acts { display: flex; gap: 4px; opacity: .6; transition: opacity .1s; flex: none; }
  .wlm-item:hover .wlm-acts { opacity: 1; }
  .wlm-item .note { cursor: text; }
  .wlm-item .note:hover { background: rgba(255, 255, 255, .05); border-radius: 3px; }
  .wlm-edit .row .wlm-del { margin-right: auto; }
  .wlm-edit .row .wlm-del:hover { background: #5a2020; border-color: #7a3030; color: #fff; }
  .wlm-acts button { background: #262626; color: #ccc; border: 1px solid #3a3a3a; border-radius: 4px;
    font-size: 0.6875rem; line-height: 1.35; padding: 1px 6px; cursor: pointer; }
  .wlm-acts button:hover { background: #333; }
  .wlm-acts .wlm-del:hover { background: #5a2020; border-color: #7a3030; color: #fff; }
  .wlm-edit textarea { width: 100%; box-sizing: border-box; height: 52px; resize: vertical; margin-top: 4px;
    background: #111; color: #eee; border: 1px solid #444; border-radius: 4px; padding: 5px;
    font: 0.75rem/1.4 system-ui, sans-serif; }
  .wlm-edit .row { display: flex; justify-content: flex-end; gap: 6px; margin-top: 4px; }
  .wlm-edit .row button { font: 0.6875rem/1.3 system-ui, sans-serif; padding: 2px 8px; border-radius: 4px;
    cursor: pointer; background: #2a2a2a; color: #ddd; border: 1px solid #444; }
  #bar button:focus-visible,
  #download-pdf:focus-visible,
  #findbar :is(button, input):focus-visible,
  .wlm-panel:focus-visible,
  .wlm-panel :is(button, input, textarea):focus-visible,
  .wlm-outline:focus-visible,
  .wlm-outline button:focus-visible,
  .wlm-scard:focus-visible,
  .wlm-scard button:focus-visible,
  .wlm-pop:focus-visible,
  .wlm-pop :is(button, textarea):focus-visible,
  .wlm-spop:focus-visible,
  .wlm-spop :is(button, input, textarea):focus-visible,
  .wlm-spin:focus-visible,
  .wlm-fab:focus-visible,
  .wlm-sfab:focus-visible {
    outline: 2px solid var(--wlm-accent, #e3825f);
    outline-offset: 2px;
  }
  @media (prefers-reduced-motion: reduce) {
    .wlm-scard, .wlm-hl, .wlm-shl, .wlm-spin, .wlm-acts, #dot { transition: none; }
    .wlm-spin:hover, .wlm-spin.hot { transform: translate(-50%, -50%); }
    .wlm-goto { animation-duration: 0.01ms; }
    @starting-style { .wlm-scard { translate: none; } }
  }
  @media (prefers-reduced-transparency: reduce) {
    .wlm-scard {
      background: var(--wlm-panel, #1e1e22);
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
    }
  }
  @media (prefers-contrast: more) {
    .wlm-panel, .wlm-outline, .wlm-scard, .wlm-pop, .wlm-spop, #findbar,
    :root[data-embed] :is(.wlm-panel, .wlm-outline, .wlm-scard, .wlm-pop, .wlm-spop, #findbar) {
      border-width: 1.5px;
      border-color: var(--wlm-text, #fff);
    }
    .wlm-phead, .wlm-ohead, .wlm-item, .wlm-sitem,
    :root[data-embed] :is(.wlm-phead, .wlm-ohead, .wlm-item, .wlm-sitem) { border-color: var(--wlm-text, #fff); }
    .wlm-hint, .wlm-outline-empty, .wlm-scard-meta, .wlm-smsg-meta, .wlm-scard-hide,
    .wlm-squote, .wlm-pop .q, .wlm-sfilter, #msg, #zlvl, #pagetotal, #findcount,
    :root[data-embed] :is(.wlm-hint, .wlm-outline-empty, .wlm-scard-meta, .wlm-smsg-meta, .wlm-scard-hide, .wlm-squote, .wlm-pop .q, .wlm-sfilter, #msg, #zlvl, #pagetotal, #findcount),
    :root[data-embed] #bar.pdf-bar :is(#msg, #zlvl, #pagetotal) {
      color: var(--wlm-text, #fff);
    }
    .wlm-scard, :root[data-embed] .wlm-scard {
      background: var(--wlm-panel, #1e1e22);
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
    }
  }`;

/** The viewer page: pdf.js `PDFViewer` + a poll loop that hot-reloads while preserving position. */
function viewerHtml(id: string): string {
  const jid = jsonForScript(id);
  const safe = escapeHtml(id);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safe} — web-latex-mcp</title>
<link rel="stylesheet" href="/pdfjs/web/pdf_viewer.css">
<style>
  :root { color-scheme: light dark; }
  :root:not([data-embed]) { color-scheme: dark; }
  html, body { margin: 0; height: 100%; background: #525659; }
${BAR_CSS}
${EMBED_CSS}
  #viewerContainer { position: absolute; inset: 34px 0 0 0; overflow: auto; }
  #empty { position: absolute; inset: 34px 0 0 0; color: #ddd; font: 14px/1.5 system-ui, sans-serif;
    padding: 24px; display: none; }
  #empty[data-show] { display: block; }
  code { color: #fff; }
${COMMENT_CSS}
  .wlm-hl-layer { position: absolute; left: 0; top: 0; right: 0; bottom: 0; pointer-events: none; z-index: 2; }
  .wlm-hl { position: absolute; background: rgba(255, 213, 0, 0.35); border-radius: 2px;
    mix-blend-mode: multiply; transition: background .1s; }
  .wlm-hl.hot { background: rgba(255, 145, 0, 0.6); }
  .wlm-goto { position: absolute; background: rgba(217, 119, 87, 0.35); border-radius: 2px; pointer-events: none;
    z-index: 3; animation: wlm-goto 2.2s ease-out forwards; }
  @keyframes wlm-goto { 60% { opacity: 1; } 100% { opacity: 0; } }
  .wlm-num { color: #e0863a; font-weight: 600; }
  #citation-preview { position: fixed; z-index: 12; box-sizing: border-box;
    width: max-content; max-width: min(340px, calc(100vw - 16px)); max-height: min(200px, 45vh);
    overflow: auto; overflow-wrap: anywhere; padding: 9px 12px; border-radius: 6px;
    font: 0.8125rem/1.45 system-ui, sans-serif;
    color: var(--wlm-text, light-dark(#222, #eee));
    background: var(--wlm-panel, light-dark(#fff, #222));
    border: 1px solid var(--wlm-line, light-dark(#ccc, #555));
    box-shadow: 0 4px 16px #0004; }
</style></head>
<body>
<div id="bar" class="pdf-bar"><span id="dot" title="Live preview — reloads automatically when compiled"></span><b>${safe}</b><span id="msg">live — reloads on compile</span>
  <span id="tools">
    <button type="button" id="outlinetoggle" title="Table of contents" aria-label="Table of contents" aria-expanded="false">☰</button>
    <button type="button" id="findtoggle" title="Find in PDF (Ctrl/⌘+F)" aria-label="Find in PDF" aria-expanded="false"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg></button>
    <button id="ctoggle" title="Annotations — private notes for your assistant">✦ <span id="ccount">0</span></button>
    ${TOOLBAR_SEND}
    <button type="button" id="stoggle" title="Comments — shared co-author threads (Git-synced)">💬 <span id="scount">0</span></button>
    <span id="pagewrap" title="Jump to page">
      <input id="pageinput" type="number" min="1" value="" inputmode="numeric" aria-label="Current page" disabled>
      <span id="pagetotal">/ &mdash;</span>
    </span>
    <button id="zout" title="Zoom out (⌘/Ctrl -)">&minus;</button>
    <span id="zlvl">—</span>
    <button id="zin" title="Zoom in (⌘/Ctrl +)">+</button>
    <button id="fit" title="Fit width (⌘/Ctrl 0)">fit</button>
    <a id="download-pdf" href="/p/${encodeURIComponent(id)}/pdf" download="${safe}.pdf"
      title="Download PDF" aria-label="Download PDF" hidden>↓</a>
  </span>
</div>
<div id="findbar" role="search" aria-label="Find in PDF" hidden>
  <input id="findinput" type="text" placeholder="Find in PDF…" autocomplete="off" spellcheck="false" aria-label="Find text">
  <span id="findcount" aria-live="polite"></span>
  <button id="findcase" type="button" title="Match case" aria-label="Match case" aria-pressed="false">Aa</button>
  <button id="findprev" type="button" title="Previous match (Shift+Enter)" aria-label="Previous match">&uarr;</button>
  <button id="findnext" type="button" title="Next match (Enter)" aria-label="Next match">&darr;</button>
  <button id="findclose" type="button" title="Close find bar (Esc)" aria-label="Close find bar">&times;</button>
</div>
<div id="outline" class="wlm-outline" role="navigation" aria-label="Table of contents" hidden>
  <div class="wlm-ohead"><span>Contents</span><button id="outlineclose" type="button" title="Close contents" aria-label="Close contents">&times;</button></div>
  <div id="outlinelist"></div>
</div>
<div id="viewerContainer"><div id="viewer" class="pdfViewer"></div></div>
<div id="citation-preview" role="tooltip" hidden></div>
<div id="empty">No compiled PDF yet. Run <code>compile</code> in your agent — this updates automatically.</div>
<button class="wlm-fab" id="fab">✦ Annotate</button>
<button class="wlm-sfab" id="sfab">💬 Comment</button>
<div class="wlm-pop" id="pop">
  <div class="q" id="popq"></div>
  <textarea id="popnote" placeholder="Private note for your assistant… (⇧⏎ to save, Esc to cancel)"></textarea>
  <div class="row"><button id="popdel" class="wlm-del" title="Delete the annotation (↶ Undo in the panel brings it back)">Delete</button><button id="popcancel">Cancel</button><button id="popsave">Save</button>${POP_SEND}</div>
</div>
<div class="wlm-panel" id="panel">
  <div class="wlm-phead"><span>Annotations</span><span class="wlm-phbtns"><button id="undodel" title="Restore the last deleted annotation">↶ Undo</button><button id="askclaude" title="Copy a prompt for your assistant">📋 Copy prompt</button></span></div>
  <div id="panellist"></div>
</div>
<div class="wlm-spop" id="spop" role="dialog" aria-label="Shared comment">
  <div class="wlm-spop-head"><span class="wlm-spop-title" id="spoptitle">New comment</span><button type="button" class="wlm-spop-close" id="spopclose" aria-label="Close">&times;</button></div>
  <div class="wlm-squote" id="spopq"></div>
  <div class="wlm-smsgs" id="spopmsgs"></div>
  <input class="wlm-sauthor" id="spopauthor" type="text" maxlength="120" placeholder="Your name" aria-label="Author name">
  <textarea id="spopnote" placeholder="Share a comment with co-authors… (Ctrl/⌘+⏎ to post, Esc to cancel)"></textarea>
  <div class="wlm-spop-row" id="spopactions">
    <button type="button" class="wlm-sdel" id="spopdel" title="Delete this shared comment thread">Delete</button>
    <button type="button" id="spopresolve">Resolve</button>
    <button type="button" id="spopcancel">Cancel</button>
    <button type="button" class="wlm-sprimary" id="spopsubmit">Post comment</button>
  </div>
</div>
<div class="wlm-panel wlm-spanel" id="spanel" aria-label="Shared comments">
  <div class="wlm-phead"><span>Comments</span><span class="wlm-phbtns"><label class="wlm-sfilter"><input type="checkbox" id="sshowresolved"> Resolved</label><button type="button" id="sclose" title="Close comments" aria-label="Close comments">&times;</button></span></div>
  <div id="spanellist"></div>
</div>
<script type="module">
${EMBED_JS}
import * as pdfjsLib from '/pdfjs/build/pdf.mjs';
import * as pdfjsViewer from '/pdfjs/web/pdf_viewer.mjs';
globalThis.pdfjsLib = pdfjsLib;
globalThis.pdfjsViewer = pdfjsViewer;
pdfjsLib.GlobalWorkerOptions.workerSrc = '/pdfjs/build/pdf.worker.mjs';

const ID = ${jid};
const container = document.getElementById('viewerContainer');
const empty = document.getElementById('empty');
const dot = document.getElementById('dot');
const msg = document.getElementById('msg');
const downloadPdf = document.getElementById('download-pdf');

const eventBus = new pdfjsViewer.EventBus();
// External annotations open outside the viewer. Internal destinations still use the link service.
const linkService = new pdfjsViewer.PDFLinkService({
  eventBus,
  externalLinkTarget: pdfjsViewer.LinkTarget.BLANK,
  externalLinkRel: 'noopener noreferrer',
});
const findController = new pdfjsViewer.PDFFindController({ eventBus, linkService });
const pdfViewer = new pdfjsViewer.PDFViewer({
  container, viewer: document.getElementById('viewer'), eventBus, linkService, findController,
});
linkService.setViewer(pdfViewer);

// LaTeX citation links land on named cite.* destinations in the compiled bibliography. Use
// the PDF's own text so the preview follows the paper's bibliography style and current build.
const citationPreview = document.getElementById('citation-preview');
const citationDocuments = new WeakMap();
let citationHover = null;
let citationShowTimer;
let citationHideTimer;

function citationStart(items, dest) {
  let start = -1;
  let distance = Infinity;
  for (let i = 0; i < items.length; i++) {
    const { transform: [, , , , x, y], height } = items[i];
    const dx = Math.abs(x - dest[2]);
    const dy = dest[3] - y;
    // Hyperref normally raises the target about one line. In a tight bibliography it can
    // sit on the preceding entry's baseline, so compare against the expected first line.
    if (dx > height * 3 || dy < -1 || dy > height * 2.4) continue;
    const score = Math.abs(dy - height * 1.2) + dx;
    if (score >= distance) continue;
    start = i;
    distance = score;
  }
  return start;
}

async function citationPage(doc, destinations, pageIndex) {
  const page = await doc.getPage(pageIndex + 1);
  const { items: raw } = await page.getTextContent();
  const items = raw.filter(item => item.str?.trim() && item.height > 0);
  const starts = new Map();
  for (const [name, dest] of Object.entries(destinations)) {
    if (!name.startsWith('cite.') || dest?.[1]?.name !== 'XYZ' ||
      !Number.isFinite(dest[2]) || !Number.isFinite(dest[3])) continue;
    const ref = dest[0];
    const here = typeof ref === 'number' ? ref === pageIndex :
      ref && page.ref && ref.num === page.ref.num && ref.gen === page.ref.gen;
    if (!here) continue;
    const start = citationStart(items, dest);
    if (start >= 0) starts.set(name, start);
  }
  return { items, starts };
}

async function citationText(doc, name) {
  let cached = citationDocuments.get(doc);
  if (!cached) {
    cached = { destinations: doc.getDestinations(), pages: new Map() };
    citationDocuments.set(doc, cached);
  }
  const destinations = await cached.destinations;
  const ref = destinations[name]?.[0];
  if (ref == null) return '';
  const pageIndex = typeof ref === 'number' ? ref : await doc.getPageIndex(ref);
  if (!cached.pages.has(pageIndex)) {
    cached.pages.set(pageIndex, citationPage(doc, destinations, pageIndex));
  }
  const { items, starts } = await cached.pages.get(pageIndex);
  const start = starts.get(name);
  if (start === undefined) return '';
  let end = items.length;
  for (const next of starts.values()) {
    if (next > start && next < end) end = next;
  }
  const first = items[start];
  let previous = first;
  let text = first.str.trim();
  for (let i = start + 1; i < end && text.length <= 640; i++) {
    const item = items[i];
    const x = item.transform[4];
    const rise = item.transform[5] - previous.transform[5];
    const gap = x - previous.transform[4] - previous.width;
    const em = first.height;
    const newLine = rise < -em * 0.6;
    // Stop at a new column, a heading, or the page footer after the last reference.
    if (rise > em || (newLine && (-rise > em * 1.8 || Math.abs(x - first.transform[4]) > em * 6)) ||
      (!newLine && (gap > em * 3 || gap < -em * 2))) break;
    if (newLine || gap > em * 0.12 || /\\s$/.test(previous.str) || /^\\s/.test(item.str)) text += ' ';
    text += item.str.trim();
    previous = item;
  }
  return text.length > 640 ? text.slice(0, 639).trimEnd() + '…' : text;
}

function hideCitation() {
  clearTimeout(citationShowTimer);
  clearTimeout(citationHideTimer);
  if (citationHover?.describedBy != null) {
    citationHover.link.setAttribute('aria-describedby', citationHover.describedBy);
  } else citationHover?.link.removeAttribute('aria-describedby');
  citationHover = null;
  citationPreview.hidden = true;
}

function decodeEscape(s) {
  return s.replace(/%u([0-9a-fA-F]{4})|%([0-9a-fA-F]{2})/g, (_, u, h) =>
    String.fromCharCode(parseInt(u || h, 16)),
  );
}

function showCitation(link) {
  if (citationHover?.link === link) {
    clearTimeout(citationHideTimer);
    return;
  }
  hideCitation();
  const doc = pdfViewer.pdfDocument;
  if (!doc) return;
  // PDFLinkService encodes named destinations with escape() in the href.
  const name = decodeEscape(link.getAttribute('href').slice(1));
  const hover = { link, describedBy: link.getAttribute('aria-describedby') };
  citationHover = hover;
  citationShowTimer = setTimeout(async () => {
    const text = await citationText(doc, name).catch(() => '');
    if (!text || citationHover !== hover || pdfViewer.pdfDocument !== doc ||
      !link.isConnected || !link.matches(':hover, :focus')) return;
    citationPreview.textContent = text;
    citationPreview.hidden = false;
    const anchor = link.getBoundingClientRect();
    const top = anchor.bottom + 5;
    const height = citationPreview.offsetHeight;
    citationPreview.style.left = Math.max(8, Math.min(anchor.left, innerWidth - citationPreview.offsetWidth - 8)) + 'px';
    citationPreview.style.top = (top + height <= innerHeight - 8 ? top : Math.max(8, anchor.top - height - 5)) + 'px';
    link.setAttribute('aria-describedby', [hover.describedBy, citationPreview.id].filter(Boolean).join(' '));
  }, 200);
}

function hideCitationSoon() {
  clearTimeout(citationHideTimer);
  citationHideTimer = setTimeout(() => {
    if (!citationHover?.link.matches(':hover, :focus') && !citationPreview.matches(':hover')) hideCitation();
  }, 150);
}

function citationLink(target) {
  return target instanceof Element ? target.closest('.linkAnnotation[data-internal-link] > a[href^="#cite."]') : null;
}
container.addEventListener('pointerover', e => {
  const link = citationLink(e.target);
  if (link && e.pointerType !== 'touch') showCitation(link);
});
container.addEventListener('focusin', e => {
  const link = citationLink(e.target);
  if (link) showCitation(link);
});
for (const event of ['pointerout', 'focusout']) {
  container.addEventListener(event, e => { if (citationLink(e.target)) hideCitationSoon(); });
}
citationPreview.addEventListener('pointerenter', () => clearTimeout(citationHideTimer));
citationPreview.addEventListener('pointerleave', hideCitationSoon);
container.addEventListener('click', e => { if (citationLink(e.target)) hideCitation(); });
container.addEventListener('scroll', hideCitation, { passive: true });
eventBus.on('scalechanging', hideCitation);
window.addEventListener('resize', hideCitation);
window.addEventListener('keydown', e => { if (e.key === 'Escape') hideCitation(); });

// 'auto' is pdf.js's own default: fits width but caps the zoom (~1.25x max) so wide windows
// don't blow the page up the way 'page-width' does. A user's own zoom is preserved via restore.
let restore = null;
eventBus.on('pagesinit', () => {
  pdfViewer.currentScaleValue = restore?.scale ?? 'auto';
  if (restore) {
    const top = restore.scrollTop;
    // Re-apply after the scale relayout settles so the pixel offset lands on the same spot.
    requestAnimationFrame(() => requestAnimationFrame(() => { container.scrollTop = top; }));
    restore = null;
  }
  refreshZoom();
  refreshPageCounter();
});

let cur = null;
let lastDot = '#3fb950';
function postPdfState() {
  if (!sourceHost || !document.documentElement.hasAttribute('data-merged-bar')) return;
  const total = pdfViewer.pagesCount || 0;
  window.parent.postMessage({
    type: 'wlm-state',
    dot: lastDot,
    page: total ? (pdfViewer.currentPageNumber || 1) : 0,
    total,
    zoom: Number.isFinite(pdfViewer.currentScale) ? Math.round(pdfViewer.currentScale * 100) : 0,
    comments: Array.isArray(lastComments) ? lastComments.length : 0,
    sharedComments: Array.isArray(lastShared) ? lastShared.filter((t) => !t.resolved).length : 0,
    canSend: !toolbarSend.disabled,
    outlineOpen: !outlineDrawer.hidden,
    findOpen: !findBar.hidden,
    commentsOpen: panel.classList.contains('open'),
    sharedOpen: spanel.classList.contains('open'),
  }, sourceHost);
}
function setDot(c) { lastDot = c; dot.style.background = c; postPdfState(); }
onStateRequest = postPdfState;
onHostCmd = (d) => {
  if (!d || typeof d.cmd !== 'string') return;
  if (d.cmd === 'outline') setOutline(outlineDrawer.hidden);
  else if (d.cmd === 'find') { if (findBar.hidden) openFind(); else closeFind(); }
  else if (d.cmd === 'comments') ctoggle.click();
  else if (d.cmd === 'sharedComments') stoggle.click();
  else if (d.cmd === 'send') { if (!toolbarSend.disabled) toolbarSend.click(); }
  else if (d.cmd === 'zoomIn') zoomBy(ZOOM_STEP);
  else if (d.cmd === 'zoomOut') zoomBy(1 / ZOOM_STEP);
  else if (d.cmd === 'fit') { pdfViewer.currentScaleValue = 'auto'; refreshZoom(); }
  else if (d.cmd === 'page') {
    const total = pdfViewer.pagesCount || 0;
    const n = Math.trunc(Number(d.value));
    if (total && Number.isFinite(n)) {
      pdfViewer.currentPageNumber = Math.min(total, Math.max(1, n));
      postPdfState();
    }
  }
};

// Name the root the viewer is waiting for, so a build of ANOTHER root (compile with a different
// rootFile) is not mistaken for "nothing compiled". Text nodes only: the name is the project's.
let emptyKey = null;
function showEmpty(info) {
  const root = info && typeof info.rootFile === 'string' ? info.rootFile : null;
  const key = root === null ? '' : String(info.source) + ':' + root;
  if (key !== emptyKey) {
    emptyKey = key;
    empty.textContent = '';
    if (root === null) {
      empty.append('No compiled PDF yet. ');
    } else {
      const name = document.createElement('code');
      name.textContent = root;
      empty.append(
        'Showing ', name,
        info.source === 'registered'
          ? ' (the project\u2019s registered root file): not compiled yet. '
          : ' (auto-detected root): not compiled yet. If another file is the document, register ' +
            'the project with that rootFile. ',
      );
    }
    const cmd = document.createElement('code');
    cmd.textContent = 'compile';
    empty.append('Run ', cmd, ' in your agent \u2014 this updates automatically.');
  }
  empty.setAttribute('data-show', '');
}
let flashTimer;
function flash(t) {
  msg.textContent = t;
  msg.classList.add('show');
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { msg.textContent = 'live — reloads on compile'; msg.classList.remove('show'); }, 1500);
}

// Zoom controls (the PDFViewer component has no toolbar of its own). Manual currentScale
// arithmetic so it works regardless of pdf.js version; clamps well below the default so you can
// zoom out further than 'auto' allows.
const ZOOM_STEP = 1.1, ZOOM_MIN = 0.1, ZOOM_MAX = 10;
const zlvl = document.getElementById('zlvl');
function refreshZoom() { zlvl.textContent = Math.round(pdfViewer.currentScale * 100) + '%'; postPdfState(); }
function zoomBy(factor) {
  pdfViewer.currentScale = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, pdfViewer.currentScale * factor));
}
eventBus.on('scalechanging', refreshZoom);
document.getElementById('zin').onclick = () => zoomBy(ZOOM_STEP);
document.getElementById('zout').onclick = () => zoomBy(1 / ZOOM_STEP);
document.getElementById('fit').onclick = () => { pdfViewer.currentScaleValue = 'auto'; };
container.addEventListener('wheel', (e) => {
  if (e.ctrlKey || e.metaKey) { e.preventDefault(); zoomBy(e.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP); }
}, { passive: false });
window.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey)) return;
  if (e.key === '=' || e.key === '+') { e.preventDefault(); zoomBy(ZOOM_STEP); }
  else if (e.key === '-') { e.preventDefault(); zoomBy(1 / ZOOM_STEP); }
  else if (e.key === '0') { e.preventDefault(); pdfViewer.currentScaleValue = 'auto'; }
  else if (!e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') { e.preventDefault(); openFind(); }
});

// Page counter / jump input.
const pageInput = document.getElementById('pageinput');
const pageTotal = document.getElementById('pagetotal');
function refreshPageCounter() {
  const total = pdfViewer.pagesCount || 0;
  if (!total) {
    pageInput.value = '';
    pageInput.disabled = true;
    pageTotal.textContent = '/ \u2014';
    return;
  }
  pageInput.disabled = false;
  pageInput.max = String(total);
  if (document.activeElement !== pageInput) {
    pageInput.value = String(pdfViewer.currentPageNumber || 1);
  }
  pageTotal.textContent = '/ ' + total;
  postPdfState();
}
function jumpToInputPage() {
  const total = pdfViewer.pagesCount || 0;
  if (!total) return;
  const n = Math.trunc(Number(pageInput.value));
  if (!Number.isFinite(n)) {
    pageInput.value = String(pdfViewer.currentPageNumber || 1);
    return;
  }
  const clamped = Math.min(total, Math.max(1, n));
  pdfViewer.currentPageNumber = clamped;
  pageInput.value = String(clamped);
}
eventBus.on('pagechanging', ({ pageNumber }) => {
  if (document.activeElement !== pageInput) pageInput.value = String(pageNumber);
  postPdfState();
});
pageInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); jumpToInputPage(); pageInput.blur(); }
  else if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    pageInput.value = String(pdfViewer.currentPageNumber || 1);
    pageInput.blur();
  }
});
pageInput.addEventListener('change', jumpToInputPage);
pageInput.addEventListener('focus', () => pageInput.select());

// In-PDF Find bar backed by pdf.js PDFFindController.
const findToggle = document.getElementById('findtoggle');
const findBar = document.getElementById('findbar');
const findInput = document.getElementById('findinput');
const findCount = document.getElementById('findcount');
const findCaseBtn = document.getElementById('findcase');
const findPrevBtn = document.getElementById('findprev');
const findNextBtn = document.getElementById('findnext');
const findCloseBtn = document.getElementById('findclose');
let findCase = false;

function dispatchFind(type, findPrevious = false) {
  eventBus.dispatch('find', {
    source: findBar,
    type,
    query: findInput.value,
    caseSensitive: findCase,
    entireWord: false,
    highlightAll: true,
    findPrevious,
    matchDiacritics: false,
  });
}
function openFind() {
  const sel = window.getSelection()?.toString().trim() || '';
  if (sel && sel.length <= 120 && !sel.includes('\\n')) findInput.value = sel;
  findBar.hidden = false;
  findToggle.classList.add('on');
  findToggle.setAttribute('aria-expanded', 'true');
  findInput.focus();
  findInput.select();
  if (findInput.value) dispatchFind('again', false);
  postPdfState();
}
function closeFind() {
  if (findBar.hidden) return;
  findBar.hidden = true;
  findToggle.classList.remove('on');
  findToggle.setAttribute('aria-expanded', 'false');
  findCount.textContent = '';
  findInput.classList.remove('not-found');
  eventBus.dispatch('findbarclose', { source: findBar });
  postPdfState();
}
function updateFindCount(matchesCount, state) {
  if (!findInput.value) {
    findCount.textContent = '';
    findInput.classList.remove('not-found');
    return;
  }
  const { current = 0, total = 0 } = matchesCount || {};
  if (total > 0) {
    findCount.textContent = current + ' / ' + total;
    findInput.classList.remove('not-found');
  } else if (state === pdfjsViewer.FindState.PENDING) {
    findCount.textContent = '\u2026';
    findInput.classList.remove('not-found');
  } else if (state === pdfjsViewer.FindState.NOT_FOUND) {
    findCount.textContent = '0 / 0';
    findInput.classList.add('not-found');
  } else {
    findCount.textContent = '';
    findInput.classList.remove('not-found');
  }
}
eventBus.on('updatefindmatchescount', ({ matchesCount }) => updateFindCount(matchesCount, null));
eventBus.on('updatefindcontrolstate', ({ state, matchesCount }) => updateFindCount(matchesCount, state));
findToggle.addEventListener('click', () => (findBar.hidden ? openFind() : closeFind()));
findCloseBtn.addEventListener('click', closeFind);
findNextBtn.addEventListener('click', () => { if (findInput.value) dispatchFind('again', false); else findInput.focus(); });
findPrevBtn.addEventListener('click', () => { if (findInput.value) dispatchFind('again', true); else findInput.focus(); });
findCaseBtn.addEventListener('click', () => {
  findCase = !findCase;
  findCaseBtn.setAttribute('aria-pressed', String(findCase));
  findCaseBtn.classList.toggle('on', findCase);
  if (findInput.value) dispatchFind('casesensitivitychange', false);
});
findInput.addEventListener('input', () => {
  if (!findInput.value) {
    findCount.textContent = '';
    findInput.classList.remove('not-found');
  }
  dispatchFind('');
});
findInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); if (findInput.value) dispatchFind('again', e.shiftKey); }
});
findBar.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeFind(); }
});

// Lazy collapsible PDF outline (table of contents) drawer.
const outlineToggle = document.getElementById('outlinetoggle');
const outlineDrawer = document.getElementById('outline');
const outlineList = document.getElementById('outlinelist');
const outlineClose = document.getElementById('outlineclose');
let outlineDoc = null;
const MAX_OUTLINE_DEPTH = 20;

function renderOutlineItems(items, depth) {
  const ul = document.createElement('ul');
  ul.className = 'wlm-outline-list';
  for (const item of items) {
    const li = document.createElement('li');
    li.className = 'wlm-outline-node';
    const row = document.createElement('div');
    row.className = 'wlm-outline-item';
    const children = Array.isArray(item.items) && depth < MAX_OUTLINE_DEPTH ? item.items : [];
    if (children.length) {
      const tw = document.createElement('button');
      tw.type = 'button';
      tw.className = 'wlm-outline-toggle';
      tw.textContent = '\u25be';
      tw.setAttribute('aria-expanded', 'true');
      tw.setAttribute('aria-label', 'Toggle subsection');
      tw.onclick = () => {
        const collapsed = li.classList.toggle('collapsed');
        tw.textContent = collapsed ? '\u25b8' : '\u25be';
        tw.setAttribute('aria-expanded', String(!collapsed));
      };
      row.appendChild(tw);
    } else {
      const sp = document.createElement('span');
      sp.className = 'wlm-outline-spacer';
      row.appendChild(sp);
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'wlm-outline-title';
    if (item.bold) btn.classList.add('bold');
    if (item.italic) btn.classList.add('italic');
    btn.textContent = String(item.title || '');
    if (item.dest) {
      btn.onclick = () => { void linkService.goToDestination(item.dest).catch(() => {}); };
    } else {
      btn.disabled = true;
    }
    row.appendChild(btn);
    li.appendChild(row);
    if (children.length) li.appendChild(renderOutlineItems(children, depth + 1));
    ul.appendChild(li);
  }
  return ul;
}
function setOutlineEmpty(text) {
  const d = document.createElement('div');
  d.className = 'wlm-outline-empty';
  d.textContent = text;
  outlineList.replaceChildren(d);
}
async function loadOutline(doc) {
  outlineDoc = doc;
  setOutlineEmpty('Loading\u2026');
  let items = null;
  try { items = await doc.getOutline(); } catch { items = null; }
  if (doc !== pdfViewer.pdfDocument) return;
  if (!Array.isArray(items) || !items.length) {
    setOutlineEmpty('No outline');
    return;
  }
  outlineList.replaceChildren(renderOutlineItems(items, 0));
}
function setOutline(open) {
  outlineDrawer.hidden = !open;
  outlineToggle.classList.toggle('on', open);
  outlineToggle.setAttribute('aria-expanded', String(open));
  postPdfState();
  if (!open) return;
  const doc = pdfViewer.pdfDocument;
  if (!doc) setOutlineEmpty('No PDF loaded.');
  else if (outlineDoc !== doc) void loadOutline(doc);
}
outlineToggle.addEventListener('click', () => setOutline(outlineDrawer.hidden));
outlineClose.addEventListener('click', () => setOutline(false));
outlineDrawer.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setOutline(false); }
});

async function load(v) {
  hideCitation();
  const url = '/p/' + encodeURIComponent(ID) + '/pdf?v=' + encodeURIComponent(v);
  const doc = await pdfjsLib.getDocument({
    url,
    cMapUrl: '/pdfjs/cmaps/', cMapPacked: true,
    standardFontDataUrl: '/pdfjs/standard_fonts/',
    wasmUrl: '/pdfjs/wasm/',
  }).promise;
  pdfViewer.setDocument(doc);
  linkService.setDocument(doc, null);
  outlineDoc = null;
  if (!outlineDrawer.hidden) void loadOutline(doc);
}

async function tick() {
  if (!document.hidden) {
    try {
      const r = await fetch('/p/' + encodeURIComponent(ID) + '/version', { cache: 'no-store' });
      downloadPdf.hidden = !r.ok;
      if (r.ok) {
        const v = await r.text();
        if (v !== cur) {
          if (cur !== null) {
            restore = { page: pdfViewer.currentPageNumber, scale: pdfViewer.currentScaleValue, scrollTop: container.scrollTop };
          }
          cur = v;
          empty.removeAttribute('data-show');
          await load(v);
          if (restore) flash('updated');
        }
        setDot('#3fb950');
      } else {
        cur = null;
        let info = null;
        try { info = await r.json(); } catch {}
        showEmpty(info);
        setDot('#d29922');
      }
    } catch { setDot('#f85149'); }
  }
  setTimeout(tick, 1500);
}
tick();

// --- Annotations (private) & Comments (Git-backed shared co-author threads). ---
const fab = document.getElementById('fab');
const sfab = document.getElementById('sfab');
const pop = document.getElementById('pop');
const popq = document.getElementById('popq');
const popnote = document.getElementById('popnote');
const ctoggle = document.getElementById('ctoggle');
const ccount = document.getElementById('ccount');
const panel = document.getElementById('panel');
const panellist = document.getElementById('panellist');
const stoggle = document.getElementById('stoggle');
const scount = document.getElementById('scount');
const spanel = document.getElementById('spanel');
const spanellist = document.getElementById('spanellist');
const sshowResolved = document.getElementById('sshowresolved');
const spop = document.getElementById('spop');
const spopTitle = document.getElementById('spoptitle');
const spopQ = document.getElementById('spopq');
const spopMsgs = document.getElementById('spopmsgs');
const spopAuthor = document.getElementById('spopauthor');
const spopNote = document.getElementById('spopnote');
const spopDel = document.getElementById('spopdel');
const spopResolve = document.getElementById('spopresolve');
const spopSubmit = document.getElementById('spopsubmit');
const SHARED_KEEP = '#bar, #spanel, #sfab, #spop, .wlm-spin, .wlm-scard';
let pending = null;
let sharedPending = null;
let sharedPopThread = null;
let lastShared = [];
let lastSharedJson = '';
let sharedAuthor = 'Researcher';
let sharedReplyEditing = false;

// Reject full-page / container rects emitted by pdf.js .textLayer.selecting .endOfContent or bad stored rects.
function isBogusPageRect(w, h, pageW, pageH) {
  if (!(w > 0 && h > 0)) return true;
  if (pageW > 0 && pageH > 0) {
    if (h > pageH * 0.45 && w > pageW * 0.25) return true;
    if (w > pageW * 0.85 && h > pageH * 0.15) return true;
  }
  return false;
}
function textSelectionRects(range, pageEl, pr) {
  const root = pageEl.querySelector('.textLayer') || pageEl;
  const out = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(n) {
      const p = n.parentElement;
      if (!p || p.closest('.endOfContent, .wlm-scard, .wlm-spin')) return NodeFilter.FILTER_REJECT;
      if (!n.nodeValue || !n.nodeValue.trim()) return NodeFilter.FILTER_SKIP;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let tn;
  while ((tn = walker.nextNode())) {
    const nr = document.createRange();
    nr.selectNodeContents(tn);
    if (nr.compareBoundaryPoints(Range.START_TO_END, range) <= 0) continue;
    if (nr.compareBoundaryPoints(Range.END_TO_START, range) >= 0) continue;
    const len = tn.nodeValue.length;
    const sOff = tn === range.startContainer ? range.startOffset : 0;
    const eOff = tn === range.endContainer ? range.endOffset : len;
    if (eOff <= sOff) continue;
    nr.setStart(tn, sOff);
    nr.setEnd(tn, eOff);
    for (const cr of nr.getClientRects()) {
      if (cr.right < pr.left || cr.left > pr.right || cr.bottom < pr.top || cr.top > pr.bottom) continue;
      if (isBogusPageRect(cr.width, cr.height, pr.width, pr.height)) continue;
      out.push(cr);
    }
  }
  if (out.length) return out;
  const inIgnored = (n) => {
    const el = n && (n.nodeType === 3 ? n.parentElement : n);
    return Boolean(el && el.closest && el.closest('.endOfContent, .wlm-scard, .wlm-spin'));
  };
  if (inIgnored(range.commonAncestorContainer) || inIgnored(range.startContainer) || inIgnored(range.endContainer)) {
    return [];
  }
  return [...range.getClientRects()].filter((cr) =>
    cr.right >= pr.left && cr.left <= pr.right && cr.bottom >= pr.top && cr.top <= pr.bottom &&
    !isBogusPageRect(cr.width, cr.height, pr.width, pr.height),
  );
}
// The selection's start point, converted to PDF points from the page's top-left (synctex space).
function selectionAnchor() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const quote = sel.toString().trim();
  if (!quote) return null;
  const range = sel.getRangeAt(0);
  let node = range.startContainer;
  if (node.nodeType === 3) node = node.parentElement;
  if (node && node.closest && node.closest('.wlm-scard, .wlm-spin')) return null;
  const pageEl = node && node.closest ? node.closest('.page') : null;
  if (!pageEl || !pageEl.dataset.pageNumber) return null;
  const page = Number(pageEl.dataset.pageNumber);
  const view = pdfViewer.getPageView(page - 1);
  if (!view || !view.viewport) return null;
  const vp = view.viewport;
  const pr = pageEl.getBoundingClientRect();
  const rects = textSelectionRects(range, pageEl, pr);
  if (!rects.length) return null;
  const r = rects[0];
  // The SyncTeX anchor: inside the first rect, a little in from where the selection starts and
  // half-way down. Its corner is outside the line's box whenever the first glyph's ink begins left
  // of it (a line starting at the margin), and SyncTeX then answers with some other box: another
  // file entirely (a comment on the intro was placed in related work). Kept near the start, not the
  // middle, since one printed line can hold two source lines and the quote begins in the first.
  const solid = [...rects].find((c) => c.width > 0 && c.height > 0) || r;
  const ax = solid.left + Math.min(solid.width / 2, 4), ay = solid.top + solid.height / 2;
  // The page has a border (--page-border), so its content origin is inset by the border width;
  // measure offsets from the content box (clientLeft/Top = border widths) to match where the
  // highlight layer — an absolutely-positioned child — is anchored. Without this, highlights sit
  // a couple of px low.
  const bl = pageEl.clientLeft, bt = pageEl.clientTop;
  const px = (cx) => cx - pr.left - bl, py = (cy) => cy - pr.top - bt;
  const [pdfX, pdfY] = vp.convertToPdfPoint(px(ax), py(ay));
  // Capture every text-node selection rect on this page (in PDF coords) for a persistent highlight.
  // Uses pdf.js's own convert fns both ways, so rendering later round-trips back to the same spot.
  const hlRects = [];
  for (const cr of rects) {
    const left = Math.max(pr.left + bl, cr.left);
    const right = Math.min(pr.right - bl, cr.right);
    const top = Math.max(pr.top + bt, cr.top);
    const bottom = Math.min(pr.bottom - bt, cr.bottom);
    if (!(right > left && bottom > top)) continue;
    const [x1, y1] = vp.convertToPdfPoint(px(left), py(top));
    const [x2, y2] = vp.convertToPdfPoint(px(right), py(bottom));
    if ([x1, y1, x2, y2].every(Number.isFinite)) hlRects.push([x1, y1, x2, y2]);
  }
  return { page, x: pdfX - vp.viewBox[0], y: vp.viewBox[3] - pdfY, quote, cx: r.left, cy: r.top, rects: hlRects };
}

document.addEventListener('selectionchange', () => {
  if (pop.style.display === 'block' || spop.style.display === 'block') return;
  const a = selectionAnchor();
  if (a) {
    fab._anchor = a;
    sfab._anchor = a;
    const top = Math.max(40, a.cy - 34) + 'px';
    const left = Math.max(8, Math.min(window.innerWidth - 210, a.cx));
    fab.style.left = left + 'px';
    fab.style.top = top;
    fab.style.display = 'block';
    sfab.style.left = Math.min(window.innerWidth - 105, left + (fab.offsetWidth || 92) + 6) + 'px';
    sfab.style.top = top;
    sfab.style.display = 'block';
  } else {
    fab.style.display = 'none';
    sfab.style.display = 'none';
  }
});

fab.addEventListener('mousedown', (e) => e.preventDefault()); // don't drop the selection
sfab.addEventListener('mousedown', (e) => e.preventDefault()); // don't drop the selection
fab.addEventListener('click', () => {
  const a = fab._anchor;
  if (!a) return;
  closeSpop();
  pending = a;
  popEdit = null;
  pop.classList.remove('editing');
  popq.textContent = a.quote.length > 180 ? a.quote.slice(0, 180) + '…' : a.quote;
  fab.style.display = 'none';
  sfab.style.display = 'none';
  pop.style.left = Math.min(window.innerWidth - 280, a.cx) + 'px';
  pop.style.top = Math.min(window.innerHeight - 170, a.cy + 8) + 'px';
  pop.style.display = 'block';
  popnote.value = '';
  popnote.focus();
});
sfab.addEventListener('click', () => {
  const a = sfab._anchor;
  if (!a) return;
  closePop();
  fab.style.display = 'none';
  sfab.style.display = 'none';
  openNewSharedPop(a);
});

/** The comment the popup edits, when it was opened on one (else it writes a new one). */
let popEdit = null;
/** Open the note popup on comment c, near (x, y): the same box that wrote it, to edit or delete it. */
function openEditPop(c, x, y) {
  pending = null;
  popEdit = c;
  const quote = c.quote || '';
  popq.textContent = quote.length > 180 ? quote.slice(0, 180) + '…' : quote;
  popq.style.display = quote ? '' : 'none';
  fab.style.display = 'none';
  sfab.style.display = 'none';
  pop.classList.add('editing');
  pop.style.left = Math.max(8, Math.min(window.innerWidth - 280, x)) + 'px';
  pop.style.top = Math.max(40, Math.min(window.innerHeight - 170, y + 8)) + 'px';
  pop.style.display = 'block';
  popnote.value = c.note;
  popnote.focus();
  popnote.setSelectionRange(popnote.value.length, popnote.value.length);
}
function closePop() {
  pop.style.display = 'none';
  pop.classList.remove('editing');
  popq.style.display = '';
  pending = null;
  popEdit = null;
}
document.getElementById('popcancel').onclick = closePop;
// A press outside the popup (back on the page, the panel, the toolbar) saves what it holds and
// closes it. An empty note just closes: no new comment, and an edited one is left as it was.
document.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || pop.style.display !== 'block') return;
  if (e.target && e.target.closest && e.target.closest('#sfab, #spop, #spanel, .wlm-spin, .wlm-scard')) return;
  if (e.target && e.target.closest && e.target.closest('#pop, #send-comments')) return;
  if (popnote.value.trim()) document.getElementById('popsave').click();
  else closePop();
}, true);
document.getElementById('popdel').onclick = async () => {
  const c = popEdit;
  if (!c) return;
  closePop();
  try {
    await fetch(cbase() + '/' + encodeURIComponent(c.id) + '/delete', { method: 'POST' });
    flash('annotation deleted — ↶ Undo brings it back');
  } catch { flash('delete failed'); }
  refreshComments();
};
popnote.addEventListener('keydown', (e) => commentShortcut(e,
  () => document.getElementById('popsave').click(),
  () => document.getElementById('popsend').click(),
  () => document.getElementById('popcancel').click(),
));
/** Save what the popup holds: the comment as stored, or null when there is none. */
async function savePop() {
  let saved = null;
  if (popEdit) {
    const c = popEdit;
    const text = popnote.value.trim();
    if (!text) { popnote.focus(); return null; }
    closePop();
    try {
      const r = await fetch(cbase() + '/' + encodeURIComponent(c.id) + '/update', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ note: text }),
      });
      if (r.ok) saved = await r.json();
      flash(r.ok ? 'annotation updated' : 'update failed');
    } catch { flash('update failed'); }
    refreshComments();
    return saved;
  }
  if (!pending) return null;
  const note = popnote.value.trim();
  if (!note) { popnote.focus(); return null; }
  pop.style.display = 'none';
  try {
    const r = await fetch('/p/' + encodeURIComponent(ID) + '/comments', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ page: pending.page, x: pending.x, y: pending.y, quote: pending.quote, rects: pending.rects, note }),
    });
    if (r.ok) saved = await r.json();
    flash(r.ok ? 'annotation added' : 'annotation failed');
    refreshComments();
  } catch { flash('annotation failed'); }
  pending = null;
  return saved;
}
document.getElementById('popsave').onclick = () => { void savePop(); };

let editingId = null; // pause auto-refresh while a note is being edited, so it isn't wiped

function setPanel(open) {
  if (open) setSharedPanel(false);
  panel.classList.toggle('open', open);
  ctoggle.classList.toggle('on', open);
  postPdfState();
}
ctoggle.addEventListener('click', () => setPanel(!panel.classList.contains('open')));

// The panel overlays the page rather than sitting beside it, so clicking through to the PDF is
// the natural way to dismiss it — and in an embedded browser (VS Code's Simple Browser) the
// toolbar toggle is an awkward reach. Chrome the user clicks *while working with* the panel
// never dismisses: the toolbar (whose own toggle would otherwise fire twice), the panel itself,
// the selection button and its note popup.
const PANEL_KEEP = '#bar, #panel, #fab, #pop';
// pointerdown, not click: a drag that selects PDF text should dismiss on press, and the panel
// overlays the viewer, so closing it mid-drag shifts nothing under the cursor.
document.addEventListener('pointerdown', (e) => {
  // Primary button only: touch and pen both report button 0, so no touch gesture is lost — but
  // right-clicking the PDF to reach the context menu, or middle-clicking to autoscroll, is not a
  // dismissal, and closing the panel behind the menu that just opened is not what was asked.
  if (e.button !== 0) return;
  if (!panel.classList.contains('open')) return;
  // An in-progress note edit lives inside the panel: an incidental click would move the edit box
  // out from under the user and strand editingId set, which freezes every later refresh. The
  // deliberate route out — the toolbar toggle — is unchanged.
  if (editingId) return;
  const el = e.target;
  if (el && el.closest && el.closest(PANEL_KEEP)) return;
  if (el && el.closest && el.closest(SHARED_KEEP)) return;
  if (commentAt(e.clientX, e.clientY)) return;
  setPanel(false);
});
/** The comment whose highlight is under the point, if any. */
function commentAt(x, y) {
  for (const hl of document.querySelectorAll('.wlm-hl')) {
    const r = hl.getBoundingClientRect();
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return hl.parentElement.dataset.cid;
  }
  return null;
}

/** Open comment cid in the note popup, near (x, y). */
function editComment(cid, x, y) {
  const c = lastComments.find((v) => v.id === cid);
  if (c) openEditPop(c, x, y);
}
// A plain click (nothing selected) on a comment's highlight edits that comment. The highlights
// themselves take no pointer events, so selecting text under them works as before. Judged on
// pointerdown + pointerup at one spot, not on 'click': once text has been selected, pdf.js moves
// its text layer's end marker under the pointer on press, and the browser then sends no click.
let pressAt = null;
document.addEventListener('pointerdown', (e) => {
  pressAt = e.button === 0 && !(e.target.closest && (e.target.closest(PANEL_KEEP) || e.target.closest(SHARED_KEEP))) ? [e.clientX, e.clientY] : null;
}, true);
document.addEventListener('pointerup', (e) => {
  const at = pressAt;
  pressAt = null;
  if (!at || e.button !== 0 || Math.hypot(e.clientX - at[0], e.clientY - at[1]) > 4) return;
  if (pop.style.display === 'block' || spop.style.display === 'block') return;
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed) return;
  const cid = commentAt(e.clientX, e.clientY);
  if (cid) editComment(cid, e.clientX, e.clientY);
  else {
    const sid = sharedCommentAt(e.clientX, e.clientY);
    if (sid) {
      const t = lastShared.find((v) => v.id === sid);
      if (t) {
        if (isSharedCollapsed(t)) {
          setSharedCollapsed(t, false);
        } else {
          openThreadPop(t, e.clientX, e.clientY);
        }
      }
    }
  }
});

window.addEventListener('keydown', (e) => {
  // defaultPrevented: the note popup's own Escape handled it first. editingId: an in-progress
  // note edit lives inside the panel, and closing it would move it out from under the user.
  if (e.key !== 'Escape' || e.defaultPrevented || editingId) return;
  // The popup's Escape is bound to its textarea, so a click on the quote (which is scrollable,
  // and not focusable) leaves Escape unhandled — cancel the popup before dismissing the panel,
  // so one keypress never does both.
  if (pop.style.display === 'block') { document.getElementById('popcancel').click(); return; }
  if (panel.classList.contains('open')) setPanel(false);
});

const undoBtn = document.getElementById('undodel');
undoBtn.addEventListener('click', async () => {
  try {
    const { restored } = await (await fetch(cbase() + '/undo', { method: 'POST' })).json();
    if (restored) refreshComments();
  } catch {}
});

// The standalone viewer copies a ready-made prompt to paste into a chat.
async function copyText(t) {
  try {
    await navigator.clipboard.writeText(t);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = t; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      const ok = document.execCommand('copy'); ta.remove();
      return ok;
    } catch { return false; }
  }
}
const askBtn = document.getElementById('askclaude');
askBtn.addEventListener('click', async () => {
  if (agentHost) { sendAllComments(); return; }
  const label = askBtn.textContent;
  const n = Number(ccount.textContent) || 0;
  if (!n) { askBtn.textContent = 'No open annotations'; setTimeout(() => { askBtn.textContent = label; }, 1400); return; }
  const prompt = 'Please address my ' + n + ' PDF annotation' + (n === 1 ? '' : 's') +
    ' in project ' + JSON.stringify(ID) + ': call list_comments with pdfOnly: true, make each edit at ' +
    'its file:line (use the quoted text to pin the exact spot), recompile, then call ' +
    'resolve_comments with the ids you handled.';
  const ok = await copyText(prompt);
  askBtn.textContent = ok ? '✓ Copied' : 'Copy failed';
  setTimeout(() => { askBtn.textContent = label; }, 1800);
});

let lastComments = [];
const cbase = () => '/p/' + encodeURIComponent(ID) + '/comments';

// Persistent highlights over commented regions. Rects are stored in PDF space, so they re-project
// correctly at any zoom; layers are children of each page div, so they scroll with the page.
function projectPdfRect(r, vp, pageW, pageH) {
  // v6 has no rectangle converter — map the two corner points individually.
  const [ax, ay] = vp.convertToViewportPoint(r[0], r[1]);
  const [bx, by] = vp.convertToViewportPoint(r[2], r[3]);
  let left = Math.min(ax, bx), top = Math.min(ay, by);
  let right = Math.max(ax, bx), bottom = Math.max(ay, by);
  if (isBogusPageRect(right - left, bottom - top, pageW, pageH)) return null;
  if (pageW > 0 && pageH > 0) {
    left = Math.max(0, left); top = Math.max(0, top);
    right = Math.min(pageW, right); bottom = Math.min(pageH, bottom);
  }
  const w = right - left, h = bottom - top;
  return w > 0 && h > 0 ? { left, top, width: w, height: h } : null;
}
function clearHighlights() {
  for (const l of document.querySelectorAll('.wlm-hl-layer')) l.remove();
}
function renderHighlights() {
  // Best-effort: never let a highlighting error break the panel or pdf.js event handlers.
  try {
    clearHighlights();
    for (const c of lastComments) {
      if (!c.rects || !c.rects.length) continue;
      const view = pdfViewer.getPageView(c.page - 1);
      if (!view || !view.viewport || !view.div) continue;
      const vp = view.viewport;
      const pageW = view.div.clientWidth, pageH = view.div.clientHeight;
      const layer = document.createElement('div');
      layer.className = 'wlm-hl-layer';
      layer.dataset.cid = c.id;
      for (const r of c.rects) {
        const rect = projectPdfRect(r, vp, pageW, pageH);
        if (!rect) continue;
        const hl = document.createElement('div');
        hl.className = 'wlm-hl';
        hl.style.cssText = 'left:' + rect.left + 'px;top:' + rect.top + 'px;width:' + rect.width + 'px;height:' + rect.height + 'px';
        layer.appendChild(hl);
      }
      if (layer.childElementCount > 0) view.div.appendChild(layer);
    }
  } catch {
    /* highlights are cosmetic; ignore */
  }
}
eventBus.on('pagerendered', renderHighlights);
eventBus.on('scalechanging', () => requestAnimationFrame(renderHighlights));

async function refreshComments() {
  if (editingId) return;
  let list = [];
  try {
    list = await (await fetch(cbase(), { cache: 'no-store' })).json();
  } catch { return; }
  ccount.textContent = String(list.length);
  ctoggle.classList.toggle('has-comments', list.length > 0);
  lastComments = list;
  updateToolbarSend();
  postPdfState();
  // Build the panel first so nothing (e.g. a highlight error) can keep the list from rendering.
  panellist.replaceChildren();
  if (!list.length) {
    const d = document.createElement('div');
    d.className = 'wlm-hint';
    d.textContent = 'No open annotations. Select text in the PDF, then click “Annotate”.';
    panellist.appendChild(d);
  } else {
    for (const c of list) panellist.appendChild(renderComment(c));
  }
  renderHighlights();
}

function setHot(cid, on) {
  for (const hl of document.querySelectorAll('.wlm-hl-layer[data-cid="' + cid + '"] .wlm-hl')) {
    hl.classList.toggle('hot', on);
  }
}

function renderComment(c) {
  const item = document.createElement('div');
  item.className = 'wlm-item';
  item.dataset.cid = c.id;
  // Hovering a row emphasizes its highlight so you can spot where it is on the page.
  item.onmouseenter = () => setHot(c.id, true);
  item.onmouseleave = () => setHot(c.id, false);

  const top = document.createElement('div');
  top.className = 'wlm-itop';
  const loc = document.createElement('span');
  loc.className = 'loc';
  const num = document.createElement('span');
  num.className = 'wlm-num';
  num.textContent = '#' + c.number;
  loc.append(num, document.createTextNode(' ' + (c.file ? c.file + ':' + c.line : 'page ' + c.page)));
  const hasSource = Boolean(typeof c.file === 'string' && c.file && Number.isInteger(c.line) && c.line > 0);
  loc.title = hasSource && sourceHost
    ? 'Jump to page ' + c.page + ' and ' + c.file + ':' + c.line
    : 'Jump to page ' + c.page;
  const jumpToComment = () => {
    pdfViewer.currentPageNumber = c.page;
    if (hasSource && sourceHost) {
      window.parent.postMessage({ type: 'wlm-open-source', file: c.file, line: c.line }, sourceHost);
    }
  };
  loc.onclick = jumpToComment;
  const acts = document.createElement('span');
  acts.className = 'wlm-acts';
  if (hasSource) {
    const srcBtn = document.createElement('button');
    srcBtn.type = 'button';
    srcBtn.className = 'wlm-open-src';
    srcBtn.textContent = '\u2197';
    srcBtn.title = 'Open ' + c.file + ':' + c.line + ' in editor';
    srcBtn.setAttribute('aria-label', srcBtn.title);
    srcBtn.onclick = jumpToComment;
    acts.append(srcBtn);
  }
  const editBtn = document.createElement('button');
  editBtn.textContent = '✎'; editBtn.title = 'Edit annotation';
  const delBtn = document.createElement('button');
  delBtn.className = 'wlm-del'; delBtn.textContent = '🗑'; delBtn.title = 'Delete annotation';
  acts.append(commentSendButton(c), editBtn, delBtn);
  top.append(loc, acts);

  const note = document.createElement('div');
  note.className = 'note';
  note.textContent = c.note;
  note.title = 'Click to edit (page ' + c.page + ')';
  note.onclick = (e) => { pdfViewer.currentPageNumber = c.page; openEditPop(c, e.clientX - 280, e.clientY); };

  item.append(top, note);

  editBtn.onclick = () => startEdit(item, c);
  delBtn.onclick = async () => {
    delBtn.disabled = true;
    try { await fetch(cbase() + '/' + encodeURIComponent(c.id) + '/delete', { method: 'POST' }); } catch {}
    refreshComments();
  };
  return item;
}

function startEdit(item, c) {
  editingId = c.id;
  item.querySelector('.wlm-acts').style.display = 'none';
  const note = item.querySelector('.note');
  const box = document.createElement('div');
  box.className = 'wlm-edit';
  const ta = document.createElement('textarea');
  ta.value = c.note;
  const row = document.createElement('div');
  row.className = 'row';
  const cancel = document.createElement('button');
  cancel.textContent = 'Cancel';
  const save = document.createElement('button');
  save.textContent = 'Save';
  const del = document.createElement('button');
  del.className = 'wlm-del';
  del.textContent = 'Delete';
  del.title = 'Delete the annotation (↶ Undo in the panel brings it back)';
  row.append(del, cancel, save);
  box.append(ta, row);
  note.replaceWith(box);
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
  const done = () => { editingId = null; refreshComments(); };
  ta.addEventListener('keydown', (e) => commentShortcut(e, () => save.click(), () => saveEdit(true), done));
  cancel.onclick = done;
  del.onclick = async () => {
    del.disabled = true;
    try { await fetch(cbase() + '/' + encodeURIComponent(c.id) + '/delete', { method: 'POST' }); } catch {}
    done();
  };
  save.onclick = () => saveEdit(false);
  async function saveEdit(send) {
    if (save.disabled || (send && sending)) return;
    const text = ta.value.trim();
    if (!text) { ta.focus(); return; }
    save.disabled = true;
    try {
      const r = await fetch(cbase() + '/' + encodeURIComponent(c.id) + '/update', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ note: text }),
      });
      if (!r.ok) throw new Error('update failed');
    } catch {
      flash('update failed');
      save.disabled = false;
      ta.focus();
      return;
    }
    done();
    if (send) sendAllComments({ id: c.id, note: text });
  }
}
// --- Shared Comments: Git-backed co-author threads (.weblatexmcp/comments/<id>.json). ---
const sbase = () => '/p/' + encodeURIComponent(ID) + '/shared-comments';
const SHARED_AUTHOR_KEY = 'wlm-shared-author';
const SHARED_HIDDEN_KEY = 'wlm-shared-hidden:' + ID;
const SHARED_POS_KEY = 'wlm-shared-pos:' + ID;
function loadHiddenShared() {
  try {
    const raw = localStorage.getItem(SHARED_HIDDEN_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? new Set(arr.filter((v) => typeof v === 'string')) : new Set();
  } catch { return new Set(); }
}
function loadSharedPos() {
  const m = new Map();
  try {
    const raw = localStorage.getItem(SHARED_POS_KEY);
    if (!raw) return m;
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object') return m;
    for (const [k, v] of Object.entries(obj)) {
      if (v && typeof v === 'object' && Number.isFinite(v.fx) && Number.isFinite(v.fy)) {
        m.set(k, { fx: v.fx, fy: v.fy });
      }
    }
  } catch {}
  return m;
}
const hiddenShared = loadHiddenShared();
const sharedPos = loadSharedPos();
const shownResolvedShared = new Set();
function saveHiddenShared() {
  try { localStorage.setItem(SHARED_HIDDEN_KEY, JSON.stringify([...hiddenShared])); } catch {}
}
function saveSharedPos() {
  try { localStorage.setItem(SHARED_POS_KEY, JSON.stringify(Object.fromEntries(sharedPos))); } catch {}
}
function forgetSharedUiState(tid) {
  hiddenShared.delete(tid);
  shownResolvedShared.delete(tid);
  sharedPos.delete(tid);
  saveHiddenShared();
  saveSharedPos();
}
function clampSharedCardPos(left, top, cardW, pageDiv) {
  const cr = container.getBoundingClientRect();
  const pr = pageDiv.getBoundingClientRect();
  const minLeft = Math.min(4, cr.left - pr.left + 4);
  const maxLeft = Math.max(pageDiv.clientWidth - cardW - 4, cr.right - pr.left - cardW - 4);
  const maxTop = pageDiv.clientHeight > 0 ? Math.max(4, pageDiv.clientHeight - 40) : Infinity;
  return {
    left: Math.max(minLeft, Math.min(maxLeft, left)),
    top: Math.max(4, Math.min(maxTop, top)),
  };
}
function isSharedCollapsed(t) {
  return hiddenShared.has(t.id) || (t.resolved && !shownResolvedShared.has(t.id));
}
function setSharedCollapsed(t, collapsed) {
  if (collapsed) {
    hiddenShared.add(t.id);
    shownResolvedShared.delete(t.id);
  } else {
    hiddenShared.delete(t.id);
    if (t.resolved) shownResolvedShared.add(t.id);
  }
  saveHiddenShared();
  renderSharedHighlights();
}
function currentSharedAuthor() {
  const fromInput = spopAuthor.value.trim();
  if (fromInput) return fromInput;
  try {
    const saved = localStorage.getItem(SHARED_AUTHOR_KEY);
    if (saved && saved.trim()) return saved.trim();
  } catch {}
  return sharedAuthor || 'Researcher';
}
function rememberSharedAuthor(name) {
  const v = String(name || '').trim();
  if (!v) return;
  try { localStorage.setItem(SHARED_AUTHOR_KEY, v); } catch {}
}
function formatShortDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const diff = Date.now() - d.getTime();
  if (diff >= 0 && diff < 60000) return 'just now';
  if (diff >= 0 && diff < 3600000) return Math.floor(diff / 60000) + 'm ago';
  if (diff >= 0 && diff < 86400000) return Math.floor(diff / 3600000) + 'h ago';
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
function setSharedPanel(open) {
  if (open) setPanel(false);
  spanel.classList.toggle('open', open);
  stoggle.classList.toggle('on', open);
  postPdfState();
}
stoggle.addEventListener('click', () => setSharedPanel(!spanel.classList.contains('open')));
document.getElementById('sclose').addEventListener('click', () => setSharedPanel(false));
sshowResolved.addEventListener('change', () => { renderSharedPanel(); renderSharedHighlights(); });

function positionSpop(x, y) {
  const w = 296;
  spop.style.left = Math.max(8, Math.min(window.innerWidth - w - 12, x)) + 'px';
  spop.style.top = Math.max(40, Math.min(window.innerHeight - 280, y + 8)) + 'px';
}
function closeSpop() {
  spop.style.display = 'none';
  sharedPending = null;
  sharedPopThread = null;
  spopNote.value = '';
}
function openNewSharedPop(a) {
  sharedPending = a;
  sharedPopThread = null;
  spopTitle.textContent = 'New shared comment';
  const q = a.quote || '';
  spopQ.textContent = q.length > 180 ? q.slice(0, 180) + '…' : q;
  spopQ.style.display = q ? '' : 'none';
  spopMsgs.replaceChildren();
  spopMsgs.style.display = 'none';
  spopDel.style.display = 'none';
  spopResolve.style.display = 'none';
  document.getElementById('spopcancel').style.display = '';
  spopSubmit.textContent = 'Post comment';
  spopAuthor.value = currentSharedAuthor();
  spopNote.placeholder = 'Share a comment with co-authors… (Ctrl/⌘+⏎ to post, Esc to cancel)';
  spopNote.value = '';
  positionSpop(a.cx, a.cy);
  spop.style.display = 'block';
  spopNote.focus();
}
function renderSpopMessages(thread) {
  spopMsgs.replaceChildren();
  for (const m of thread.messages || []) {
    const row = document.createElement('div');
    row.className = 'wlm-smsg';
    const meta = document.createElement('div');
    meta.className = 'wlm-smsg-meta';
    const who = document.createElement('b');
    who.textContent = m.author;
    const when = document.createElement('span');
    when.textContent = formatShortDate(m.createdAt);
    meta.append(who, when);
    const body = document.createElement('div');
    body.className = 'wlm-smsg-text';
    body.textContent = m.text;
    row.append(meta, body);
    spopMsgs.appendChild(row);
  }
  spopMsgs.style.display = (thread.messages && thread.messages.length) ? '' : 'none';
}
function openThreadPop(t, x, y) {
  closePop();
  sharedPending = null;
  sharedPopThread = t;
  spopTitle.replaceChildren(document.createTextNode(t.author + ' · ' + formatShortDate(t.createdAt)));
  if (t.resolved) {
    const badge = document.createElement('span');
    badge.className = 'wlm-sbadge';
    badge.textContent = 'Resolved';
    spopTitle.appendChild(badge);
  }
  const q = t.quote || '';
  spopQ.textContent = q.length > 180 ? q.slice(0, 180) + '…' : q;
  spopQ.style.display = q ? '' : 'none';
  renderSpopMessages(t);
  spopDel.style.display = '';
  spopResolve.style.display = '';
  spopResolve.textContent = t.resolved ? 'Reopen' : 'Resolve';
  document.getElementById('spopcancel').style.display = 'none';
  spopSubmit.textContent = 'Reply';
  spopAuthor.value = currentSharedAuthor();
  spopNote.placeholder = 'Write a reply… (Ctrl/⌘+⏎ to send, Esc to close)';
  spopNote.value = '';
  positionSpop(x, y);
  spop.style.display = 'block';
  spopNote.focus();
}
document.getElementById('spopclose').onclick = closeSpop;
document.getElementById('spopcancel').onclick = closeSpop;
spopAuthor.addEventListener('change', () => rememberSharedAuthor(spopAuthor.value));
spopNote.addEventListener('keydown', (e) => {
  if (e.isComposing) return;
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeSpop(); }
  else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    if (!e.repeat) spopSubmit.click();
  }
});
spopSubmit.addEventListener('click', async () => {
  const text = spopNote.value.trim();
  if (!text) { spopNote.focus(); return; }
  const author = currentSharedAuthor();
  rememberSharedAuthor(author);
  spopSubmit.disabled = true;
  try {
    if (sharedPopThread) {
      const tid = sharedPopThread.id;
      const r = await fetch(sbase() + '/' + encodeURIComponent(tid) + '/reply', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, author }),
      });
      if (r.ok) {
        const updated = await r.json();
        sharedPopThread = updated;
        renderSpopMessages(updated);
        spopNote.value = '';
        flash('reply posted');
        await refreshSharedComments();
      } else flash('reply failed');
    } else if (sharedPending) {
      const a = sharedPending;
      const r = await fetch(sbase(), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          surface: '', page: a.page, x: a.x, y: a.y, quote: a.quote, rects: a.rects, note: text, author,
        }),
      });
      if (r.ok) {
        closeSpop();
        flash('shared comment saved');
        await refreshSharedComments();
      } else flash('comment failed');
    }
  } catch { flash('comment failed'); }
  finally { spopSubmit.disabled = false; }
});
spopResolve.addEventListener('click', async () => {
  const t = sharedPopThread;
  if (!t) return;
  const next = !t.resolved;
  const author = currentSharedAuthor();
  rememberSharedAuthor(author);
  spopResolve.disabled = true;
  try {
    const r = await fetch(sbase() + '/' + encodeURIComponent(t.id) + '/resolve', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ resolved: next, author }),
    });
    if (r.ok) {
      const updated = await r.json();
      if (updated.resolved) shownResolvedShared.delete(t.id);
      closeSpop();
      flash(updated.resolved ? 'comment resolved' : 'comment reopened');
      await refreshSharedComments();
    } else flash('update failed');
  } catch { flash('update failed'); }
  finally { spopResolve.disabled = false; }
});
spopDel.addEventListener('click', async () => {
  const t = sharedPopThread;
  if (!t) return;
  spopDel.disabled = true;
  try {
    const r = await fetch(sbase() + '/' + encodeURIComponent(t.id) + '/delete', { method: 'POST' });
    if (r.ok) {
      closeSpop();
      forgetSharedUiState(t.id);
      flash('shared comment deleted');
      await refreshSharedComments();
    } else flash('delete failed');
  } catch { flash('delete failed'); }
  finally { spopDel.disabled = false; }
});

document.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  const el = e.target;
  if (el && el.closest && el.closest(SHARED_KEEP)) return;
  if (spop.style.display === 'block') closeSpop();
  if (spanel.classList.contains('open') && !sharedReplyEditing && !sharedCommentAt(e.clientX, e.clientY)) {
    setSharedPanel(false);
  }
});
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (spop.style.display === 'block') { e.preventDefault(); e.stopPropagation(); closeSpop(); return; }
  if (spanel.classList.contains('open') && !sharedReplyEditing) {
    e.preventDefault(); e.stopPropagation(); setSharedPanel(false);
  }
}, true);

function sharedCommentAt(x, y) {
  for (const hl of document.querySelectorAll('.wlm-shl')) {
    const r = hl.getBoundingClientRect();
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return hl.parentElement.dataset.sid;
  }
  return null;
}
function setSharedHot(sid, on) {
  for (const hl of document.querySelectorAll('.wlm-shl-layer[data-sid="' + sid + '"] .wlm-shl')) {
    hl.classList.toggle('hot', on);
  }
  for (const pin of document.querySelectorAll('.wlm-spin[data-sid="' + sid + '"]')) {
    pin.classList.toggle('hot', on);
  }
  for (const card of document.querySelectorAll('.wlm-scard[data-sid="' + sid + '"]')) {
    card.classList.toggle('hot', on);
  }
}
let activeSharedDragId = null;
let pendingSharedRender = false;
function clearSharedHighlights(root) {
  const scope = root || document;
  for (const l of scope.querySelectorAll('.wlm-shl-layer')) l.remove();
  for (const p of scope.querySelectorAll('.wlm-spin')) p.remove();
  for (const c of scope.querySelectorAll('.wlm-scard')) c.remove();
}
function renderSharedHighlights(onlyPageNum) {
  if (activeSharedDragId !== null) {
    pendingSharedRender = true;
    return;
  }
  try {
    const scopedPage = Number.isInteger(onlyPageNum) && onlyPageNum > 0 ? onlyPageNum : null;
    if (scopedPage !== null) {
      const targetView = pdfViewer.getPageView(scopedPage - 1);
      if (!targetView || !targetView.div) return;
      clearSharedHighlights(targetView.div);
    } else {
      clearSharedHighlights();
    }
    const showRes = sshowResolved.checked;
    const cardsByPage = new Map();
    for (const t of lastShared) {
      if (t.resolved && !showRes) continue;
      if (!t.page) continue;
      if (scopedPage !== null && t.page !== scopedPage) continue;
      const view = pdfViewer.getPageView(t.page - 1);
      if (!view || !view.viewport || !view.div) continue;
      const vp = view.viewport;
      const pageW = view.div.clientWidth, pageH = view.div.clientHeight;
      let pinX = null;
      let pinY = null;
      if (Array.isArray(t.rects) && t.rects.length) {
        const layer = document.createElement('div');
        layer.className = 'wlm-shl-layer';
        layer.dataset.sid = t.id;
        for (const r of t.rects) {
          const rect = projectPdfRect(r, vp, pageW, pageH);
          if (!rect) continue;
          const hl = document.createElement('div');
          hl.className = 'wlm-shl' + (t.resolved ? ' resolved' : '');
          hl.style.cssText = 'left:' + rect.left + 'px;top:' + rect.top + 'px;width:' + rect.width + 'px;height:' + rect.height + 'px';
          layer.appendChild(hl);
          if (pinX === null) {
            pinX = Math.min(pageW - 14, rect.left + rect.width + 12);
            pinY = rect.top + rect.height / 2;
          }
        }
        if (layer.childElementCount > 0) view.div.appendChild(layer);
      }
      if (pinX === null && typeof t.x === 'number' && typeof t.y === 'number') {
        const [px, py] = vp.convertToViewportPoint(t.x + vp.viewBox[0], vp.viewBox[3] - t.y);
        pinX = Math.min(pageW - 14, Math.max(14, px + 14));
        pinY = Math.max(14, py);
      }
      if (pinX === null || pinY === null) continue;
      if (isSharedCollapsed(t)) {
        const pin = document.createElement('button');
        pin.type = 'button';
        pin.className = 'wlm-spin' + (t.resolved ? ' resolved' : '');
        pin.dataset.sid = t.id;
        const count = Array.isArray(t.messages) ? t.messages.length : 1;
        pin.textContent = String(count);
        const preview = t.messages && t.messages[0] ? t.messages[0].text.slice(0, 80) : '';
        pin.title = t.author + (preview ? ': ' + preview : '') + ' (click to show comment)';
        pin.setAttribute('aria-label', 'Show shared comment by ' + t.author + ' (' + count + ' messages)');
        pin.style.cssText = 'left:' + pinX + 'px;top:' + pinY + 'px';
        pin.addEventListener('mouseenter', () => setSharedHot(t.id, true));
        pin.addEventListener('mouseleave', () => setSharedHot(t.id, false));
        pin.addEventListener('click', (ev) => {
          ev.stopPropagation();
          setSharedCollapsed(t, false);
        });
        view.div.appendChild(pin);
      } else {
        const card = document.createElement('div');
        card.className = 'wlm-scard' + (t.resolved ? ' resolved' : '');
        card.dataset.sid = t.id;
        card.setAttribute('role', 'region');
        card.setAttribute('aria-label', 'Shared comment by ' + t.author);

        const head = document.createElement('div');
        head.className = 'wlm-scard-head';
        head.title = 'Drag to move (double-click to reset position)';
        const grip = document.createElement('span');
        grip.className = 'wlm-scard-grip';
        grip.setAttribute('aria-hidden', 'true');
        grip.innerHTML = '<svg width="8" height="12" viewBox="0 0 8 12" fill="currentColor"><circle cx="2" cy="2" r="1"/><circle cx="6" cy="2" r="1"/><circle cx="2" cy="6" r="1"/><circle cx="6" cy="6" r="1"/><circle cx="2" cy="10" r="1"/><circle cx="6" cy="10" r="1"/></svg>';
        const title = document.createElement('span');
        title.className = 'wlm-scard-title';
        title.textContent = t.author + ' · ' + formatShortDate(t.createdAt);
        if (t.resolved) {
          const badge = document.createElement('span');
          badge.className = 'wlm-sbadge';
          badge.textContent = 'Resolved';
          title.appendChild(badge);
        }
        const hideBtn = document.createElement('button');
        hideBtn.type = 'button';
        hideBtn.className = 'wlm-scard-hide';
        hideBtn.textContent = 'Hide';
        hideBtn.title = 'Collapse to pin button';
        hideBtn.setAttribute('aria-label', 'Hide comment popup');
        hideBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          setSharedCollapsed(t, true);
        });
        head.append(grip, title, hideBtn);
        head.addEventListener('pointerdown', (ev) => {
          if (ev.button !== 0) return;
          if (ev.target && ev.target.closest && ev.target.closest('button')) return;
          ev.preventDefault();
          ev.stopPropagation();
          const startX = ev.clientX;
          const startY = ev.clientY;
          const startLeft = parseFloat(card.style.left) || 0;
          const startTop = parseFloat(card.style.top) || 0;
          const cardW = card.offsetWidth || 220;
          let moved = false;
          let lastLeft = startLeft;
          let lastTop = startTop;
          activeSharedDragId = t.id;
          card.classList.add('dragging');
          try { head.setPointerCapture(ev.pointerId); } catch {}
          const onMove = (me) => {
            if (me.pointerId !== ev.pointerId) return;
            const dx = me.clientX - startX;
            const dy = me.clientY - startY;
            if (!moved && Math.hypot(dx, dy) < 3) return;
            moved = true;
            const clamped = clampSharedCardPos(startLeft + dx, startTop + dy, cardW, view.div);
            lastLeft = clamped.left;
            lastTop = clamped.top;
            card.style.left = lastLeft + 'px';
            card.style.top = lastTop + 'px';
          };
          const onEnd = (ue) => {
            if (ue.pointerId !== ev.pointerId) return;
            activeSharedDragId = null;
            card.classList.remove('dragging');
            head.removeEventListener('pointermove', onMove);
            head.removeEventListener('pointerup', onEnd);
            head.removeEventListener('pointercancel', onEnd);
            try { head.releasePointerCapture(ev.pointerId); } catch {}
            if (moved && view.div.clientWidth > 0 && view.div.clientHeight > 0) {
              sharedPos.set(t.id, {
                fx: lastLeft / view.div.clientWidth,
                fy: lastTop / view.div.clientHeight,
              });
              saveSharedPos();
            }
            if (pendingSharedRender) {
              pendingSharedRender = false;
              renderSharedHighlights();
            }
          };
          head.addEventListener('pointermove', onMove);
          head.addEventListener('pointerup', onEnd);
          head.addEventListener('pointercancel', onEnd);
        });
        head.addEventListener('dblclick', (ev) => {
          if (ev.target && ev.target.closest && ev.target.closest('button')) return;
          ev.stopPropagation();
          if (sharedPos.delete(t.id)) {
            saveSharedPos();
            renderSharedHighlights();
            flash('comment position reset');
          }
        });
        card.appendChild(head);

        const msgs = document.createElement('div');
        msgs.className = 'wlm-scard-msgs';
        const list = Array.isArray(t.messages) ? t.messages : [];
        for (let i = 0; i < list.length; i++) {
          const m = list[i];
          const mr = document.createElement('div');
          mr.className = 'wlm-scard-msg';
          if (list.length > 1 || m.author !== t.author) {
            const meta = document.createElement('div');
            meta.className = 'wlm-scard-meta';
            const who = document.createElement('b');
            who.textContent = m.author;
            const when = document.createElement('span');
            when.textContent = formatShortDate(m.createdAt);
            meta.append(who, when);
            mr.appendChild(meta);
          }
          const body = document.createElement('div');
          body.className = 'wlm-scard-text';
          body.textContent = m.text;
          mr.appendChild(body);
          msgs.appendChild(mr);
        }
        card.appendChild(msgs);

        const foot = document.createElement('div');
        foot.className = 'wlm-scard-foot';
        const resBtn = document.createElement('button');
        resBtn.type = 'button';
        resBtn.textContent = t.resolved ? 'Reopen' : 'Resolve';
        resBtn.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          resBtn.disabled = true;
          try {
            const r = await fetch(sbase() + '/' + encodeURIComponent(t.id) + '/resolve', {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ resolved: !t.resolved, author: currentSharedAuthor() }),
            });
            if (r.ok) {
              if (!t.resolved) shownResolvedShared.delete(t.id);
              flash(!t.resolved ? 'comment resolved' : 'comment reopened');
              await refreshSharedComments();
            } else flash('update failed');
          } catch { flash('update failed'); }
          finally { resBtn.disabled = false; }
        });
        const replyBtn = document.createElement('button');
        replyBtn.type = 'button';
        replyBtn.className = 'wlm-sreply';
        replyBtn.textContent = 'Reply';
        replyBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const cr = card.getBoundingClientRect();
          openThreadPop(t, cr.left, cr.bottom);
        });
        foot.append(resBtn, replyBtn);
        card.appendChild(foot);

        card.addEventListener('mouseenter', () => setSharedHot(t.id, true));
        card.addEventListener('mouseleave', () => setSharedHot(t.id, false));
        view.div.appendChild(card);

        if (!cardsByPage.has(view.div)) cardsByPage.set(view.div, []);
        cardsByPage.get(view.div).push({ id: t.id, card, pinY });
      }
    }
    const cRight = container.getBoundingClientRect().right;
    for (const [pageDiv, entries] of cardsByPage) {
      const cardW = Math.min(220, Math.max(150, pageDiv.clientWidth - 20));
      const rightRoom = cRight - pageDiv.getBoundingClientRect().right;
      const autoLeftPx = rightRoom >= cardW + 24
        ? (pageDiv.clientWidth + 12)
        : Math.max(8, pageDiv.clientWidth - cardW - 10);
      const autoEntries = [];
      for (const entry of entries) {
        entry.card.style.width = cardW + 'px';
        const custom = sharedPos.get(entry.id);
        if (custom && pageDiv.clientWidth > 0 && pageDiv.clientHeight > 0) {
          const clamped = clampSharedCardPos(
            custom.fx * pageDiv.clientWidth,
            custom.fy * pageDiv.clientHeight,
            cardW,
            pageDiv,
          );
          entry.card.style.left = clamped.left + 'px';
          entry.card.style.top = clamped.top + 'px';
        } else {
          autoEntries.push(entry);
        }
      }
      autoEntries.sort((a, b) => a.pinY - b.pinY);
      let prevBottom = 0;
      for (const entry of autoEntries) {
        entry.card.style.left = autoLeftPx + 'px';
        const top = Math.max(prevBottom ? prevBottom + 8 : 8, entry.pinY - 12);
        entry.card.style.top = top + 'px';
        prevBottom = top + (entry.card.offsetHeight || 96);
      }
    }
  } catch { /* cosmetic overlay; ignore */ }
}
eventBus.on('pagerendered', (ev) => renderSharedHighlights(ev && ev.pageNumber));
eventBus.on('scalechanging', () => requestAnimationFrame(() => renderSharedHighlights()));
if (typeof ResizeObserver === 'function') {
  let sharedResizeRaf = 0;
  new ResizeObserver(() => {
    if (!lastShared.length || sharedResizeRaf) return;
    sharedResizeRaf = requestAnimationFrame(() => {
      sharedResizeRaf = 0;
      renderSharedHighlights();
    });
  }).observe(container);
}

function renderSharedPanel() {
  if (sharedReplyEditing) return;
  const showRes = sshowResolved.checked;
  const shown = lastShared.filter((t) => showRes || !t.resolved);
  spanellist.replaceChildren();
  if (!shown.length) {
    const d = document.createElement('div');
    d.className = 'wlm-hint';
    d.textContent = lastShared.length
      ? 'No open shared comments. Toggle “Resolved” to see closed threads.'
      : 'No shared comments yet. Select text in the PDF, then click “Comment”.';
    spanellist.appendChild(d);
    return;
  }
  for (const t of shown) {
    const item = document.createElement('div');
    item.className = 'wlm-sitem' + (t.resolved ? ' resolved' : '');
    item.onmouseenter = () => setSharedHot(t.id, true);
    item.onmouseleave = () => setSharedHot(t.id, false);

    const top = document.createElement('div');
    top.className = 'wlm-sitem-top';
    const loc = document.createElement('span');
    loc.className = 'wlm-sitem-loc';
    const dotEl = document.createElement('span');
    dotEl.className = 'wlm-sdot';
    const hasSrc = Boolean(typeof t.file === 'string' && t.file && Number.isInteger(t.line) && t.line > 0);
    const labelText = (t.file ? t.file + (t.line ? ':' + t.line : '') : (t.page ? 'page ' + t.page : 'comment')) + ' · ' + formatShortDate(t.createdAt);
    loc.append(dotEl, document.createTextNode(labelText));
    loc.title = t.page ? 'Jump to page ' + t.page : 'Jump to comment';
    loc.onclick = () => {
      if (t.page) pdfViewer.currentPageNumber = t.page;
      if (hasSrc && sourceHost) {
        window.parent.postMessage({ type: 'wlm-open-source', file: t.file, line: t.line }, sourceHost);
      }
    };
    const acts = document.createElement('span');
    acts.className = 'wlm-acts';
    const resBtn = document.createElement('button');
    resBtn.type = 'button';
    resBtn.textContent = t.resolved ? '↺' : '✓';
    resBtn.title = t.resolved ? 'Reopen thread' : 'Resolve thread';
    resBtn.onclick = async () => {
      resBtn.disabled = true;
      try {
        const r = await fetch(sbase() + '/' + encodeURIComponent(t.id) + '/resolve', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ resolved: !t.resolved, author: currentSharedAuthor() }),
        });
        if (r.ok) {
          if (!t.resolved) shownResolvedShared.delete(t.id);
          await refreshSharedComments();
        } else flash('update failed');
      } catch { flash('update failed'); }
      finally { resBtn.disabled = false; }
    };
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'wlm-del';
    delBtn.textContent = '🗑';
    delBtn.title = 'Delete shared comment';
    delBtn.onclick = async () => {
      delBtn.disabled = true;
      try {
        const r = await fetch(sbase() + '/' + encodeURIComponent(t.id) + '/delete', { method: 'POST' });
        if (r.ok) {
          forgetSharedUiState(t.id);
          await refreshSharedComments();
        } else flash('delete failed');
      } catch { flash('delete failed'); }
      finally { delBtn.disabled = false; }
    };
    acts.append(resBtn, delBtn);
    top.append(loc, acts);
    item.appendChild(top);

    if (t.quote) {
      const q = document.createElement('div');
      q.className = 'wlm-squote';
      q.textContent = t.quote.length > 140 ? t.quote.slice(0, 140) + '…' : t.quote;
      item.appendChild(q);
    }

    const msgs = document.createElement('div');
    msgs.className = 'wlm-smsgs';
    for (const m of t.messages || []) {
      const mr = document.createElement('div');
      mr.className = 'wlm-smsg';
      const meta = document.createElement('div');
      meta.className = 'wlm-smsg-meta';
      const who = document.createElement('b');
      who.textContent = m.author;
      const when = document.createElement('span');
      when.textContent = formatShortDate(m.createdAt);
      meta.append(who, when);
      const body = document.createElement('div');
      body.className = 'wlm-smsg-text';
      body.textContent = m.text;
      mr.append(meta, body);
      msgs.appendChild(mr);
    }
    item.appendChild(msgs);

    const rrow = document.createElement('div');
    rrow.className = 'wlm-sreply-inline';
    const rin = document.createElement('input');
    rin.type = 'text';
    rin.placeholder = 'Reply…';
    const rbtn = document.createElement('button');
    rbtn.type = 'button';
    rbtn.textContent = 'Reply';
    const sendInline = async () => {
      const text = rin.value.trim();
      if (!text) { rin.focus(); return; }
      rbtn.disabled = true;
      try {
        const r = await fetch(sbase() + '/' + encodeURIComponent(t.id) + '/reply', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text, author: currentSharedAuthor() }),
        });
        if (r.ok) {
          rin.value = '';
          sharedReplyEditing = false;
          flash('reply posted');
          await refreshSharedComments();
        }
      } catch { flash('reply failed'); }
      finally { rbtn.disabled = false; }
    };
    rin.addEventListener('focus', () => { sharedReplyEditing = true; });
    rin.addEventListener('blur', () => { if (!rin.value.trim()) sharedReplyEditing = false; });
    rin.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); void sendInline(); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); rin.value = ''; sharedReplyEditing = false; rin.blur(); }
    });
    rbtn.onclick = () => { void sendInline(); };
    rrow.append(rin, rbtn);
    item.appendChild(rrow);

    spanellist.appendChild(item);
  }
}

async function refreshSharedComments() {
  let nextJson = '';
  let nextAuthor = sharedAuthor;
  try {
    const r = await fetch(sbase(), { cache: 'no-store' });
    if (!r.ok) return;
    const data = await r.json();
    if (!data || !Array.isArray(data.threads)) return;
    nextJson = JSON.stringify(data.threads);
    lastShared = data.threads;
    if (typeof data.author === 'string' && data.author.trim()) nextAuthor = data.author.trim();
  } catch { return; }
  const changed = nextJson !== lastSharedJson || nextAuthor !== sharedAuthor;
  sharedAuthor = nextAuthor;
  if (!changed) return;
  lastSharedJson = nextJson;
  const openCount = lastShared.filter((t) => !t.resolved).length;
  scount.textContent = String(openCount);
  stoggle.classList.toggle('has-shared', openCount > 0);
  postPdfState();
  renderSharedPanel();
  renderSharedHighlights();
}

// --- The editor beside this page (EMBED_JS): double-click -> its source line, and back. ---
document.addEventListener('dblclick', (e) => {
  if (!sourceHost || e.button !== 0 || pop.style.display === 'block' || spop.style.display === 'block') return;
  if (e.target && e.target.closest && e.target.closest('.wlm-spin, .wlm-scard')) return;
  const pageEl = e.target.closest ? e.target.closest('.page') : null;
  if (!pageEl || !pageEl.dataset.pageNumber || commentAt(e.clientX, e.clientY)) return;
  const page = Number(pageEl.dataset.pageNumber);
  const view = pdfViewer.getPageView(page - 1);
  if (!view || !view.viewport) return;
  const r = pageEl.getBoundingClientRect(), vp = view.viewport;
  const [x, y] = vp.convertToPdfPoint(e.clientX - r.left - pageEl.clientLeft, e.clientY - r.top - pageEl.clientTop);
  window.getSelection().removeAllRanges(); // the word the double-click took: nobody is commenting on it
  window.parent.postMessage({ type: 'wlm-source', page, x: x - vp.viewBox[0], y: vp.viewBox[3] - y }, sourceHost);
});
onGoto = (m) => {
  const view = Number.isInteger(m.page) ? pdfViewer.getPageView(m.page - 1) : null;
  if (!view || !view.viewport || !view.div || !Array.isArray(m.rects)) return;
  const vp = view.viewport, spots = [];
  for (const r of m.rects.slice(0, 100)) {
    if (!r || ![r.x, r.y, r.w, r.h].every(Number.isFinite)) continue;
    const [ax, ay] = vp.convertToViewportPoint(r.x + vp.viewBox[0], vp.viewBox[3] - r.y);
    const [bx, by] = vp.convertToViewportPoint(r.x + r.w + vp.viewBox[0], vp.viewBox[3] - r.y - r.h);
    spots.push([Math.min(ax, bx), Math.min(ay, by), Math.abs(bx - ax), Math.abs(by - ay)]);
  }
  if (!spots.length) return;
  const top = Math.min(...spots.map((s) => s[1]));
  container.scrollTop += view.div.getBoundingClientRect().top + view.div.clientTop + top
    - container.getBoundingClientRect().top - container.clientHeight / 3;
  for (const old of document.querySelectorAll('.wlm-goto')) old.remove();
  // Once the page is drawn: pdf.js empties a page it starts to render.
  setTimeout(() => {
    for (const [x, y, w, h] of spots) {
      const d = document.createElement('div');
      d.className = 'wlm-goto';
      d.style.cssText = 'left:' + x + 'px;top:' + y + 'px;width:' + w + 'px;height:' + h + 'px';
      d.addEventListener('animationend', () => d.remove());
      view.div.appendChild(d);
    }
  }, 150);
};
const SURFACE = null;
${SEND_COMMENTS_JS}setInterval(() => { if (!document.hidden) void refreshComments(); }, 3000);
setInterval(() => { if (!document.hidden) void refreshSharedComments(); }, 8000);
refreshComments();
void refreshSharedComments();
</script>
</body></html>`;
}

/**
 * Why a `?path=` cannot name a document the viewer shows, or undefined when it can. Only the shape
 * is judged here; whether the file exists inside the project (symlinks included) is
 * `readDocument`'s job.
 */
function docPathProblem(p: string | null): string | undefined {
  if (p === null || p === '') {
    return 'Expected a "path" query parameter naming a markdown document of the project.';
  }
  if (p.length > MAX_DOC_PATH_CHARS) {
    return `Document path too long: ${p.length} characters (at most ${MAX_DOC_PATH_CHARS}).`;
  }
  // A drive-qualified (`C:notes.md`, relative to that drive's cwd) or absolute path never names a
  // file of the project; refuse it in these words rather than leave it to the sandboxed read.
  if (/^[A-Za-z]:/.test(p) || path.posix.isAbsolute(p) || path.win32.isAbsolute(p)) {
    return `Not a project-relative path: ${quoteId(p)}.`;
  }
  if (!isViewableDocument(p)) {
    return `Not a markdown document (.md or .markdown): ${quoteId(p)}.`;
  }
  return undefined;
}

/** The host names a DNS-rebinding page can never make the browser send as `Host`. */
const LOOPBACK_HOST_NAMES: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Whether a lowercased `Host` names this server: a loopback name, or exactly one of `exact`. */
function hostAdmitted(host: string, exact: ReadonlySet<string>): boolean {
  return exact.has(host) || isLoopbackHost(host);
}

/** The version a document page polls: a digest of the text, so any change is seen. */
function docVersion(text: string): string {
  return createHash('sha1').update(text).digest('hex');
}

/** A minimal error page for the document route (a browser opened it, so JSON would be unkind). */
function docErrorHtml(message: string): string {
  return `<!doctype html><meta charset="utf-8"><title>web-latex-mcp</title>
<body style="font:14px system-ui,sans-serif;max-width:40em;margin:3em auto">
<h1>web-latex-mcp — document viewer</h1>
<p>${escapeHtml(message)}</p></body>`;
}

/**
 * The document page: a project's markdown document rendered server-side (`/doc/render`), polled
 * for changes (`/doc/version`), with the PDF page's comment UX. Self-contained — its CSP allows
 * only the one inline script carrying `nonce`, inline styles and same-origin fetches.
 */
function documentHtml(id: string, docPath: string, nonce: string): string {
  const safeId = escapeHtml(id);
  const safePath = escapeHtml(docPath);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safePath} — ${safeId} — web-latex-mcp</title>
<style>
  :root { color-scheme: light dark; }
  html, body { margin: 0; height: 100%; background: #3b3e41; }
${BAR_CSS}
${EMBED_CSS}
  #docpath { color: #c9d1d9; font: 12px ui-monospace, SFMono-Regular, monospace; min-width: 0;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  #content { position: absolute; inset: 34px 0 0 0; overflow: auto; }
  #paper { box-sizing: border-box; max-width: 820px; margin: 24px auto 48px; padding: 40px 56px;
    background: #fdfdfb; color: #1f2328; border-radius: 4px; box-shadow: 0 2px 12px rgba(0,0,0,.35);
    font: 16px/1.65 -apple-system, system-ui, "Segoe UI", sans-serif; overflow-wrap: break-word;
    color-scheme: light; }
  #paper > :first-child { margin-top: 0; }
  #paper h1, #paper h2, #paper h3, #paper h4, #paper h5, #paper h6 { line-height: 1.25;
    margin: 1.6em 0 .6em; font-weight: 600; }
  #paper h1 { font-size: 2em; border-bottom: 1px solid #d8dee4; padding-bottom: .3em; }
  #paper h2 { font-size: 1.5em; border-bottom: 1px solid #d8dee4; padding-bottom: .3em; }
  #paper h3 { font-size: 1.25em; }
  #paper p, #paper ul, #paper ol, #paper blockquote, #paper pre, #paper table { margin: 0 0 1em; }
  #paper ul, #paper ol { padding-left: 2em; }
  #paper li + li { margin-top: .25em; }
  #paper a { color: #0969da; }
  #paper code { font: .875em ui-monospace, SFMono-Regular, Menlo, monospace; color: inherit;
    background: #eff1f3; border-radius: 4px; padding: .15em .35em; }
  #paper pre { background: #f6f8fa; border: 1px solid #e1e4e8; border-radius: 6px; padding: 12px 16px;
    overflow: auto; line-height: 1.45; }
  #paper pre code { background: none; padding: 0; font-size: .85em; }
  #paper blockquote { border-left: 4px solid #d0d7de; color: #57606a; padding: 0 1em; margin-left: 0; }
  #paper table { border-collapse: collapse; display: block; overflow: auto; }
  #paper th, #paper td { border: 1px solid #d0d7de; padding: 6px 13px; }
  #paper th { background: #f6f8fa; font-weight: 600; }
  #paper hr { border: 0; border-top: 1px solid #d8dee4; margin: 1.5em 0; }
  #paper .md-img { color: #57606a; font-style: italic; }
  #paper .wlm-err { color: #a40e26; }
${COMMENT_CSS}
  ::highlight(wlm) { background-color: rgba(255, 213, 0, 0.45); }
  ::highlight(wlm-hot) { background-color: rgba(255, 145, 0, 0.6); }
  .wlm-block-outline { outline: 2px solid rgba(255, 190, 0, .85); outline-offset: 2px; border-radius: 2px; }
  .wlm-block-outline.hot { outline-color: rgba(255, 120, 0, 1); }
  .wlm-num { color: #994900; font-weight: 600; }
</style></head>
<body>
<div id="bar"><span id="dot"></span><b>${safeId}</b><span id="docpath">${safePath}</span><span id="msg">live — reloads on change</span>
  <span id="tools">
    <button id="ctoggle" title="Annotations — private notes for your assistant">✦ <span id="ccount">0</span></button>
    ${TOOLBAR_SEND}
  </span>
</div>
<div id="content"><article id="paper"><p>Loading…</p></article></div>
<button class="wlm-fab" id="fab">✦ Annotate</button>
<div class="wlm-pop" id="pop">
  <div class="q" id="popq"></div>
  <textarea id="popnote" placeholder="Private note for your assistant… (⇧⏎ to save, Esc to cancel)"></textarea>
  <div class="row"><button id="popdel" class="wlm-del" title="Delete the annotation (↶ Undo in the panel brings it back)">Delete</button><button id="popcancel">Cancel</button><button id="popsave">Save</button>${POP_SEND}</div>
</div>
<div class="wlm-panel" id="panel">
  <div class="wlm-phead"><span>Annotations</span><span class="wlm-phbtns"><button id="undodel" title="Restore the last deleted annotation">↶ Undo</button><button id="askclaude" title="Copy a prompt for your assistant">📋 Copy prompt</button></span></div>
  <div id="panellist"></div>
</div>
<script nonce="${nonce}">
${EMBED_JS}
(() => {
'use strict';
const ID = ${jsonForScript(id)};
const DOC = ${jsonForScript(docPath)};
const Q = '?path=' + encodeURIComponent(DOC);
const DBASE = '/p/' + encodeURIComponent(ID) + '/doc';
const cbase = () => '/p/' + encodeURIComponent(ID) + '/comments';
const LIVE = 'live — reloads on change';
const container = document.getElementById('content');
const paper = document.getElementById('paper');
const dot = document.getElementById('dot');
const msg = document.getElementById('msg');

function setDot(c) { dot.style.background = c; }
function flash(t) { msg.textContent = t; setTimeout(() => { msg.textContent = LIVE; }, 1500); }
function showError(text) {
  paper.textContent = '';
  const p = document.createElement('p');
  p.className = 'wlm-err';
  p.textContent = text;
  paper.appendChild(p);
}
async function errorOf(r) {
  try { const e = (await r.json()).error; if (typeof e === 'string') return e; } catch {}
  return 'This document cannot be shown (HTTP ' + r.status + ').';
}

// --- Live document: render once, then re-render whenever the text's digest changes. ---
let cur = null;
async function render() {
  const r = await fetch(DBASE + '/render' + Q, { cache: 'no-store' });
  if (!r.ok) { showError(await errorOf(r)); cur = null; return false; }
  const data = await r.json();
  const top = container.scrollTop;
  // markdown-it output with raw HTML disabled; the page's CSP refuses scripts and images anyway.
  paper.innerHTML = data.html;
  container.scrollTop = top;
  cur = data.version;
  renderHighlights();
  return true;
}
async function tick() {
  if (!document.hidden) {
    try {
      const r = await fetch(DBASE + '/version' + Q, { cache: 'no-store' });
      if (r.ok) {
        const v = await r.text();
        if (v !== cur) {
          const first = cur === null;
          if ((await render()) && !first) flash('updated');
        }
        setDot('#3fb950');
      } else {
        showError(await errorOf(r));
        cur = null;
        setDot('#d29922');
      }
    } catch { setDot('#f85149'); }
  }
  setTimeout(tick, 1500);
}
tick();

// --- Comments: select text -> attach a note -> POST it; the server resolves the source line. ---
const fab = document.getElementById('fab');
const pop = document.getElementById('pop');
const popq = document.getElementById('popq');
const popnote = document.getElementById('popnote');
const ctoggle = document.getElementById('ctoggle');
const ccount = document.getElementById('ccount');
const panel = document.getElementById('panel');
const panellist = document.getElementById('panellist');
const MAX_QUOTE = 2000;
let pending = null;

// A block's 1-based inclusive source line range, from its data-src attribute.
function blockRange(el) {
  const m = /^(\\d+)-(\\d+)$/.exec(el.getAttribute('data-src') || '');
  return m ? [Number(m[1]), Number(m[2])] : null;
}

function selectionAnchor() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!paper.contains(range.commonAncestorContainer)) return null;
  let quote = sel.toString().trim();
  if (!quote) return null;
  if (quote.length > MAX_QUOTE) quote = quote.slice(0, MAX_QUOTE);
  let node = range.startContainer;
  if (node.nodeType === 3) node = node.parentElement;
  const block = node && node.closest ? node.closest('[data-src]') : null;
  if (!block || !paper.contains(block)) return null;
  const br = blockRange(block);
  if (!br) return null;
  const rects = range.getClientRects();
  const r = rects.length ? rects[0] : range.getBoundingClientRect();
  return { quote, blockStart: br[0], blockEnd: br[1], cx: r.left, cy: r.top };
}

document.addEventListener('selectionchange', () => {
  if (pop.style.display === 'block') return;
  const a = selectionAnchor();
  if (a) {
    fab._anchor = a;
    fab.style.left = Math.min(window.innerWidth - 110, a.cx) + 'px';
    fab.style.top = Math.max(40, a.cy - 34) + 'px';
    fab.style.display = 'block';
  } else {
    fab.style.display = 'none';
  }
});

fab.addEventListener('mousedown', (e) => e.preventDefault()); // don't drop the selection
fab.addEventListener('click', () => {
  const a = fab._anchor;
  if (!a) return;
  pending = a;
  popEdit = null;
  pop.classList.remove('editing');
  popq.textContent = a.quote.length > 180 ? a.quote.slice(0, 180) + '…' : a.quote;
  fab.style.display = 'none';
  pop.style.left = Math.min(window.innerWidth - 280, a.cx) + 'px';
  pop.style.top = Math.min(window.innerHeight - 170, a.cy + 8) + 'px';
  pop.style.display = 'block';
  popnote.value = '';
  popnote.focus();
});

/** The comment the popup edits, when it was opened on one (else it writes a new one). */
let popEdit = null;
/** Open the note popup on comment c, near (x, y): the same box that wrote it, to edit or delete it. */
function openEditPop(c, x, y) {
  pending = null;
  popEdit = c;
  const quote = c.quote || '';
  popq.textContent = quote.length > 180 ? quote.slice(0, 180) + '…' : quote;
  popq.style.display = quote ? '' : 'none';
  fab.style.display = 'none';
  pop.classList.add('editing');
  pop.style.left = Math.max(8, Math.min(window.innerWidth - 280, x)) + 'px';
  pop.style.top = Math.max(40, Math.min(window.innerHeight - 170, y + 8)) + 'px';
  pop.style.display = 'block';
  popnote.value = c.note;
  popnote.focus();
  popnote.setSelectionRange(popnote.value.length, popnote.value.length);
}
function closePop() {
  pop.style.display = 'none';
  pop.classList.remove('editing');
  popq.style.display = '';
  pending = null;
  popEdit = null;
}
document.getElementById('popcancel').onclick = closePop;
// A press outside the popup (back on the page, the panel, the toolbar) saves what it holds and
// closes it. An empty note just closes: no new comment, and an edited one is left as it was.
document.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || pop.style.display !== 'block') return;
  if (e.target && e.target.closest && e.target.closest('#pop, #send-comments')) return;
  if (popnote.value.trim()) document.getElementById('popsave').click();
  else closePop();
}, true);
document.getElementById('popdel').onclick = async () => {
  const c = popEdit;
  if (!c) return;
  closePop();
  try {
    await fetch(cbase() + '/' + encodeURIComponent(c.id) + '/delete', { method: 'POST' });
    flash('annotation deleted — ↶ Undo brings it back');
  } catch { flash('delete failed'); }
  refreshComments();
};
popnote.addEventListener('keydown', (e) => commentShortcut(e,
  () => document.getElementById('popsave').click(),
  () => document.getElementById('popsend').click(),
  () => document.getElementById('popcancel').click(),
));
/** Save what the popup holds: the comment as stored, or null when there is none. */
async function savePop() {
  let saved = null;
  if (popEdit) {
    const c = popEdit;
    const text = popnote.value.trim();
    if (!text) { popnote.focus(); return null; }
    closePop();
    try {
      const r = await fetch(cbase() + '/' + encodeURIComponent(c.id) + '/update', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ note: text }),
      });
      if (r.ok) saved = await r.json();
      flash(r.ok ? 'annotation updated' : 'update failed');
    } catch { flash('update failed'); }
    refreshComments();
    return saved;
  }
  if (!pending) return null;
  const note = popnote.value.trim();
  if (!note) { popnote.focus(); return null; }
  pop.style.display = 'none';
  try {
    const r = await fetch(DBASE + '/comments' + Q, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ quote: pending.quote, blockStart: pending.blockStart, blockEnd: pending.blockEnd, note }),
    });
    if (r.ok) saved = await r.json();
    flash(r.ok ? 'annotation added' : 'annotation failed');
    refreshComments();
  } catch { flash('annotation failed'); }
  pending = null;
  return saved;
}
document.getElementById('popsave').onclick = () => { void savePop(); };

let editingId = null; // pause auto-refresh while a note is being edited, so it isn't wiped

function setPanel(open) {
  panel.classList.toggle('open', open);
  ctoggle.classList.toggle('on', open);
}
ctoggle.addEventListener('click', () => setPanel(!panel.classList.contains('open')));

// As on the PDF page: a primary click on the document dismisses the panel, the chrome the user
// works with while it is open never does.
const PANEL_KEEP = '#bar, #panel, #fab, #pop';
document.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  if (!panel.classList.contains('open')) return;
  if (editingId) return;
  const el = e.target;
  if (el && el.closest && el.closest(PANEL_KEEP)) return;
  if (commentAt(e.clientX, e.clientY)) return;
  setPanel(false);
});
/** The comment whose marked text is under the point, if any. */
function commentAt(x, y) {
  for (const [cid, m] of marks) {
    if (!m.range) continue;
    for (const r of m.range.getClientRects()) {
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return cid;
    }
  }
  return null;
}

/** Open comment cid in the note popup, near (x, y). */
function editComment(cid, x, y) {
  const c = lastComments.find((v) => v.id === cid);
  if (c) openEditPop(c, x, y);
}
// A plain click (nothing selected) on a comment's highlight edits that comment. The highlights
// themselves take no pointer events, so selecting text under them works as before. Judged on
// pointerdown + pointerup at one spot, not on 'click': once text has been selected, pdf.js moves
// its text layer's end marker under the pointer on press, and the browser then sends no click.
let pressAt = null;
document.addEventListener('pointerdown', (e) => {
  pressAt = e.button === 0 && !(e.target.closest && e.target.closest(PANEL_KEEP)) ? [e.clientX, e.clientY] : null;
}, true);
document.addEventListener('pointerup', (e) => {
  const at = pressAt;
  pressAt = null;
  if (!at || e.button !== 0 || Math.hypot(e.clientX - at[0], e.clientY - at[1]) > 4) return;
  if (pop.style.display === 'block') return;
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed) return;
  const cid = commentAt(e.clientX, e.clientY);
  if (cid) editComment(cid, e.clientX, e.clientY);
});

window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || e.defaultPrevented || editingId) return;
  if (pop.style.display === 'block') { document.getElementById('popcancel').click(); return; }
  if (panel.classList.contains('open')) setPanel(false);
});

document.getElementById('undodel').addEventListener('click', async () => {
  try {
    const { restored } = await (await fetch(DBASE + '/comments/undo' + Q, { method: 'POST' })).json();
    if (restored) refreshComments();
  } catch {}
});

async function copyText(t) {
  try {
    await navigator.clipboard.writeText(t);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = t; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      const ok = document.execCommand('copy'); ta.remove();
      return ok;
    } catch { return false; }
  }
}
const askBtn = document.getElementById('askclaude');
askBtn.addEventListener('click', async () => {
  if (agentHost) { sendAllComments(); return; }
  const label = askBtn.textContent;
  const n = Number(ccount.textContent) || 0;
  if (!n) { askBtn.textContent = 'No open annotations'; setTimeout(() => { askBtn.textContent = label; }, 1400); return; }
  const prompt = 'Please address my ' + n + ' annotation' + (n === 1 ? '' : 's') +
    ' on ' + JSON.stringify(DOC) + ' in project ' + JSON.stringify(ID) +
    ': call list_comments with document ' + JSON.stringify(DOC) +
    ', make each change at its file:line (use the quoted text to pin the exact spot), then ' +
    'call resolve_comments with the ids you handled.';
  const ok = await copyText(prompt);
  askBtn.textContent = ok ? '✓ Copied' : 'Copy failed';
  setTimeout(() => { askBtn.textContent = label; }, 1800);
});

// --- Highlights: the quote inside the block holding the comment's line (CSS Custom Highlight
// API where the browser has it, else an outline on the block). ---
const HL = typeof CSS !== 'undefined' && !!CSS.highlights && typeof Highlight === 'function';
let lastComments = [];
const marks = new Map(); // comment id -> { block, range }

// The block's text with whitespace runs collapsed, and where each kept character came from.
function textIndex(el) {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let text = '';
  const map = [];
  let space = true;
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const s = n.nodeValue || '';
    for (let i = 0; i < s.length; i++) {
      const isSpace = /\\s/.test(s[i]);
      if (isSpace && space) continue;
      text += isSpace ? ' ' : s[i];
      space = isSpace;
      map.push([n, i]);
    }
  }
  return { text, map };
}
function quoteRange(el, quote) {
  const q = String(quote || '').replace(/\\s+/g, ' ').trim();
  if (!q) return null;
  const { text, map } = textIndex(el);
  const at = text.indexOf(q);
  if (at < 0) return null;
  const a = map[at], b = map[at + q.length - 1];
  const r = document.createRange();
  r.setStart(a[0], a[1]);
  r.setEnd(b[0], b[1] + 1);
  return r;
}
// Blocks whose range holds the line, innermost (narrowest range) first.
function blocksForLine(line) {
  const out = [];
  for (const el of paper.querySelectorAll('[data-src]')) {
    const br = blockRange(el);
    if (br && br[0] <= line && line <= br[1]) out.push({ el, span: br[1] - br[0] });
  }
  out.sort((x, y) => x.span - y.span);
  return out.map((o) => o.el);
}
function locate(c) {
  if (typeof c.line !== 'number') return null;
  const blocks = blocksForLine(c.line);
  if (!blocks.length) return null;
  if (c.quote) {
    for (const el of blocks) {
      const range = quoteRange(el, c.quote);
      if (range) return { block: el, range };
    }
  }
  return { block: blocks[0], range: null };
}
function renderHighlights() {
  // Best-effort: never let a highlighting error break the panel.
  try {
    for (const el of paper.querySelectorAll('.wlm-block-outline')) el.classList.remove('wlm-block-outline', 'hot');
    marks.clear();
    const ranges = [];
    for (const c of lastComments) {
      const m = locate(c);
      if (!m) continue;
      marks.set(c.id, m);
      if (m.range && HL) ranges.push(m.range);
      else m.block.classList.add('wlm-block-outline');
    }
    if (HL) {
      CSS.highlights.set('wlm', new Highlight(...ranges));
      CSS.highlights.delete('wlm-hot');
    }
  } catch {
    /* highlights are cosmetic; ignore */
  }
}
function setHot(cid, on) {
  const m = marks.get(cid);
  if (!m) return;
  try {
    if (m.range && HL) {
      if (on) CSS.highlights.set('wlm-hot', new Highlight(m.range));
      else CSS.highlights.delete('wlm-hot');
    } else {
      m.block.classList.toggle('hot', on);
    }
  } catch {}
}
function jump(c) {
  const m = marks.get(c.id) || locate(c);
  if (m) m.block.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

async function refreshComments() {
  if (editingId) return;
  let list = [];
  try {
    list = await (await fetch(DBASE + '/comments' + Q, { cache: 'no-store' })).json();
  } catch { return; }
  if (!Array.isArray(list)) return;
  ccount.textContent = String(list.length);
  lastComments = list;
  updateToolbarSend();
  panellist.replaceChildren();
  if (!list.length) {
    const d = document.createElement('div');
    d.className = 'wlm-hint';
    d.textContent = 'No open annotations. Select text in the document, then click “Annotate”.';
    panellist.appendChild(d);
  } else {
    for (const c of list) panellist.appendChild(renderComment(c));
  }
  renderHighlights();
}

function renderComment(c) {
  const item = document.createElement('div');
  item.className = 'wlm-item';
  item.dataset.cid = c.id;
  item.onmouseenter = () => setHot(c.id, true);
  item.onmouseleave = () => setHot(c.id, false);

  const top = document.createElement('div');
  top.className = 'wlm-itop';
  const loc = document.createElement('span');
  loc.className = 'loc';
  const num = document.createElement('span');
  num.className = 'wlm-num';
  num.textContent = '#' + c.number;
  loc.append(num, document.createTextNode(' ' + c.file + ':' + c.line));
  loc.title = 'Jump to line ' + c.line;
  loc.onclick = () => jump(c);
  const acts = document.createElement('span');
  acts.className = 'wlm-acts';
  const editBtn = document.createElement('button');
  editBtn.textContent = '✎'; editBtn.title = 'Edit annotation';
  const delBtn = document.createElement('button');
  delBtn.className = 'wlm-del'; delBtn.textContent = '🗑'; delBtn.title = 'Delete annotation';
  acts.append(commentSendButton(c), editBtn, delBtn);
  top.append(loc, acts);

  const note = document.createElement('div');
  note.className = 'note';
  note.textContent = c.note;
  note.title = 'Click to edit (line ' + c.line + ')';
  note.onclick = (e) => { jump(c); openEditPop(c, e.clientX - 280, e.clientY); };

  item.append(top, note);

  editBtn.onclick = () => startEdit(item, c);
  delBtn.onclick = async () => {
    delBtn.disabled = true;
    try { await fetch(cbase() + '/' + encodeURIComponent(c.id) + '/delete', { method: 'POST' }); } catch {}
    refreshComments();
  };
  return item;
}

function startEdit(item, c) {
  editingId = c.id;
  item.querySelector('.wlm-acts').style.display = 'none';
  const note = item.querySelector('.note');
  const box = document.createElement('div');
  box.className = 'wlm-edit';
  const ta = document.createElement('textarea');
  ta.value = c.note;
  const row = document.createElement('div');
  row.className = 'row';
  const cancel = document.createElement('button');
  cancel.textContent = 'Cancel';
  const save = document.createElement('button');
  save.textContent = 'Save';
  const del = document.createElement('button');
  del.className = 'wlm-del';
  del.textContent = 'Delete';
  del.title = 'Delete the annotation (↶ Undo in the panel brings it back)';
  row.append(del, cancel, save);
  box.append(ta, row);
  note.replaceWith(box);
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
  const done = () => { editingId = null; refreshComments(); };
  ta.addEventListener('keydown', (e) => commentShortcut(e, () => save.click(), () => saveEdit(true), done));
  cancel.onclick = done;
  del.onclick = async () => {
    del.disabled = true;
    try { await fetch(cbase() + '/' + encodeURIComponent(c.id) + '/delete', { method: 'POST' }); } catch {}
    done();
  };
  save.onclick = () => saveEdit(false);
  async function saveEdit(send) {
    if (save.disabled || (send && sending)) return;
    const text = ta.value.trim();
    if (!text) { ta.focus(); return; }
    save.disabled = true;
    try {
      const r = await fetch(cbase() + '/' + encodeURIComponent(c.id) + '/update', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ note: text }),
      });
      if (!r.ok) throw new Error('update failed');
    } catch {
      flash('update failed');
      save.disabled = false;
      ta.focus();
      return;
    }
    done();
    if (send) sendAllComments({ id: c.id, note: text });
  }
}
const SURFACE = DOC;
${SEND_COMMENTS_JS}setInterval(() => { if (!document.hidden) void refreshComments(); }, 3000);
refreshComments();
})();
</script>
</body></html>`;
}

export class ViewerService {
  private server?: http.Server;
  private baseUrl?: string;
  /**
   * The exact `Host` values (lowercased) answered beside the loopback names, which `hostAdmitted`
   * accepts on any port; unset while not listening — refuse all.
   */
  private allowedHosts?: ReadonlySet<string>;

  constructor(private readonly deps: ViewerDeps) {}

  isRunning(): boolean {
    return this.baseUrl !== undefined;
  }

  /** The root this viewer shows for a project, or null when it cannot be told. Never throws. */
  async rootFor(id: string): Promise<ResolvedRoot | null> {
    try {
      return (await this.deps.resolveRoot?.(id)) ?? null;
    } catch {
      return null;
    }
  }

  /** {@link ViewerDeps.locatePdf}, held to its never-throw contract. */
  private async locate(id: string): Promise<ViewerLocation> {
    try {
      return await this.deps.locatePdf(id);
    } catch {
      return { pdf: null, root: null };
    }
  }

  /** `http://127.0.0.1:<port>/p/<id>` for a project, or undefined if the server isn't running. */
  urlFor(id: string): string | undefined {
    return this.baseUrl ? `${this.baseUrl}/p/${encodeURIComponent(id)}` : undefined;
  }

  /** The document page for a project's markdown file, or undefined if the server isn't running. */
  urlForDocument(id: string, relPath: string): string | undefined {
    return this.baseUrl
      ? `${this.baseUrl}/p/${encodeURIComponent(id)}/doc?path=${encodeURIComponent(relPath)}`
      : undefined;
  }

  /**
   * The document the `viewer` tool is asked to open, normalised, after the checks its page's route
   * makes — the path's shape here, the sandboxed read in `readDocument` — so a bad path is refused
   * in the tool's result rather than on a page the user opens later. Throws a message safe to show.
   */
  async checkDocument(id: string, relPath: string): Promise<string> {
    const doc = normalizeDocPath(relPath);
    const problem = docPathProblem(doc);
    if (problem !== undefined) throw new Error(problem);
    if (!this.deps.readDocument) throw new Error(DOC_UNAVAILABLE);
    await this.deps.readDocument(id, doc);
    return doc;
  }

  /**
   * Start listening (idempotent — a second call returns the existing URL). Binds to loopback.
   * Resolves to the base URL, or undefined if the port could not be bound (viewer stays off, the
   * MCP server is unaffected).
   */
  async start(port = 0, host = '127.0.0.1'): Promise<string | undefined> {
    if (this.baseUrl) return this.baseUrl;
    const server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
    return new Promise((resolve) => {
      const onError = (err: NodeJS.ErrnoException): void => {
        server.removeListener('error', onError);
        console.error(`[web-latex-mcp] viewer could not start: ${err.message}`);
        resolve(undefined);
      };
      server.once('error', onError);
      server.listen(port, host, () => {
        server.removeListener('error', onError);
        const addr = server.address() as AddressInfo;
        const bound = host.toLowerCase();
        const name = bound.includes(':') ? `[${bound}]` : bound;
        // A loopback name is admitted on any port (see `admits`); another bound host only exactly.
        this.allowedHosts = new Set(LOOPBACK_HOST_NAMES.has(name) ? [] : [`${name}:${addr.port}`]);
        this.server = server;
        this.baseUrl = `http://${host}:${addr.port}`;
        resolve(this.baseUrl);
      });
    });
  }

  async close(): Promise<void> {
    const server = this.server;
    if (server) {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      // `close()` only stops new connections and reaps *idle* sockets. A client that stopped
      // reading mid-response (a closed browser tab part-way through an 800KB pdf.js asset) leaves
      // an active one, and closing would then hang indefinitely. Drop them all.
      server.closeAllConnections();
      await closed;
    }
    this.server = undefined;
    this.baseUrl = undefined;
    this.allowedHosts = undefined;
  }

  /**
   * Whether a request may be answered. Loopback binding is not enough: any web page open in the
   * user's browser can reach this port — by DNS rebinding (a hostname it controls re-resolved to
   * 127.0.0.1, which the browser then sends as `Host`) or by a cross-site POST — and the document
   * routes make project files readable through it. So the `Host` must name this server, and a
   * POST that carries an `Origin` (every browser POST does) must be `http://` plus a `Host` this
   * accepts; `Origin: null` is refused. A POST without one is a non-browser client.
   *
   * A loopback name (`localhost`, `127.0.0.1`, `[::1]`) is accepted on ANY port, or with none:
   * rebinding makes the browser send the attacker's own hostname, never a loopback name, so the
   * name alone defeats it — and the port is no boundary between local processes, while a forwarded
   * port (VS Code Remote-SSH, Dev Containers) reaches this server under a different local one.
   * Another host `start()` was given is accepted only as exactly `<host>:<bound port>`. The name
   * is parsed strictly (`hostAdmitted`): no trailing dot, no userinfo, a port of digits in 1–65535.
   */
  private admits(req: http.IncomingMessage): boolean {
    const hosts = this.allowedHosts;
    const host = req.headers.host?.toLowerCase();
    if (!hosts || !host || !hostAdmitted(host, hosts)) return false;
    const origin = req.headers.origin;
    // A POST's Origin must be this very page's: the same host:port the browser put in `Host`. Any
    // loopback name would admit a page served from ANOTHER local port (a dev server, a notebook)
    // posting here; a forwarded port still works, since the browser writes it into both headers.
    if (
      req.method === 'POST' &&
      origin !== undefined &&
      origin.toLowerCase() !== `http://${host}`
    ) {
      return false;
    }
    return true;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      if (!this.admits(req)) {
        res.writeHead(403, { 'Content-Type': 'text/plain' }).end('Forbidden.\n');
        return;
      }
      const method = req.method ?? 'GET';
      if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') {
        res.writeHead(405, { Allow: 'GET, HEAD, POST' }).end();
        return;
      }
      let url: URL;
      try {
        url = new URL(req.url ?? '/', 'http://localhost');
      } catch {
        res.writeHead(400, { 'Content-Type': 'text/plain' }).end('Bad request.\n');
        return;
      }
      const parts = url.pathname.split('/').filter(Boolean);

      // /                    -> index of known projects
      if (parts.length === 0) {
        this.sendHtml(res, this.indexHtml());
        return;
      }
      // /pdfjs/**            -> static pdf.js assets from the bundled package
      if (parts[0] === 'pdfjs' && parts.length > 1) {
        await this.sendStatic(res, parts.slice(1));
        return;
      }
      // /p/<id>[/pdf|/version|/comments[/resolve]]
      if (parts[0] === 'p' && parts[1] !== undefined) {
        const id = safeDecode(parts[1]);
        if (id === null) {
          res.writeHead(400, { 'Content-Type': 'text/plain' }).end('Bad request.\n');
          return;
        }
        if (!this.deps.knownIds().includes(id)) {
          res.writeHead(404, { 'Content-Type': 'text/plain' }).end(NOT_FOUND);
          return;
        }
        if (parts.length === 2) {
          this.sendHtml(res, viewerHtml(id));
          return;
        }
        if (parts.length === 3 && parts[2] === 'pdf') {
          await this.sendPdf(res, id);
          return;
        }
        if (parts.length === 3 && parts[2] === 'version') {
          await this.sendVersion(res, id);
          return;
        }
        // /p/<id>/doc[/render|/version|/comments[/undo]]?path=<document>
        if (parts[2] === 'doc') {
          await this.handleDoc(req, res, id, parts.slice(3).join('/'), url);
          return;
        }
        // /p/<id>/synctex/edit?page=&x=&y= and /synctex/view?file=&line=
        if (parts.length === 4 && parts[2] === 'synctex' && method !== 'POST') {
          await this.sendSyncTex(res, id, parts[3] as string, url.searchParams);
          return;
        }
        // The PDF page's routes address the PDF surface only (`null`): document comments live on
        // their own page.
        if (parts.length === 3 && parts[2] === 'comments') {
          if (method === 'POST') await this.addComment(req, res, id);
          else this.sendJson(res, 200, this.deps.listComments(id, null));
          return;
        }
        if (
          parts.length === 4 &&
          parts[2] === 'comments' &&
          parts[3] === 'resolve' &&
          method === 'POST'
        ) {
          await this.resolveComments(req, res, id);
          return;
        }
        if (
          parts.length === 4 &&
          parts[2] === 'comments' &&
          parts[3] === 'undo' &&
          method === 'POST'
        ) {
          this.sendJson(res, 200, { restored: this.deps.undoDelete(id, null) });
          return;
        }
        // /p/<id>/comments/<cid>/update|delete  (cid is never "resolve"/"undo", so no collision)
        if (parts.length === 5 && parts[2] === 'comments' && method === 'POST') {
          const cid = safeDecode(parts[3]!);
          if (cid === null) {
            this.sendJson(res, 400, { error: 'Invalid comment id.' });
            return;
          }
          if (parts[4] === 'update') {
            await this.updateComment(req, res, id, cid);
            return;
          }
          if (parts[4] === 'delete') {
            const ok = this.deps.deleteComment(id, cid);
            this.sendJson(res, ok ? 200 : 404, { deleted: ok });
            return;
          }
        }
        // /p/<id>/shared-comments[/<tid>/(reply|resolve|delete)] — Git-backed co-author threads.
        if (parts[2] === 'shared-comments') {
          await this.handleSharedComments(req, res, id, parts.slice(3), url);
          return;
        }
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end(NOT_FOUND);
    } catch (err) {
      res
        .writeHead(500, { 'Content-Type': 'text/plain' })
        .end(`viewer error: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }

  private sendJson(res: http.ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  }

  /**
   * The two directions of SyncTeX. 404 when the build cannot say; what is wrong with the question is
   * a 400. It gives a line number or a place on a page, never a file's content.
   */
  private async sendSyncTex(
    res: http.ServerResponse,
    id: string,
    way: string,
    q: URLSearchParams,
  ): Promise<void> {
    const num = (k: string): number => {
      const v = q.get(k);
      return v === null || v.trim() === '' ? NaN : Number(v);
    };
    const none = { error: 'The compiled PDF does not say. Compile, then try again.' };
    if (way === 'edit') {
      const [page, x, y] = [num('page'), num('x'), num('y')];
      if (!Number.isInteger(page) || page < 1 || !Number.isFinite(x) || !Number.isFinite(y)) {
        this.sendJson(res, 400, { error: 'Expected page, x and y.' });
        return;
      }
      const at = (await this.deps.sourceAt?.(id, page, x, y)) ?? null;
      this.sendJson(res, at ? 200 : 404, at ?? none);
      return;
    }
    if (way === 'view') {
      const file = q.get('file');
      const line = num('line');
      if (!file || !Number.isInteger(line) || line < 1) {
        this.sendJson(res, 400, { error: 'Expected file and line.' });
        return;
      }
      const at = (await this.deps.pageOf?.(id, file, line)) ?? null;
      this.sendJson(res, at ? 200 : 404, at ?? none);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end(NOT_FOUND);
  }

  /** POST /p/<id>/comments — body {page,x,y,quote?,note}; synctex-resolves and stores it. */
  private async addComment(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    id: string,
  ): Promise<void> {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object') {
      this.sendJson(res, 400, { error: 'Invalid JSON body.' });
      return;
    }
    const b = body as Record<string, unknown>;
    if (
      typeof b.page !== 'number' ||
      !Number.isInteger(b.page) ||
      b.page < 1 ||
      typeof b.x !== 'number' ||
      !Number.isFinite(b.x) ||
      typeof b.y !== 'number' ||
      !Number.isFinite(b.y) ||
      typeof b.note !== 'string' ||
      b.note.trim() === ''
    ) {
      this.sendJson(res, 400, {
        error:
          'Expected {page:integer >= 1, x:finite number, y:finite number, note:string (non-empty)}.',
      });
      return;
    }
    const note =
      b.note.length > MAX_COMMENT_NOTE_CHARS ? b.note.slice(0, MAX_COMMENT_NOTE_CHARS) : b.note;
    const quote =
      typeof b.quote === 'string'
        ? b.quote.length > MAX_DOC_QUOTE_CHARS
          ? b.quote.slice(0, MAX_DOC_QUOTE_CHARS)
          : b.quote
        : undefined;
    const input: NewComment = {
      page: b.page,
      x: b.x,
      y: b.y,
      note,
      quote,
      rects: sanitizeRects(b.rects),
    };
    const comment = await this.deps.addComment(id, input);
    this.sendJson(res, 201, comment);
  }

  /** POST /p/<id>/comments/resolve — body {ids?:string[]}; marks comments resolved. */
  private async resolveComments(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    id: string,
  ): Promise<void> {
    const body = await readJsonBody(req);
    const ids =
      body && Array.isArray((body as { ids?: unknown }).ids)
        ? ((body as { ids: unknown[] }).ids.filter((x) => typeof x === 'string') as string[])
        : undefined;
    // With ids the surface is moot (ids are unique across surfaces); without, the PDF's only.
    const resolved = ids
      ? this.deps.resolveComments(id, ids)
      : this.deps.resolveComments(id, undefined, null);
    this.sendJson(res, 200, { resolved });
  }

  /**
   * The document routes. `sub` is the path after `/doc` (`''` the page, `render`, `version`,
   * `comments`, `comments/undo`). The `path` parameter is judged here by shape; whether it names
   * a file inside the project is `readDocument`'s job, and every error it throws is a 404.
   */
  private async handleDoc(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    id: string,
    sub: string,
    url: URL,
  ): Promise<void> {
    const method = req.method ?? 'GET';
    const isRead = method === 'GET' || method === 'HEAD';
    const routed =
      ((sub === '' || sub === 'render' || sub === 'version') && isRead) ||
      (sub === 'comments' && (isRead || method === 'POST')) ||
      (sub === 'comments/undo' && method === 'POST');
    if (!routed) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end(NOT_FOUND);
      return;
    }
    const page = sub === '';
    const fail = (status: number, message: string): void => {
      if (page) this.sendHtml(res, docErrorHtml(message), status, DOC_ERROR_CSP);
      else this.sendJson(res, status, { error: message });
    };
    const rawPath = url.searchParams.get('path');
    const docPath = rawPath === null ? null : normalizeDocPath(rawPath);
    const problem = docPathProblem(docPath);
    if (problem !== undefined) {
      fail(400, problem);
      return;
    }
    if (docPath === null) return; // unreachable: docPathProblem refuses a missing path
    const readDocument = this.deps.readDocument;
    if (!readDocument) {
      fail(404, DOC_UNAVAILABLE);
      return;
    }
    const read = async (): Promise<ViewerDocument | undefined> => {
      try {
        return await readDocument(id, docPath);
      } catch (err) {
        fail(404, err instanceof Error ? err.message : String(err));
        return undefined;
      }
    };

    if (sub === 'comments' && method !== 'POST') {
      this.sendJson(res, 200, this.deps.listComments(id, docPath));
      return;
    }
    if (sub === 'comments/undo') {
      this.sendJson(res, 200, { restored: this.deps.undoDelete(id, docPath) });
      return;
    }
    if (sub === 'comments') {
      await this.addDocComment(req, res, id, docPath, read);
      return;
    }
    const doc = await read();
    if (!doc) return;
    if (page) {
      // A fresh nonce per response: the page's one inline script is the only one that may run.
      const nonce = randomBytes(18).toString('base64');
      this.sendHtml(res, documentHtml(id, docPath, nonce), 200, docPageCsp(nonce));
      return;
    }
    const version = docVersion(doc.text);
    if (sub === 'render') {
      this.sendJson(res, 200, { html: renderMarkdown(doc.text), version });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
    res.end(version);
  }

  /**
   * POST /p/<id>/doc/comments?path= — body {note, quote?, blockStart?, blockEnd?}. The stored
   * line is resolved here from the document as just read; the client's numbers only narrow where
   * to look and are never stored.
   */
  private async addDocComment(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    id: string,
    docPath: string,
    read: () => Promise<ViewerDocument | undefined>,
  ): Promise<void> {
    const add = this.deps.addDocComment;
    if (!add) {
      this.sendJson(res, 404, { error: DOC_UNAVAILABLE });
      return;
    }
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object') {
      this.sendJson(res, 400, { error: 'Invalid JSON body.' });
      return;
    }
    const b = body as Record<string, unknown>;
    if (typeof b.note !== 'string' || b.note.trim() === '') {
      this.sendJson(res, 400, {
        error: 'Expected {note:string (non-empty), quote?:string, blockStart?, blockEnd?}.',
      });
      return;
    }
    const doc = await read();
    if (!doc) return;
    const quote = typeof b.quote === 'string' ? b.quote.slice(0, MAX_DOC_QUOTE_CHARS) : undefined;
    const line = resolveDocLine(splitLines(doc.text), b.blockStart, b.blockEnd, quote);
    const comment = await add(id, { document: docPath, file: docPath, line, quote, note: b.note });
    this.sendJson(res, 201, comment);
  }

  /** POST /p/<id>/comments/<cid>/update — body {note}; edits the note. */
  private async updateComment(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    id: string,
    cid: string,
  ): Promise<void> {
    const body = await readJsonBody(req);
    const note =
      body && typeof (body as { note?: unknown }).note === 'string'
        ? (body as { note: string }).note
        : undefined;
    if (note === undefined) {
      this.sendJson(res, 400, { error: 'Expected {note:string}.' });
      return;
    }
    const comment = this.deps.updateComment(id, cid, note);
    if (!comment) {
      this.sendJson(res, 404, { error: 'No such comment.' });
      return;
    }
    this.sendJson(res, 200, comment);
  }

  /**
   * Handle `/p/:id/shared-comments` routes (all already gated by `this.admits(req)`).
   */
  private async handleSharedComments(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    id: string,
    sub: string[],
    url: URL,
  ): Promise<void> {
    const method = req.method ?? 'GET';
    const sc = this.deps.sharedComments;
    if (sub.length === 0) {
      if (method !== 'POST') {
        if (!sc) {
          this.sendJson(res, 200, { threads: [], author: 'Researcher' });
          return;
        }
        const rawSurface = url.searchParams.get('surface');
        const surface =
          rawSurface === null ? undefined : rawSurface === '' ? '' : normalizeDocPath(rawSurface);
        const [threads, author] = await Promise.all([sc.list(id, surface), sc.author(id)]);
        this.sendJson(res, 200, { threads, author });
        return;
      }
      if (!sc) {
        this.sendJson(res, 404, { error: 'Shared comments are not available.' });
        return;
      }
      const body = await readJsonBody(req);
      if (!body || typeof body !== 'object') {
        this.sendJson(res, 400, { error: 'Invalid JSON body.' });
        return;
      }
      const b = body as Record<string, unknown>;
      if (typeof b.note !== 'string' || !b.note.trim()) {
        this.sendJson(res, 400, { error: 'Expected {note:string (non-empty)}.' });
        return;
      }
      const rawSurface = typeof b.surface === 'string' ? b.surface : '';
      const input: NewSharedComment = {
        surface: rawSurface === '' ? '' : normalizeDocPath(rawSurface),
        file: typeof b.file === 'string' && b.file ? b.file : undefined,
        line:
          typeof b.line === 'number' && Number.isInteger(b.line) && b.line > 0 ? b.line : undefined,
        page:
          typeof b.page === 'number' && Number.isInteger(b.page) && b.page > 0 ? b.page : undefined,
        x: typeof b.x === 'number' && Number.isFinite(b.x) ? b.x : undefined,
        y: typeof b.y === 'number' && Number.isFinite(b.y) ? b.y : undefined,
        quote: typeof b.quote === 'string' ? b.quote : undefined,
        rects: sanitizeRects(b.rects),
        note: b.note,
        author: typeof b.author === 'string' ? b.author : undefined,
      };
      const thread = await sc.add(id, input);
      this.sendJson(res, 201, thread);
      return;
    }

    if (sub.length === 2 && method === 'POST') {
      if (!sc) {
        this.sendJson(res, 404, { error: 'Shared comments are not available.' });
        return;
      }
      const tid = safeDecode(sub[0]!);
      if (tid === null) {
        this.sendJson(res, 400, { error: 'Invalid shared comment id.' });
        return;
      }
      const action = sub[1];
      if (action === 'reply') {
        const body = await readJsonBody(req);
        if (!body || typeof body !== 'object') {
          this.sendJson(res, 400, { error: 'Invalid JSON body.' });
          return;
        }
        const b = body as Record<string, unknown>;
        if (typeof b.text !== 'string' || !b.text.trim()) {
          this.sendJson(res, 400, { error: 'Expected {text:string (non-empty), author?:string}.' });
          return;
        }
        const thread = await sc.reply(id, tid, {
          text: b.text,
          author: typeof b.author === 'string' ? b.author : undefined,
        });
        if (!thread) {
          this.sendJson(res, 404, { error: 'No such shared comment.' });
          return;
        }
        this.sendJson(res, 200, thread);
        return;
      }
      if (action === 'resolve') {
        const body = await readJsonBody(req);
        if (!body || typeof body !== 'object') {
          this.sendJson(res, 400, { error: 'Invalid JSON body.' });
          return;
        }
        const b = body as Record<string, unknown>;
        if (typeof b.resolved !== 'boolean') {
          this.sendJson(res, 400, { error: 'Expected {resolved:boolean, author?:string}.' });
          return;
        }
        const thread = await sc.setResolved(
          id,
          tid,
          b.resolved,
          typeof b.author === 'string' ? b.author : undefined,
        );
        if (!thread) {
          this.sendJson(res, 404, { error: 'No such shared comment.' });
          return;
        }
        this.sendJson(res, 200, thread);
        return;
      }
      if (action === 'delete') {
        const deleted = await sc.remove(id, tid);
        this.sendJson(res, deleted ? 200 : 404, { deleted });
        return;
      }
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' }).end(NOT_FOUND);
  }

  private sendHtml(res: http.ServerResponse, html: string, status = 200, csp?: string): void {
    res.writeHead(status, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      ...(csp !== undefined ? { 'Content-Security-Policy': csp } : {}),
    });
    res.end(html);
  }

  private indexHtml(): string {
    const items = this.deps
      .knownIds()
      .map((id) => `<li><a href="/p/${encodeURIComponent(id)}">${escapeHtml(id)}</a></li>`)
      .join('');
    return `<!doctype html><meta charset="utf-8"><title>web-latex-mcp</title>
<body style="font:14px system-ui,sans-serif;max-width:40em;margin:3em auto">
<h1>web-latex-mcp — PDF viewer</h1>
<ul>${items || '<li>No projects.</li>'}</ul></body>`;
  }

  /** Serve a file from under the bundled `pdfjs-dist` package; guards against path traversal. */
  private async sendStatic(res: http.ServerResponse, relParts: string[]): Promise<void> {
    const decoded: string[] = [];
    for (const p of relParts) {
      const part = safeDecode(p);
      if (part === null) {
        res.writeHead(400, { 'Content-Type': 'text/plain' }).end('Bad request.\n');
        return;
      }
      decoded.push(part);
    }
    const rel = decoded.join('/');
    const resolved = path.resolve(PDFJS_ROOT, rel);
    if (resolved !== PDFJS_ROOT && !resolved.startsWith(PDFJS_ROOT + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' }).end('Forbidden.\n');
      return;
    }
    // pdf.js is ~3.5 MB: kept by the browser and gzipped (src/lib/staticFiles.ts), not sent again.
    if (
      !(await sendStaticFile(res.req, res, resolved, { 'Content-Type': contentType(resolved) }))
    ) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end(NOT_FOUND);
    }
  }

  private async sendPdf(res: http.ServerResponse, id: string): Promise<void> {
    const { pdf } = await this.locate(id);
    if (!pdf) {
      res
        .writeHead(404, { 'Content-Type': 'text/plain' })
        .end('No compiled PDF yet — run compile.\n');
      return;
    }
    const st = await stat(pdf);
    res.writeHead(200, {
      'Content-Type': 'application/pdf',
      'Content-Length': st.size,
      'Cache-Control': 'no-store',
    });
    if (res.req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = createReadStream(pdf);
    stream.on('error', () => res.destroy());
    res.on('close', () => {
      if (!res.writableEnded) stream.destroy();
    });
    stream.pipe(res);
  }

  private async sendVersion(res: http.ServerResponse, id: string): Promise<void> {
    // One resolution answers both: the PDF, and the root a 404 names.
    const { pdf, root } = await this.locate(id);
    if (!pdf) {
      // The 404 names the root the page is waiting for, so it can say so (see showEmpty).
      this.sendJson(res, 404, root ? { rootFile: root.rootFile, source: root.source } : {});
      return;
    }
    const st = await stat(pdf);
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
    res.end(String(st.mtimeMs));
  }
}
