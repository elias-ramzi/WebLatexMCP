import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

const execFileAsync = promisify(execFile);

/** Project-relative directory for active Git-backed shared comment threads (one file per thread). */
export const SHARED_COMMENTS_DIR = '.weblatexmcp/comments';
/** Project-relative subfolder storing deleted or archived shared comment threads. */
export const SHARED_COMMENTS_HISTORY_DIR = '.weblatexmcp/comments/history';

const FILE_VERSION = 1;
const MAX_NOTE_CHARS = 8000;
const MAX_QUOTE_CHARS = 2000;
const MAX_AUTHOR_CHARS = 120;
const MAX_RECTS = 100;
const DEFAULT_AUTHOR = 'Researcher';
const GIT_CONFIG_TIMEOUT_MS = 2000;
const THREAD_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;

export interface SharedCommentMessage {
  id: string;
  author: string;
  text: string;
  createdAt: string;
}

export interface SharedCommentThread {
  id: string;
  surface: string;
  file?: string;
  line?: number;
  page?: number;
  x?: number;
  y?: number;
  quote?: string;
  rects?: number[][];
  author: string;
  createdAt: string;
  resolved: boolean;
  resolvedAt?: string;
  resolvedBy?: string;
  archivedAt?: string;
  deletedAt?: string;
  deletedBy?: string;
  messages: SharedCommentMessage[];
}

export interface NewSharedComment {
  surface?: string;
  file?: string;
  line?: number;
  page?: number;
  x?: number;
  y?: number;
  quote?: string;
  rects?: number[][];
  note: string;
  author?: string;
}

let tempCounter = 0;

function clampText(raw: string, max: number): string {
  return raw.length > max ? raw.slice(0, max) : raw;
}

function normalizeAuthor(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return DEFAULT_AUTHOR;
  return clampText(trimmed, MAX_AUTHOR_CHARS);
}

function isValidThreadId(threadId: string): boolean {
  return (
    THREAD_ID_RE.test(threadId) && threadId !== '.' && threadId !== '..' && !threadId.includes('..')
  );
}

function activeDir(projectDir: string): string {
  return path.join(projectDir, '.weblatexmcp', 'comments');
}

function historyDir(projectDir: string): string {
  return path.join(projectDir, '.weblatexmcp', 'comments', 'history');
}

function threadFilePath(dir: string, threadId: string): string | null {
  if (!isValidThreadId(threadId)) return null;
  const base = path.resolve(dir);
  const full = path.resolve(base, `${threadId}.json`);
  if (path.dirname(full) !== base) return null;
  return full;
}

function sanitizeRects(raw: unknown): number[][] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const rects = raw
    .filter(
      (r): r is number[] =>
        Array.isArray(r) &&
        r.length === 4 &&
        r.every((n) => typeof n === 'number' && Number.isFinite(n)),
    )
    .slice(0, MAX_RECTS)
    .map((r) => [r[0]!, r[1]!, r[2]!, r[3]!]);
  return rects.length ? rects : undefined;
}

function parseMessage(raw: unknown): SharedCommentMessage | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  if (typeof m.id !== 'string' || !m.id) return null;
  if (typeof m.text !== 'string') return null;
  if (typeof m.createdAt !== 'string' || !m.createdAt) return null;
  return {
    id: m.id,
    author: normalizeAuthor(typeof m.author === 'string' ? m.author : undefined),
    text: clampText(m.text, MAX_NOTE_CHARS),
    createdAt: m.createdAt,
  };
}

function parseThread(raw: unknown): SharedCommentThread | null {
  if (!raw || typeof raw !== 'object') return null;
  const t = raw as Record<string, unknown>;
  if (typeof t.id !== 'string' || !isValidThreadId(t.id)) return null;
  if (typeof t.createdAt !== 'string' || !t.createdAt) return null;
  const messages = Array.isArray(t.messages)
    ? t.messages.map(parseMessage).filter((m): m is SharedCommentMessage => m !== null)
    : [];
  const thread: SharedCommentThread = {
    id: t.id,
    surface: typeof t.surface === 'string' ? t.surface : '',
    author: normalizeAuthor(typeof t.author === 'string' ? t.author : undefined),
    createdAt: t.createdAt,
    resolved: t.resolved === true,
    messages,
  };
  if (typeof t.file === 'string' && t.file) thread.file = t.file;
  if (typeof t.line === 'number' && Number.isInteger(t.line) && t.line > 0) thread.line = t.line;
  if (typeof t.page === 'number' && Number.isInteger(t.page) && t.page > 0) thread.page = t.page;
  if (typeof t.x === 'number' && Number.isFinite(t.x)) thread.x = t.x;
  if (typeof t.y === 'number' && Number.isFinite(t.y)) thread.y = t.y;
  if (typeof t.quote === 'string' && t.quote.length > 0) {
    thread.quote = clampText(t.quote, MAX_QUOTE_CHARS);
  }
  const rects = sanitizeRects(t.rects);
  if (rects) thread.rects = rects;
  if (typeof t.resolvedAt === 'string' && t.resolvedAt) thread.resolvedAt = t.resolvedAt;
  if (typeof t.resolvedBy === 'string' && t.resolvedBy) {
    thread.resolvedBy = normalizeAuthor(t.resolvedBy);
  }
  if (typeof t.archivedAt === 'string' && t.archivedAt) thread.archivedAt = t.archivedAt;
  if (typeof t.deletedAt === 'string' && t.deletedAt) thread.deletedAt = t.deletedAt;
  if (typeof t.deletedBy === 'string' && t.deletedBy) {
    thread.deletedBy = normalizeAuthor(t.deletedBy);
  }
  return thread;
}

function sortThreads(threads: SharedCommentThread[]): SharedCommentThread[] {
  return [...threads].sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
    if (a.id !== b.id) return a.id < b.id ? -1 : 1;
    return 0;
  });
}

async function readThreadFile(filePath: string): Promise<SharedCommentThread | null> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch {
    return null;
  }
  try {
    return parseThread(JSON.parse(raw));
  } catch {
    return null;
  }
}

async function readThreadsInDir(dir: string): Promise<SharedCommentThread[]> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }
  const jsonFiles = entries.filter((name) => name.endsWith('.json') && !name.startsWith('.'));
  const results = await Promise.all(jsonFiles.map((name) => readThreadFile(path.join(dir, name))));
  return sortThreads(results.filter((t): t is SharedCommentThread => t !== null));
}

async function writeThreadAtomic(dir: string, thread: SharedCommentThread): Promise<void> {
  const target = threadFilePath(dir, thread.id);
  if (!target) {
    throw new Error(`Invalid shared comment thread id: ${JSON.stringify(thread.id)}`);
  }
  await mkdir(dir, { recursive: true });
  const content = JSON.stringify({ version: FILE_VERSION, ...thread }, null, 2) + '\n';
  const tmp = path.join(dir, `.${thread.id}.${process.pid}.${++tempCounter}.tmp`);
  try {
    await writeFile(tmp, content, 'utf8');
    await rename(tmp, target);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

/**
 * Git-backed store for co-author shared comments.
 *
 * Layout (one JSON file per thread for conflict-free Git merges):
 * - `<projectDir>/.weblatexmcp/comments/<thread-id>.json` (active threads)
 * - `<projectDir>/.weblatexmcp/comments/history/<thread-id>.json` (deleted or archived threads)
 *
 * Never touches `.tex` sources or compiled PDFs; syncs via Git/Overleaf when committed and pushed.
 * Uses UUID-based IDs so co-authors editing offline never collide, and atomic temp-file + rename
 * writes so partial files are never left on disk.
 */
export class SharedCommentStore {
  /** Per-project promise chain so concurrent UI actions on the same thread never race. */
  private readonly queues = new Map<string, Promise<unknown>>();

  private withQueue<T>(projectDir: string, fn: () => Promise<T>): Promise<T> {
    const key = path.resolve(projectDir);
    const prev = this.queues.get(key) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(key, settled);
    void settled.then(() => {
      if (this.queues.get(key) === settled) this.queues.delete(key);
    });
    return run;
  }

  /** Read active shared comment threads (and optionally `history/` threads). */
  async read(
    projectDir: string,
    opts?: { includeHistory?: boolean },
  ): Promise<SharedCommentThread[]> {
    const active = await readThreadsInDir(activeDir(projectDir));
    if (!opts?.includeHistory) return active;
    const history = await readThreadsInDir(historyDir(projectDir));
    return sortThreads([...active, ...history]);
  }

  /** Read deleted and archived threads from `.weblatexmcp/comments/history/`. */
  async readHistory(projectDir: string): Promise<SharedCommentThread[]> {
    return readThreadsInDir(historyDir(projectDir));
  }

  /** List shared comment threads, optionally filtered to a single surface (`''` for PDF). */
  async list(
    projectDir: string,
    surface?: string,
    opts?: { includeHistory?: boolean },
  ): Promise<SharedCommentThread[]> {
    const threads = await this.read(projectDir, opts);
    if (surface === undefined) return threads;
    return threads.filter((t) => t.surface === surface);
  }

  /** Create and persist a new shared comment thread as `<id>.json`. */
  async add(projectDir: string, input: NewSharedComment): Promise<SharedCommentThread> {
    return this.withQueue(projectDir, async () => {
      const text = clampText(input.note.trim(), MAX_NOTE_CHARS);
      if (!text) throw new Error('Shared comment note cannot be empty.');
      const author = normalizeAuthor(input.author);
      const now = new Date().toISOString();
      const threadId = `sc-${randomUUID()}`;
      const message: SharedCommentMessage = {
        id: `scm-${randomUUID()}`,
        author,
        text,
        createdAt: now,
      };
      const thread: SharedCommentThread = {
        id: threadId,
        surface: input.surface ?? '',
        author,
        createdAt: now,
        resolved: false,
        messages: [message],
      };
      if (typeof input.file === 'string' && input.file) thread.file = input.file;
      if (typeof input.line === 'number' && Number.isInteger(input.line) && input.line > 0) {
        thread.line = input.line;
      }
      if (typeof input.page === 'number' && Number.isInteger(input.page) && input.page > 0) {
        thread.page = input.page;
      }
      if (typeof input.x === 'number' && Number.isFinite(input.x)) thread.x = input.x;
      if (typeof input.y === 'number' && Number.isFinite(input.y)) thread.y = input.y;
      if (typeof input.quote === 'string' && input.quote.length > 0) {
        thread.quote = clampText(input.quote, MAX_QUOTE_CHARS);
      }
      const rects = sanitizeRects(input.rects);
      if (rects) thread.rects = rects;

      await writeThreadAtomic(activeDir(projectDir), thread);
      return thread;
    });
  }

  /** Append a reply message to an active thread; returns null if not found or invalid id. */
  async reply(
    projectDir: string,
    threadId: string,
    input: { text: string; author?: string },
  ): Promise<SharedCommentThread | null> {
    return this.withQueue(projectDir, async () => {
      const dir = activeDir(projectDir);
      const filePath = threadFilePath(dir, threadId);
      if (!filePath) return null;
      const text = clampText(input.text.trim(), MAX_NOTE_CHARS);
      if (!text) throw new Error('Reply text cannot be empty.');
      const target = await readThreadFile(filePath);
      if (!target) return null;
      const message: SharedCommentMessage = {
        id: `scm-${randomUUID()}`,
        author: normalizeAuthor(input.author),
        text,
        createdAt: new Date().toISOString(),
      };
      target.messages.push(message);
      await writeThreadAtomic(dir, target);
      return target;
    });
  }

  /** Mark an active thread resolved or reopened in place; returns null if missing or invalid id. */
  async setResolved(
    projectDir: string,
    threadId: string,
    resolved: boolean,
    by?: string,
  ): Promise<SharedCommentThread | null> {
    return this.withQueue(projectDir, async () => {
      const dir = activeDir(projectDir);
      const filePath = threadFilePath(dir, threadId);
      if (!filePath) return null;
      const target = await readThreadFile(filePath);
      if (!target) return null;
      target.resolved = resolved;
      if (resolved) {
        target.resolvedAt = new Date().toISOString();
        target.resolvedBy = normalizeAuthor(by);
      } else {
        delete target.resolvedAt;
        delete target.resolvedBy;
      }
      await writeThreadAtomic(dir, target);
      return target;
    });
  }

  /**
   * Archive an active thread by moving `<id>.json` into `history/<id>.json` with `archivedAt`.
   * Returns null if missing or invalid id.
   */
  async archive(
    projectDir: string,
    threadId: string,
    by?: string,
  ): Promise<SharedCommentThread | null> {
    return this.withQueue(projectDir, async () => {
      const srcDir = activeDir(projectDir);
      const srcPath = threadFilePath(srcDir, threadId);
      if (!srcPath) return null;
      const target = await readThreadFile(srcPath);
      if (!target) return null;
      const now = new Date().toISOString();
      target.resolved = true;
      target.resolvedAt ??= now;
      target.resolvedBy ??= normalizeAuthor(by);
      target.archivedAt = now;
      await writeThreadAtomic(historyDir(projectDir), target);
      await unlink(srcPath);
      return target;
    });
  }

  /**
   * Soft-delete an active thread by moving `<id>.json` into `history/<id>.json` stamped with
   * `deletedAt` (and optional `deletedBy`). Returns false if not found or invalid id.
   */
  async remove(projectDir: string, threadId: string, by?: string): Promise<boolean> {
    return this.withQueue(projectDir, async () => {
      const srcDir = activeDir(projectDir);
      const srcPath = threadFilePath(srcDir, threadId);
      if (!srcPath) return false;
      const target = await readThreadFile(srcPath);
      if (!target) return false;
      target.deletedAt = new Date().toISOString();
      if (by?.trim()) target.deletedBy = normalizeAuthor(by);
      await writeThreadAtomic(historyDir(projectDir), target);
      await unlink(srcPath);
      return true;
    });
  }

  /**
   * Best-effort lookup of `git config user.name` for `projectDir`, falling back to `'Researcher'`.
   */
  async defaultAuthor(projectDir: string): Promise<string> {
    try {
      const { stdout } = await execFileAsync('git', ['-C', projectDir, 'config', 'user.name'], {
        timeout: GIT_CONFIG_TIMEOUT_MS,
      });
      const name = stdout.trim();
      return name ? clampText(name, MAX_AUTHOR_CHARS) : DEFAULT_AUTHOR;
    } catch {
      return DEFAULT_AUTHOR;
    }
  }
}
