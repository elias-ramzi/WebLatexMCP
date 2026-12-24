import path from 'node:path';
import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { merge3 } from '../lib/merge3.js';
import { isBibFile } from '../lib/bib.js';
import { UiInputError } from './paperMeta.js';
import type { CallOptions, ToolAnswer } from './daemonClient.js';

/**
 * The Source tab's files: a paper's sources read, followed and saved through the daemon's own tools,
 * over a connection that accompanies the paper's Claude (`HEADER_COMPANION_OF`) — what the user
 * types and what Claude writes are one session's changes, and one commit.
 *
 * **A save never overwrites what it has not seen.** The page sends its change against the revision it
 * started from. The file is read; when it moved on, the two are merged (`merge3`), and the result is
 * written with `write_file`, which refuses if the file changed since that read — then it starts over.
 * Where both changed the same lines nothing is written, and the page asks which to keep.
 *
 * **Following the file costs no tool call.** An open page asks every couple of seconds; only a
 * changed size or mtime of a file `read_file` already agreed to show makes it read again.
 */

export interface SourceBackend {
  call(name: string, args?: Record<string, unknown>, opts?: CallOptions): Promise<ToolAnswer>;
  close(): Promise<void>;
}

export interface SourceFilesOptions {
  /** The connection that accompanies this paper's Claude. Called once per paper. */
  backend: (paper: string) => SourceBackend;
  /** The paper's folder, to look at a file's mtime. */
  dir: (paper: string) => Promise<string | undefined>;
}

export interface SourceEntry {
  path: string;
  readOnly?: boolean;
}

/** One replaced stretch of the text the page started from, in UTF-16 units. */
export interface Splice {
  from: number;
  to: number;
  insert: string;
}

export interface SaveRequest {
  path: string;
  /** The revision the change is against, and the change; `length` is the new text's, as a check. */
  rev?: string;
  splice?: Splice;
  length?: number;
  /** Both texts in full, when this server no longer knows `rev` (it restarted). */
  base?: string;
  text?: string;
  /** Where both changed the same lines: whose to keep. Unset, nothing is written. */
  prefer?: 'mine' | 'theirs';
}

export type SaveResult =
  | { rev: string; /** The text as saved, when it is not the one sent. */ text?: string }
  | { needBase: true }
  | { conflict: Array<{ mine: string; theirs: string }>; conflictsOmitted: number };

export interface CompileWarning {
  message: string;
  file?: string;
  line?: number;
  kind?: string;
}

export interface CompileOutcome {
  success: boolean;
  errors: Array<{ message: string; file?: string; line?: number }>;
  errorsOmitted: number;
  warnings: number;
  warningItems: CompileWarning[];
  warningsOmitted: number;
  missingPackages?: string[];
  note?: string;
  durationSec?: number;
  pages?: number;
  hint?: string;
}

/** What the tab lists: text a person writes by hand. */
const SOURCE_FILE = /\.(tex|ltx|sty|cls|clo|def|cfg|tikz|pgf|bib|bst|txt|md|markdown)$/i;
const MAX_KNOWN_TEXTS = 60;
const MAX_SAVE_ROUNDS = 6;
const MAX_CONFLICTS = 5;
const MAX_CONFLICT_CHARS = 2000;
const MAX_ERRORS = 50;
const MAX_WARNINGS = 60;
/** How much of a top-level `.tex` file we inspect for `\documentclass`. */
const ROOT_SNIFF_BYTES = 64 * 1024;
/** A book's first compile, behind another one in the queue. */
const COMPILE_TIMEOUT_MS = 20 * 60_000;
/** A save waits for a running compile: both hold the project. */
const SAVE_TIMEOUT_MS = COMPILE_TIMEOUT_MS;

export function textRev(text: string): string {
  return createHash('sha1').update(text, 'utf8').digest('hex');
}

/** Classify a LaTeX warning into a coarse UI category. */
export function classifyWarning(msg: string, rule?: string): string {
  if (/\bcitation\b.*\bundefined\b|\bundefined citations?\b/i.test(msg)) return 'undefined-cite';
  if (/\breference\b.*\bundefined\b|\bundefined references?\b/i.test(msg)) return 'undefined-ref';
  if (/^overfull\b/i.test(msg) || (rule !== undefined && /^overfull\b/i.test(rule))) {
    return 'overfull';
  }
  if (/^underfull\b/i.test(msg) || (rule !== undefined && /^underfull\b/i.test(rule))) {
    return 'underfull';
  }
  if (/\brerun\b|\bmay have changed\b|\bplease \(re\)run\b/i.test(msg)) return 'rerun';
  if (/^(?:package|class)\b/i.test(msg) || (rule !== undefined && rule !== '' && rule !== 'LaTeX')) {
    return 'package';
  }
  return 'other';
}

/** Whether a LaTeX source contains an uncommented `\documentclass` command. */
export function hasDocumentClass(text: string): boolean {
  for (const raw of text.split(/\r?\n/)) {
    // Strip LaTeX % comments (ignoring escaped \%).
    let cut = raw.length;
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === '%') {
        let bs = 0;
        for (let j = i - 1; j >= 0 && raw[j] === '\\'; j--) bs++;
        if (bs % 2 === 0) {
          cut = i;
          break;
        }
      }
    }
    const line = raw.slice(0, cut);
    const re = /\\documentclass\b/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      let bs = 0;
      for (let j = m.index - 1; j >= 0 && line[j] === '\\'; j--) bs++;
      if (bs % 2 === 0) return true;
    }
  }
  return false;
}

/** Read up to {@link ROOT_SNIFF_BYTES} of a regular file without following symlinks. */
async function fileHasDocumentClass(abs: string): Promise<boolean> {
  const flags =
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  let handle;
  try {
    handle = await open(abs, flags);
    const st = await handle.stat();
    if (!st.isFile()) return false;
    const buf = Buffer.allocUnsafe(Math.min(st.size, ROOT_SNIFF_BYTES));
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    return hasDocumentClass(buf.subarray(0, bytesRead).toString('utf8'));
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Why a file is shown but not edited, or `undefined`. */
function readOnlyReason(file: string, text: string): string | undefined {
  if (isBibFile(file)) {
    return 'A bibliography is read-only here: ask Claude to add a reference, so it comes from Crossref or OpenAlex.';
  }
  // The decode was lossy: writing the text back would turn every such byte into U+FFFD.
  if (text.includes('�')) return 'This file is not UTF-8: editing it here would damage it.';
  return undefined;
}

interface Followed {
  abs: string;
  mtimeMs: number;
  size: number;
  rev: string;
}

export class SourceFiles {
  private readonly backends = new Map<string, SourceBackend>();
  /** Recent texts by revision: what a page's change is applied to. Oldest first. */
  private readonly texts = new Map<string, string>();
  private readonly followed = new Map<string, Followed>();
  /** Saves of one file run one after the other. */
  private readonly saving = new Map<string, Promise<unknown>>();

  constructor(private readonly opts: SourceFilesOptions) {}

  private backend(paper: string): SourceBackend {
    let b = this.backends.get(paper);
    if (!b) this.backends.set(paper, (b = this.opts.backend(paper)));
    return b;
  }

  async close(): Promise<void> {
    const all = [...this.backends.values()];
    this.backends.clear();
    await Promise.all(all.map((b) => b.close()));
  }

  private remember(text: string): string {
    const rev = textRev(text);
    this.texts.delete(rev);
    this.texts.set(rev, text);
    for (const old of this.texts.keys()) {
      if (this.texts.size <= MAX_KNOWN_TEXTS) break;
      this.texts.delete(old);
    }
    return rev;
  }

  async list(
    paper: string,
    filter: 'all' | 'tex' = 'all',
  ): Promise<{ files: SourceEntry[]; note?: string }> {
    const r = await this.backend(paper).call('list_files', { project: paper, filter });
    if (r.isError) throw new UiInputError(r.text || 'The files could not be listed.');
    const files = (Array.isArray(r.structured?.files) ? r.structured.files : []) as Array<{
      path?: unknown;
    }>;
    const left = r.structured?.omittedByType as Record<string, number> | undefined;
    const cut =
      filter === 'tex'
        ? (left?.tex ?? 0)
        : (left?.tex ?? 0) + (left?.bib ?? 0) + (left?.doc ?? 0);
    return {
      files: files
        .filter(
          (f): f is { path: string } =>
            typeof f.path === 'string' &&
            (filter === 'tex' ? /\.tex$/i.test(f.path) : SOURCE_FILE.test(f.path)),
        )
        .map((f) => ({ path: f.path, ...(isBibFile(f.path) ? { readOnly: true } : {}) })),
      ...(cut ? { note: `${cut} more files are not listed.` } : {}),
    };
  }

  /**
   * Top-level compilable `.tex` candidates (contain an uncommented `\documentclass`). Reads only
   * the project root directory (never follows symlinks, never truncated by files in subfolders).
   */
  async listRoots(paper: string): Promise<{ files: SourceEntry[]; otherRootCount: number }> {
    const dir = await this.opts.dir(paper);
    if (!dir) return { files: [], otherRootCount: 0 };
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const texNames = entries
      .filter((e) => !e.isSymbolicLink() && !e.isDirectory() && /\.tex$/i.test(e.name))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));
    const files: SourceEntry[] = [];
    let otherRootCount = 0;
    for (const name of texNames) {
      if (await fileHasDocumentClass(path.join(dir, name))) files.push({ path: name });
      else otherRootCount++;
    }
    return { files, otherRootCount };
  }

  /** The whole file, which also makes it the one this connection last saw (`write_file` checks). */
  private async readWhole(paper: string, file: string): Promise<string> {
    const r = await this.backend(paper).call('read_file', { project: paper, path: file });
    if (r.isError) throw new UiInputError(r.text || 'The file could not be read.');
    const s = r.structured;
    if (typeof s?.content !== 'string' || s.truncated === true) {
      throw new UiInputError(`${file} is binary, or too large to edit here.`);
    }
    return s.content;
  }

  private async follow(paper: string, file: string, rev: string): Promise<void> {
    const key = `${paper}\0${file}`;
    this.followed.delete(key);
    const dir = await this.opts.dir(paper);
    if (!dir) return;
    const abs = path.join(dir, file);
    try {
      const st = await stat(abs);
      this.followed.set(key, { abs, mtimeMs: st.mtimeMs, size: st.size, rev });
    } catch {
      // Read again next time, and let the tool say what is wrong.
    }
  }

  /** A file's text, or only its revision when that is still `known`. */
  async read(
    paper: string,
    file: string,
    known?: string,
  ): Promise<{ rev: string; text?: string; readOnly?: string }> {
    const f = this.followed.get(`${paper}\0${file}`);
    if (known !== undefined && f && f.rev === known) {
      const st = await stat(f.abs).catch(() => undefined);
      if (st && st.mtimeMs === f.mtimeMs && st.size === f.size) return { rev: known };
    }
    // Looked at before the read: a write between the two is seen as a change next time.
    const text = await this.looked(paper, file);
    const rev = this.remember(text);
    if (rev === known) return { rev };
    const readOnly = readOnlyReason(file, text);
    return { rev, text, ...(readOnly ? { readOnly } : {}) };
  }

  private async looked(paper: string, file: string): Promise<string> {
    await this.follow(paper, file, '');
    const text = await this.readWhole(paper, file);
    const f = this.followed.get(`${paper}\0${file}`);
    if (f) f.rev = textRev(text);
    return text;
  }

  save(paper: string, req: SaveRequest): Promise<SaveResult> {
    const key = `${paper}\0${req.path}`;
    const before = this.saving.get(key) ?? Promise.resolve();
    const run = before.catch(() => undefined).then(() => this.saveNow(paper, req));
    this.saving.set(key, run);
    void run
      .catch(() => undefined)
      .finally(() => {
        if (this.saving.get(key) === run) this.saving.delete(key);
      });
    return run;
  }

  private async saveNow(paper: string, req: SaveRequest): Promise<SaveResult> {
    const sent = this.textsOf(req);
    if (!sent) return { needBase: true };
    const { base, text } = sent;
    const baseRev = textRev(base);
    let lastError = '';
    for (let round = 0; round < MAX_SAVE_ROUNDS; round++) {
      let now: string | undefined;
      if (round === 0) {
        // Skip the extra full-file `read_file` when the followed stat matches the known base revision.
        const f = this.followed.get(`${paper}\0${req.path}`);
        if (f && f.rev === baseRev) {
          const st = await stat(f.abs).catch(() => undefined);
          if (st && st.mtimeMs === f.mtimeMs && st.size === f.size) now = base;
        }
      }
      now ??= await this.looked(paper, req.path);
      const readOnly = readOnlyReason(req.path, now);
      if (readOnly) throw new UiInputError(readOnly);
      let next = text;
      if (now !== base && now !== text) {
        const favor =
          req.prefer === 'mine' ? 'ours' : req.prefer === 'theirs' ? 'theirs' : undefined;
        const m = await merge3(text, base, now, undefined, favor);
        if (m.conflicted) return conflictOf(m.merged);
        next = m.merged;
      }
      if (next !== now) {
        // Not called again by itself on a lost connection: a new one has no memory of the read, and
        // `write_file` would then write without checking.
        const w = await this.backend(paper)
          .call(
            'write_file',
            { project: paper, path: req.path, content: next },
            { retry: false, timeoutMs: SAVE_TIMEOUT_MS },
          )
          .catch((err: unknown) => ({
            isError: true,
            text: err instanceof Error ? err.message : String(err),
            structured: undefined,
          }));
        if (w.isError) {
          // Changed since the read above, or the connection went: read again and start over. A
          // refusal that has another reason comes back the same, and is then said.
          if (w.text === lastError) throw new UiInputError(w.text || 'The file was not saved.');
          lastError = w.text;
          continue;
        }
      }
      const rev = this.remember(next);
      await this.follow(paper, req.path, rev);
      return { rev, ...(next !== text ? { text: next } : {}) };
    }
    throw new UiInputError('The file keeps changing on disk: not saved yet.');
  }

  /** The text the page started from and the one it has now, or undefined when the first is gone. */
  private textsOf(req: SaveRequest): { base: string; text: string } | undefined {
    if (typeof req.base === 'string' && typeof req.text === 'string') {
      return { base: req.base, text: req.text };
    }
    const base = req.rev !== undefined ? this.texts.get(req.rev) : undefined;
    const s = req.splice;
    if (base === undefined || !s) return undefined;
    if (!(s.from >= 0 && s.from <= s.to && s.to <= base.length)) return undefined;
    const text = base.slice(0, s.from) + s.insert + base.slice(s.to);
    return text.length === req.length ? { base, text } : undefined;
  }

  async compile(paper: string): Promise<CompileOutcome> {
    const r = await this.backend(paper).call(
      'compile',
      { project: paper },
      { retry: false, timeoutMs: COMPILE_TIMEOUT_MS },
    );
    const s = r.structured;
    if (r.isError || typeof s?.success !== 'boolean') {
      throw new UiInputError(r.text || 'The compile did not run.');
    }
    const errors = (Array.isArray(s.errors) ? s.errors : []) as Array<Record<string, unknown>>;
    const errorsOmittedByCap =
      typeof s.errorsOmittedByCap === 'number' && Number.isFinite(s.errorsOmittedByCap)
        ? Math.max(0, s.errorsOmittedByCap)
        : 0;
    const rawWarnings = Array.isArray(s.warnings) ? s.warnings : [];
    const warningsOmittedByCap =
      typeof s.warningsOmittedByCap === 'number' && Number.isFinite(s.warningsOmittedByCap)
        ? Math.max(0, s.warningsOmittedByCap)
        : 0;
    const warningItems: CompileWarning[] = rawWarnings.slice(0, MAX_WARNINGS).map((entry) => {
      if (typeof entry === 'string') {
        return { message: entry, kind: classifyWarning(entry) };
      }
      const w = (entry !== null && typeof entry === 'object' ? entry : {}) as Record<
        string,
        unknown
      >;
      const message = String(w.message ?? '');
      const rule = typeof w.rule === 'string' ? w.rule : undefined;
      return {
        message,
        ...(typeof w.file === 'string' ? { file: w.file } : {}),
        ...(typeof w.line === 'number' ? { line: w.line } : {}),
        kind: classifyWarning(message, rule),
      };
    });
    const missingPackages = Array.isArray(s.missingPackages)
      ? s.missingPackages.filter((p): p is string => typeof p === 'string' && p.length > 0)
      : [];
    return {
      success: s.success,
      errors: errors.slice(0, MAX_ERRORS).map((e) => ({
        message: String(e.message ?? ''),
        ...(typeof e.file === 'string' ? { file: e.file } : {}),
        ...(typeof e.line === 'number' ? { line: e.line } : {}),
      })),
      errorsOmitted: Math.max(0, errors.length - MAX_ERRORS) + errorsOmittedByCap,
      warnings: rawWarnings.length + warningsOmittedByCap,
      warningItems,
      warningsOmitted: Math.max(0, rawWarnings.length - MAX_WARNINGS) + warningsOmittedByCap,
      ...(missingPackages.length > 0 ? { missingPackages } : {}),
      ...(typeof s.note === 'string' && s.note ? { note: s.note } : {}),
      ...(typeof s.durationSec === 'number' ? { durationSec: s.durationSec } : {}),
      ...(typeof s.pageCount === 'number' ? { pages: s.pageCount } : {}),
      ...(typeof s.hint === 'string' ? { hint: s.hint } : {}),
    };
  }
}

/** The two sides of each disputed stretch, from `git merge-file`'s markers (ours is the page's). */
function conflictOf(merged: string): SaveResult {
  const all: Array<{ mine: string; theirs: string }> = [];
  const block = /^<{7}[^\n]*\n([\s\S]*?)^={7}\r?\n([\s\S]*?)^>{7}[^\n]*(?:\n|$)/gm;
  for (const m of merged.matchAll(block)) {
    all.push({
      mine: (m[1] ?? '').slice(0, MAX_CONFLICT_CHARS),
      theirs: (m[2] ?? '').slice(0, MAX_CONFLICT_CHARS),
    });
  }
  return {
    conflict: all.slice(0, MAX_CONFLICTS),
    conflictsOmitted: Math.max(0, all.length - MAX_CONFLICTS),
  };
}
