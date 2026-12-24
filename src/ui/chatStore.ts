import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { appendFile, mkdir, open, readdir, readFile, rename, stat } from 'node:fs/promises';
import { DEFAULT_AGENT } from './agents.js';
import type { ChatItem } from './chatItems.js';
import { UiInputError } from './paperMeta.js';
import { ensureUiDir, uiDir, writeFileAtomic } from './uiFiles.js';

/**
 * Each paper's conversation in the UI, under `<workspace>/.ui/chats/`:
 *
 * - `<key>.jsonl`: its items, one per line, appended as they come — what the page shows, read
 *   back from an offset (`read`), as cc-servers reads a transcript;
 * - `<key>.json`: the session it resumes, and the agent, model and effort chosen.
 *
 * `<key>` is a hash of the project id: an id is a directory name, not always a safe file name on
 * every platform, and the id itself is kept inside the `.json`. `reset` sets the conversation
 * aside (`<key>.<time>.jsonl`) and starts a new one.
 */

export interface ChatMeta {
  paper: string;
  /** The session to resume; absent until the first turn. */
  sessionId?: string;
  /** The agent this paper chats through (`claude` unless chosen otherwise). */
  agent?: string;
  model?: string;
  effort?: string;
  /** The permission mode for this paper. */
  mode?: string;
  /** The folder the session ran in: a backend resumes a conversation only from there. */
  cwd?: string;
}

export interface ChatArchive {
  stamp: string;
  size: number;
  updatedAt: string;
  preview?: string;
}

const ARCHIVE_STAMP_RE = /^[0-9TZ-]+$/;
const PREVIEW_BYTES = 8192;
const PREVIEW_MAX_CHARS = 120;

export function chatKey(paper: string): string {
  return createHash('sha256').update(paper, 'utf8').digest('hex').slice(0, 24);
}

interface Loaded {
  items: ChatItem[];
  meta: ChatMeta;
  /** Changes when the conversation is reset: a page holding another epoch reads from 0 again. */
  epoch: string;
  /** Appends to the file, in order. */
  chain: Promise<void>;
}

export interface ChatStoreOptions {
  /** Separate remote scopes from one another and from the legacy UI transcript. */
  namespace?: string;
  /** An alternate private directory (the daemon uses `.daemon/chats`). */
  directory?: string;
  /** Create/check that alternate directory; defaults to `mkdir(directory)` or `.ui/chats`. */
  ensureDir?: () => Promise<string>;
}

export class ChatStore {
  private readonly chats = new Map<string, Promise<Loaded>>();
  private dirEnsured = false;

  constructor(
    private readonly workspaceRoot: string,
    private readonly opts: ChatStoreOptions = {},
  ) {}

  private async ensureDir(): Promise<void> {
    if (this.dirEnsured) return;
    if (this.opts.ensureDir) await this.opts.ensureDir();
    else if (this.opts.directory) await mkdir(this.opts.directory, { recursive: true, mode: 0o700 });
    else await ensureUiDir(this.workspaceRoot, 'chats');
    this.dirEnsured = true;
  }

  private dir(): string {
    return this.opts.directory ?? path.join(uiDir(this.workspaceRoot), 'chats');
  }

  private key(paper: string): string {
    return this.opts.namespace === undefined
      ? chatKey(paper)
      : chatKey(JSON.stringify([this.opts.namespace, paper]));
  }

  private paths(paper: string): { log: string; meta: string } {
    const key = this.key(paper);
    return { log: path.join(this.dir(), `${key}.jsonl`), meta: path.join(this.dir(), `${key}.json`) };
  }

  private load(paper: string): Promise<Loaded> {
    let p = this.chats.get(paper);
    if (!p) {
      p = this.readFromDisk(paper);
      this.chats.set(paper, p);
      p.catch(() => this.chats.delete(paper));
    }
    return p;
  }

  private async readFromDisk(paper: string): Promise<Loaded> {
    const { log, meta } = this.paths(paper);
    const items = await readItems(log);
    let m: ChatMeta = { paper };
    try {
      const raw = JSON.parse(await readOrEmpty(meta)) as Partial<ChatMeta>;
      // A hash collision, or a file copied by hand: never resume another paper's session.
      if (raw && raw.paper === paper) {
        m = {
          paper,
          ...(typeof raw.sessionId === 'string' ? { sessionId: raw.sessionId } : {}),
          ...(typeof raw.agent === 'string' ? { agent: raw.agent } : {}),
          ...(typeof raw.model === 'string' ? { model: raw.model } : {}),
          ...(typeof raw.effort === 'string' ? { effort: raw.effort } : {}),
          ...(typeof raw.mode === 'string' ? { mode: raw.mode } : {}),
          ...(typeof raw.cwd === 'string' ? { cwd: raw.cwd } : {}),
        };
      }
    } catch {
      // none yet
    }
    return { items, meta: m, epoch: newEpoch(), chain: Promise.resolve() };
  }

  /** Items from `offset` on, and the offset to ask from next time. */
  async read(
    paper: string,
    offset = 0,
    epoch?: string,
  ): Promise<{ items: ChatItem[]; next: number; epoch: string; restart: boolean }> {
    const c = await this.load(paper);
    const restart = (epoch !== undefined && epoch !== c.epoch) || offset > c.items.length;
    const from = restart || offset < 0 ? 0 : offset;
    return { items: c.items.slice(from), next: c.items.length, epoch: c.epoch, restart };
  }

  async count(paper: string): Promise<number> {
    return (await this.load(paper)).items.length;
  }

  /** Add items: at once in memory (the next `read` has them), then to the file, in order. */
  async append(paper: string, items: readonly ChatItem[]): Promise<void> {
    if (items.length === 0) return;
    const c = await this.load(paper);
    c.items.push(...items);
    const text = items.map((it) => `${JSON.stringify(it)}\n`).join('');
    const { log } = this.paths(paper);
    c.chain = c.chain.then(async () => {
      try {
        await this.ensureDir();
        try {
          await appendFile(log, text, { encoding: 'utf8', mode: 0o600 });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
          this.dirEnsured = false;
          await this.ensureDir();
          await appendFile(log, text, { encoding: 'utf8', mode: 0o600 });
        }
      } catch (err) {
        console.error(`[web-latex-mcp ui] could not save the conversation: ${(err as Error).message}`);
      }
    });
    await c.chain;
  }

  async meta(paper: string): Promise<ChatMeta> {
    return { ...(await this.load(paper)).meta };
  }

  async setMeta(
    paper: string,
    patch: Partial<Omit<ChatMeta, 'paper'>>,
    expectedAgent?: string,
    defaultAgent = DEFAULT_AGENT,
  ): Promise<ChatMeta> {
    const c = await this.load(paper);
    // A turn finishing after an agent switch must not restore the previous agent's session ID.
    if (expectedAgent !== undefined && (c.meta.agent ?? defaultAgent) !== expectedAgent) {
      return { ...c.meta };
    }
    for (const [k, v] of Object.entries(patch) as Array<[keyof ChatMeta, string | undefined]>) {
      if (v === undefined || v === '') delete c.meta[k];
      else (c.meta as unknown as Record<string, string>)[k] = v;
    }
    c.meta.paper = paper;
    await this.ensureDir();
    try {
      await writeFileAtomic(this.paths(paper).meta, `${JSON.stringify(c.meta, null, 2)}\n`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      this.dirEnsured = false;
      await this.ensureDir();
      await writeFileAtomic(this.paths(paper).meta, `${JSON.stringify(c.meta, null, 2)}\n`);
    }
    return { ...c.meta };
  }

  /** Set the conversation aside and start an empty one (the model and effort stay). */
  async reset(paper: string): Promise<void> {
    const c = await this.load(paper);
    await c.chain;
    const { log } = this.paths(paper);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    try {
      await rename(log, log.replace(/\.jsonl$/, `.${stamp}.jsonl`));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    c.items = [];
    c.epoch = newEpoch();
    await this.setMeta(paper, { sessionId: undefined });
  }

  /** Archived conversations for `paper`, newest first. */
  async listArchives(paper: string): Promise<ChatArchive[]> {
    const dir = this.dir();
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    const prefix = `${this.key(paper)}.`;
    const suffix = '.jsonl';
    const archives: ChatArchive[] = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const name = entry.name;
      if (!name.startsWith(prefix) || !name.endsWith(suffix)) continue;
      if (name.length <= prefix.length + suffix.length) continue;
      const stamp = name.slice(prefix.length, -suffix.length);
      if (!ARCHIVE_STAMP_RE.test(stamp)) continue;
      const file = path.join(dir, name);
      try {
        const st = await stat(file);
        const preview = await readArchivePreview(file);
        archives.push({
          stamp,
          size: st.size,
          updatedAt: st.mtime.toISOString(),
          ...(preview !== undefined ? { preview } : {}),
        });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw err;
      }
    }
    archives.sort((a, b) => b.stamp.localeCompare(a.stamp) || b.updatedAt.localeCompare(a.updatedAt));
    return archives;
  }

  /** Restore an archived conversation, setting the current non-empty log aside so it can be recovered. */
  async restoreArchive(paper: string, stamp: string): Promise<void> {
    if (typeof stamp !== 'string' || !ARCHIVE_STAMP_RE.test(stamp)) {
      throw new UiInputError('Invalid archive timestamp.');
    }
    const c = await this.load(paper);
    await c.chain;
    const dir = this.dir();
    const key = this.key(paper);
    const { log } = this.paths(paper);
    const archive = path.join(dir, `${key}.${stamp}.jsonl`);
    try {
      const st = await stat(archive);
      if (!st.isFile()) throw new UiInputError('No such archived conversation.');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new UiInputError('No such archived conversation.');
      }
      throw err;
    }
    let backupPath: string | undefined;
    try {
      const liveStat = await stat(log);
      if (liveStat.size > 0) {
        let backupStamp = new Date().toISOString().replace(/[:.]/g, '-');
        if (backupStamp === stamp) backupStamp = `${backupStamp}-1`;
        const target = path.join(dir, `${key}.${backupStamp}.jsonl`);
        await rename(log, target);
        backupPath = target;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    try {
      await rename(archive, log);
    } catch (err) {
      if (backupPath) {
        await rename(backupPath, log).catch(() => undefined);
      }
      throw err;
    }
    c.items = await readItems(log);
    c.epoch = newEpoch();
    await this.setMeta(paper, { sessionId: undefined });
  }
}

function newEpoch(): string {
  return randomBytes(6).toString('hex');
}

async function readItems(log: string): Promise<ChatItem[]> {
  const items: ChatItem[] = [];
  for (const line of (await readOrEmpty(log)).split('\n')) {
    if (!line.trim()) continue;
    try {
      const it = JSON.parse(line) as ChatItem;
      if (it && typeof it.k === 'string') items.push(it);
    } catch {
      // a line cut by a crash: skipped
    }
  }
  return items;
}

async function readArchivePreview(file: string): Promise<string | undefined> {
  const handle = await open(file, 'r');
  let text: string;
  try {
    const buf = Buffer.allocUnsafe(PREVIEW_BYTES);
    const { bytesRead } = await handle.read(buf, 0, PREVIEW_BYTES, 0);
    if (bytesRead === 0) return undefined;
    text = buf.toString('utf8', 0, bytesRead);
  } finally {
    await handle.close();
  }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const it = JSON.parse(line) as Partial<ChatItem>;
      if (it && it.k === 'user' && typeof it.text === 'string') {
        const snippet = it.text.trim().replace(/\s+/g, ' ');
        if (snippet) {
          return snippet.length > PREVIEW_MAX_CHARS
            ? `${snippet.slice(0, PREVIEW_MAX_CHARS - 1)}…`
            : snippet;
        }
      }
    } catch {
      // truncated line at the read bound, or damaged line: skipped
    }
  }
  return undefined;
}

async function readOrEmpty(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw err;
  }
}
