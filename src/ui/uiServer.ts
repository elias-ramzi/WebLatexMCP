import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { access, readdir, readFile, stat } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { forwardedRequestRefusal } from '../lib/loopbackHost.js';
import { sendStaticFile } from '../lib/staticFiles.js';
import { getServerVersion } from '../lib/version.js';
import { ProjectRegistry } from '../services/projectRegistry.js';
import { ChatError, type AgentState, type ChatManager, type ChatStreamEvent } from './chatEngine.js';
import { DEFAULT_AGENT } from './agents.js';
import { cleanCodeDir, orderedIds, UiInputError, type PaperMetaStore } from './paperMeta.js';
import type { CallOptions, ToolAnswer } from './daemonClient.js';
import { DEV_CHAT, type PageRev } from './devMode.js';
import type { BuildState, LiveStatus } from './liveMode.js';
import type { RemoteAccess } from './remoteAccess.js';
import { ApiKeyError, ApiKeyStore, isApiKeyId } from './apiKeyStore.js';
import { isViewerPath, ViewerProxy } from './viewerProxy.js';
import type { SaveRequest, SourceFiles } from './sourceFiles.js';
import { VoiceError, VoiceService } from './voice.js';
import { InteractiveSyncService } from './interactiveSync.js';
import { isSyncConflictMode, type SyncSettings } from '../lib/syncMode.js';

/**
 * The web UI's listener (`web-latex-mcp ui`): the page, its static files, and a JSON API under
 * `/api/*`. Its own loopback listener, apart from the daemon's (which refuses every browser
 * request), on the same model as cc-servers and the credential portal:
 *
 * - bound to `127.0.0.1` only; `Host` must be a loopback name, on any port (this one may be
 *   forwarded), and a non-GET request's `Origin` must be exactly that host
 *   (`forwardedRequestRefusal`) — DNS rebinding and other sites are refused;
 * - the page needs the token in its URL (`/?token=…`), and every `/api` call carries it in
 *   `X-WLM-Token`, compared in constant time; static files (no secret in them) need neither;
 * - the page runs under a nonce CSP; it may frame the viewer (a loopback page) and nothing else;
 * - `/p/*` and `/pdfjs/*` are the daemon's viewer, passed through (`ViewerProxy`).
 *
 * With `ui --remote`, the iPhone app's requests come in by a listener of their own
 * (`remoteAccess.ts`), which recognizes the phone; {@link UiServer.handleRemote} answers them, from
 * a list of calls shorter than the page's.
 *
 * Everything about projects goes through the daemon's own tools (`list_projects`,
 * `register_project`, `unregister_project`, `viewer`, `project_sync`, `push`, `compile`), so their guards
 * apply here as for any client.
 */

export interface UiBackend {
  call(name: string, args?: Record<string, unknown>, opts?: CallOptions): Promise<ToolAnswer>;
}

export interface UiServerOptions {
  token: string;
  /** Where `index.html`, `app.css` and `js/` are. */
  staticDir: string;
  backend: UiBackend;
  papers: PaperMetaStore;
  chats: ChatManager;
  /** The Source tab: reading, saving and compiling a paper's files. */
  sources?: SourceFiles;
  workspaceRoot: string;
  /** Which build the page belongs to: the page reloads itself when it changes (dev mode). */
  rev?: string;
  /** Dev mode (`ui --dev`): what the page shows of it. */
  dev?: UiDevState;
  /** `ui --remote`: the phones' listener, for the page to pair and remove them. */
  remote?: RemoteAccess;
  /** Voice mode service (Gemini Live WebRTC + Mistral Voxtral STT/TTS). */
  voice?: VoiceService;
  /** Encrypted server-side API key vault (Settings → API keys). */
  apiKeys?: ApiKeyStore;
}

/**
 * All a paired phone may call, beside the viewer's {@link REMOTE_VIEWER} paths. Not here on
 * purpose: adding or removing papers, groups and labels, the Source tab's files, the dev chat, and
 * `/api/remote`, so that a lost phone cannot pair another one.
 */
const REMOTE_API = new Set([
  'GET /api/state',
  'GET /api/chat',
  'POST /api/chat',
  'POST /api/answer',
  'POST /api/sync',
  'POST /api/comments/send',
]);

/** The PDF, its version and its comments; never the viewer's pages, which are for a browser. */
const REMOTE_VIEWER =
  /^(?:GET \/p\/[^/]+\/(?:pdf|version|comments)|POST \/p\/[^/]+\/comments(?:\/undo|\/[\w-]+\/(?:update|delete))?)$/;

export interface UiDevState {
  /** The checkout the dev chat works in; absent, the dev chat is off and `problem` says why. */
  repo?: string;
  problem?: string;
  /** Why the build running now is not the newest (the newest did not start). */
  error?: string;
  /** A new build waits for the chats to finish their turns. */
  pending: () => boolean;
  /** The page files on disk that open pages should show (`ui/js/reload.js` compares them). */
  page?: () => PageRev;
  /** Live mode: how the build on save went. */
  build?: () => BuildState | undefined;
  /** Live mode (`--live`): what the worktree the UI runs from holds that is not shipped. */
  live?: () => Promise<LiveStatus>;
}

const MAX_BODY = 1024 * 1024;
/** A save may carry both the text it started from and the new one (`read_file` stops at 2 MB). */
const MAX_FILE_BODY = 12 * 1024 * 1024;

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

/** Answered with its status and message, never as a 500. */
class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function tokenMatches(given: string | undefined | null, token: string): boolean {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(given, 'utf8');
  const b = Buffer.from(token, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The page's CSP: its own scripts (and the nonce'd early one), and the viewer in a frame. */
export function pageCsp(nonce: string): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "media-src 'self' blob: data:",
    "connect-src 'self'",
    'frame-src http://127.0.0.1:* http://localhost:*',
    // cc-servers may frame this page one day (it runs on loopback too); nothing else may.
    'frame-ancestors http://127.0.0.1:* http://localhost:*',
    "base-uri 'none'",
    "form-action 'none'",
    "object-src 'none'",
  ].join('; ');
}

interface PaperRow {
  id: string;
  title?: string;
  group?: string;
  codeDir?: string;
  labels: string[];
  mode: string;
  gitUrl?: string;
  branch?: string;
  tokenEnv?: string;
  username?: string;
  path?: string;
  rewriteMode?: string;
  rewriteModeSource?: string;
  envConfigured?: boolean;
  cloned: boolean;
  status: string;
  syncEnabled?: boolean;
  syncStatus?: string;
}

const PROJECTS_CACHE_TTL_MS = 15_000;
const SSE_KEEPALIVE_MS = 15_000;
const MAX_LISTED_DIRS = 300;

export class UiServer {
  private server: http.Server | undefined;
  private readonly streams = new Set<() => void>();
  private projectsCache: { at: number; rows: Array<Record<string, unknown>>; legacyWorkspaceRoot?: string } | undefined;
  private projectsInflight: Promise<Array<Record<string, unknown>>> | undefined;
  private projectsGen = 0;
  private readonly viewer = new ViewerProxy(async (paper) => {
    // Any paper will do to find the port: an old tab on a removed one must not keep it from the rest.
    const rows = await this.projects();
    const id = rows.some((r) => r.project === paper) ? paper : rows[0]?.project;
    return (await this.openViewer(await this.requirePaper(id))).url;
  });

  private readonly apiKeys: ApiKeyStore;
  private readonly voice: VoiceService;
  private readonly interactiveSync: InteractiveSyncService;

  constructor(private readonly opts: UiServerOptions) {
    this.apiKeys = opts.apiKeys ?? new ApiKeyStore();
    this.voice = opts.voice ?? new VoiceService({ apiKeys: this.apiKeys });
    this.interactiveSync = new InteractiveSyncService({
      workspaceRoot: opts.workspaceRoot,
      callTool: (tool, args) => opts.backend.call(tool, args),
      isLocalWorkRefusal: (text) => this.localWorkRefusal(text),
      isGitPaper: async (paper) => {
        if (paper === DEV_CHAT) return false;
        const rows = await this.projects();
        const row = rows.find((r) => r.project === paper);
        return Boolean(row && row.mode !== 'local');
      },
      onUpdated: async (paper, _action, autoCompile) => {
        this.invalidateProjects();
        if (autoCompile) await this.compileAfterUpdate(paper);
      },
      onConflictAsk: async (paper, conflictText) => {
        await this.askAgent(paper, 'pull', conflictText, syncConflictPrompt('ask', conflictText));
      },
      onConflictPropose: async (paper, conflictText) => {
        await this.askAgent(
          paper,
          'pull',
          conflictText,
          syncConflictPrompt('propose', conflictText),
        );
      },
      onConflictAuto: async (paper, conflictText) => {
        await this.askAgent(paper, 'pull', conflictText, syncConflictPrompt('auto', conflictText));
      },
    });
  }

  get port(): number {
    const a = this.server?.address();
    return typeof a === 'object' && a ? a.port : 0;
  }

  async start(port = 0): Promise<number> {
    const server = http.createServer((req, res) => {
      this.handle(req, res).catch((err: unknown) => {
        const status = err instanceof HttpError ? err.status : 500;
        const safeMsg = this.apiKeys.redact((err as Error).message);
        if (status === 500) {
          console.error(`[web-latex-mcp ui] ${this.apiKeys.redact((err as Error).stack ?? String(err))}`);
        }
        send(res, status, { error: safeMsg });
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.server = server;
    this.interactiveSync.start();
    return this.port;
  }

  async close(): Promise<void> {
    this.interactiveSync.stop();
    for (const cleanup of [...this.streams]) cleanup();
    this.voice.closeAll();
    const s = this.server;
    this.server = undefined;
    if (!s) return;
    s.closeAllConnections?.();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const refusal = forwardedRequestRefusal({
      method: req.method,
      host: req.headers.host,
      origin: req.headers.origin,
    });
    if (refusal) throw new HttpError(refusal.status, refusal.message);
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${this.port}`);
    if (url.pathname === '/' || url.pathname === '/index.html') {
      if (!tokenMatches(url.searchParams.get('token'), this.opts.token)) {
        throw new HttpError(
          401,
          'Open the full link printed when you started the app so it can verify your session.',
        );
      }
      await this.page(res);
      return;
    }
    if (isViewerPath(url.pathname)) {
      await this.viewer.handle(req, res, url);
      return;
    }
    if (url.pathname.startsWith('/static/')) {
      await this.staticFile(url.pathname.slice('/static/'.length), req, res);
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      const given = req.headers['x-wlm-token'];
      if (!tokenMatches(Array.isArray(given) ? given[0] : given, this.opts.token)) {
        throw new HttpError(401, 'Your session link expired or is missing. Please reopen the app link.');
      }
      if (req.method === 'GET' && url.pathname === '/api/chat/stream') {
        await this.streamChat(req, res, url);
        return;
      }
      const bodyLimit =
        url.pathname === '/api/file' || url.pathname === '/api/voice/mistral/transcribe'
          ? MAX_FILE_BODY
          : MAX_BODY;
      const body = req.method === 'POST' ? await readJson(req, bodyLimit, res) : {};
      send(res, 200, await this.api(req.method ?? 'GET', url, body));
      return;
    }
    throw new HttpError(404, 'Not found.');
  }

  /** Answer a paired phone. Its listener has checked its token; the calls it may make are here. */
  async handleRemote(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const route = `${req.method} ${url.pathname}`;
      if (REMOTE_VIEWER.test(route)) {
        await this.viewer.handle(req, res, url, true);
        return;
      }
      if (!REMOTE_API.has(route)) throw new HttpError(404, 'The app has no such call.');
      const body = req.method === 'POST' ? await readJson(req, MAX_BODY, res) : {};
      if (body.paper === DEV_CHAT || url.searchParams.get('paper') === DEV_CHAT) {
        throw new HttpError(404, 'The dev chat is on the computer only.');
      }
      if (route === 'GET /api/state') {
        const st = await this.state();
        const { version, papers, groups } = st;
        const agents = st.agents as Record<string, AgentState>;
        const computer = this.opts.remote?.computer;
        // `sdk` stays for the app's older builds: the default agent's state, under its old name.
        const def = agents[DEFAULT_AGENT] ?? agents.claude;
        send(res, 200, {
          version,
          ...(computer ? { computer } : {}),
          papers,
          groups,
          agents,
          sdk: def ? { ok: def.ok, ...(def.error ? { error: def.error } : {}) } : { ok: true },
        });
        return;
      }
      send(res, 200, await this.api(req.method ?? 'GET', url, body));
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      const safeMsg = this.apiKeys.redact((err as Error).message);
      if (status === 500) {
        console.error(`[web-latex-mcp ui] ${this.apiKeys.redact((err as Error).stack ?? String(err))}`);
      }
      send(res, status, { error: safeMsg });
    }
  }

  private async page(res: http.ServerResponse): Promise<void> {
    const nonce = randomBytes(16).toString('base64');
    const html = (await readFile(path.join(this.opts.staticDir, 'index.html'), 'utf8')).replaceAll(
      '__NONCE__',
      nonce,
    );
    res.writeHead(200, {
      'content-type': CONTENT_TYPES['.html'] as string,
      'cache-control': 'no-store',
      'content-security-policy': pageCsp(nonce),
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    });
    res.end(html);
  }

  private async staticFile(
    rel: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    // One plain relative path under the static dir: no `..`, no absolute, no backslash.
    if (!/^[\w-]+(\/[\w-]+)*(\.[\w-]+)*\.(css|js|svg|png|woff2|webmanifest)$/.test(rel) || rel.includes('..')) {
      throw new HttpError(404, 'Not found.');
    }
    // Kept by the browser (ETag, 304) and gzipped: over a tunnel, each open re-sent all of it.
    const sent = await sendStaticFile(req, res, path.join(this.opts.staticDir, ...rel.split('/')), {
      'content-type': CONTENT_TYPES[path.extname(rel)] ?? 'application/octet-stream',
      'x-content-type-options': 'nosniff',
    });
    if (!sent) throw new HttpError(404, 'Not found.');
  }

  private invalidateProjects(): void {
    this.projectsGen++;
    this.projectsCache = undefined;
    this.projectsInflight = undefined;
  }

  /** The registered projects (list_projects), kept 15 s: the page polls. */
  private async projects(fresh = false): Promise<Array<Record<string, unknown>>> {
    const c = this.projectsCache;
    if (!fresh && c && Date.now() - c.at < PROJECTS_CACHE_TTL_MS) return c.rows;
    if (!fresh && this.projectsInflight) return this.projectsInflight;
    const gen = this.projectsGen;
    const run = (async () => {
      const r = await this.opts.backend.call('list_projects');
      if (r.isError) throw new HttpError(502, r.text || 'Could not load your papers.');
      const rows = Array.isArray(r.structured?.projects)
        ? (r.structured.projects as Array<Record<string, unknown>>)
        : [];
      const legacyWorkspaceRoot =
        typeof r.structured?.legacyWorkspaceRoot === 'string'
          ? r.structured.legacyWorkspaceRoot
          : undefined;
      if (gen === this.projectsGen) {
        this.projectsCache = {
          at: Date.now(),
          rows,
          ...(legacyWorkspaceRoot ? { legacyWorkspaceRoot } : {}),
        };
      }
      return rows;
    })().finally(() => {
      if (this.projectsInflight === run) this.projectsInflight = undefined;
    });
    this.projectsInflight = run;
    return run;
  }

  /** A paper's folder, from list_projects: where its Claude works. */
  async paperDir(paper: string): Promise<string | undefined> {
    const row = (await this.projects()).find((p) => p.project === paper);
    return row && row.cloned === true && typeof row.path === 'string' ? row.path : undefined;
  }

  /** A paper's linked code/experiments repository, if configured in papers.json. */
  async paperCodeDir(paper: string): Promise<string | undefined> {
    const state = await this.opts.papers.read();
    return Object.hasOwn(state.papers, paper) ? state.papers[paper]?.codeDir : undefined;
  }

  private async requirePaper(value: unknown): Promise<string> {
    if (typeof value !== 'string' || !value) throw new HttpError(400, 'Name a paper.');
    if (value === DEV_CHAT) {
      if (!this.opts.dev?.repo) {
        throw new HttpError(404, this.opts.dev?.problem ?? 'The dev chat runs in dev mode only (ui --dev).');
      }
      return value;
    }
    let rows = await this.projects();
    if (!rows.some((p) => p.project === value)) rows = await this.projects(true);
    if (!rows.some((p) => p.project === value)) {
      throw new HttpError(404, 'There is no such paper (it may have been removed).');
    }
    return value;
  }

  private sources(): SourceFiles {
    if (!this.opts.sources) throw new HttpError(404, 'This UI has no editor.');
    return this.opts.sources;
  }

  private async requireSources(value: unknown): Promise<string> {
    const paper = await this.requirePaper(value);
    if (paper === DEV_CHAT) throw new HttpError(404, 'The dev chat has no sources here.');
    return paper;
  }

  /** The daemon's viewer on a paper, started if need be: where it is, and what it follows. */
  private async openViewer(
    paper: string,
  ): Promise<{ url: string; rootFile: unknown; rootSource: string | null }> {
    if (paper === DEV_CHAT) throw new HttpError(404, 'The dev chat has no paper to show.');
    const r = await this.opts.backend.call('viewer', { project: paper, target: 'vscode' });
    if (r.isError || typeof r.structured?.url !== 'string') {
      throw new HttpError(502, r.text || 'The viewer did not start.');
    }
    const rootSource =
      r.structured.rootSource === 'registered' || r.structured.rootSource === 'detected'
        ? r.structured.rootSource
        : null;
    return { url: r.structured.url, rootFile: r.structured.rootFile ?? null, rootSource };
  }

  /** List subdirectories for the in-app "Link code repo" folder explorer. */
  private async listDirs(
    rawPath: string | undefined,
    showHidden: boolean,
  ): Promise<{
    path: string;
    parent: string | null;
    home: string;
    isGit: boolean;
    dirs: Array<{ name: string; path: string; isGit: boolean }>;
    truncated: boolean;
  }> {
    const home = path.resolve(os.homedir());
    const target = rawPath && rawPath.trim() ? cleanCodeDir(rawPath) : home;
    let info;
    try {
      info = await stat(target);
    } catch {
      throw new HttpError(400, `That folder does not exist on this machine: ${target}`);
    }
    if (!info.isDirectory()) {
      throw new HttpError(400, `That path is not a directory: ${target}`);
    }
    const entries = await readdir(target, { withFileTypes: true }).catch((err: unknown) => {
      throw new HttpError(400, `Cannot open folder: ${(err as Error).message}`);
    });
    const candidates: string[] = [];
    for (const e of entries) {
      if (!showHidden && e.name.startsWith('.')) continue;
      if (e.isDirectory()) {
        candidates.push(e.name);
      } else if (e.isSymbolicLink()) {
        const st = await stat(path.join(target, e.name)).catch(() => undefined);
        if (st?.isDirectory()) candidates.push(e.name);
      }
    }
    candidates.sort((a, b) => a.localeCompare(b));
    const truncated = candidates.length > MAX_LISTED_DIRS;
    const shown = candidates.slice(0, MAX_LISTED_DIRS);
    const hasGit = async (dir: string): Promise<boolean> =>
      access(path.join(dir, '.git'))
        .then(() => true)
        .catch(() => false);
    const [isGit, dirs] = await Promise.all([
      hasGit(target),
      Promise.all(
        shown.map(async (name) => {
          const full = path.join(target, name);
          return { name, path: full, isGit: await hasGit(full) };
        }),
      ),
    ]);
    const parentRaw = path.dirname(target);
    return {
      path: target,
      parent: parentRaw !== target ? parentRaw : null,
      home,
      isGit,
      dirs,
      truncated,
    };
  }

  /** Persist a paper's active root file in `registry.json`, then report what the viewer follows. */
  private async setRootFile(
    paper: string,
    raw: unknown,
  ): Promise<{ path: string; rootFile: unknown; rootSource: string | null }> {
    if (paper === DEV_CHAT) throw new HttpError(404, 'The dev chat has no root file.');
    let nextRoot: string | undefined;
    if (raw === null) {
      nextRoot = undefined;
    } else if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (!trimmed) throw new HttpError(400, 'Choose a root .tex file (or pass null to auto-detect).');
      if (trimmed.length > 1024) throw new HttpError(400, 'The root file path is too long.');
      // eslint-disable-next-line no-control-regex
      if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
        throw new HttpError(400, 'The root file path holds a control character.');
      }
      nextRoot = trimmed;
    } else {
      throw new HttpError(400, 'rootFile must be a path string or null.');
    }
    try {
      await new ProjectRegistry(this.opts.workspaceRoot).setRootFile(paper, nextRoot);
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
    const v = await this.openViewer(paper);
    return { path: this.viewer.learn(v.url), rootFile: v.rootFile, rootSource: v.rootSource };
  }

  /** Stream incremental chat events (SSE) to avoid O(N²) polling of the live buffer. */
  private async streamChat(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
  ): Promise<void> {
    const paper = await this.requirePaper(url.searchParams.get('paper'));
    const rawOffset = Number(url.searchParams.get('offset') ?? 0);
    const offset = Number.isInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
    const epoch = url.searchParams.get('epoch') ?? undefined;

    let closed = false;
    let ready = false;
    let itemsDirty = false;
    let itemsInFlight = false;
    let stateDirty = false;
    let cursor = { offset, epoch };
    let keepAlive: NodeJS.Timeout | undefined;
    let unsub: (() => void) | undefined;

    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      if (keepAlive) clearInterval(keepAlive);
      keepAlive = undefined;
      unsub?.();
      unsub = undefined;
      this.streams.delete(cleanup);
      if (res.headersSent && !res.writableEnded) {
        try {
          res.end();
        } catch {
          // socket already gone
        }
      }
    };

    const writeEvent = (event: string, data: unknown): void => {
      if (closed || res.writableEnded || res.destroyed) return;
      try {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      } catch {
        cleanup();
      }
    };

    const flushItems = async (): Promise<void> => {
      if (itemsInFlight || closed) {
        itemsDirty = true;
        return;
      }
      itemsInFlight = true;
      try {
        do {
          itemsDirty = false;
          const next = await this.opts.chats.store.read(paper, cursor.offset, cursor.epoch);
          if (closed) return;
          cursor = { offset: next.next, epoch: next.epoch };
          if (next.restart || next.items.length > 0) {
            writeEvent('items', next);
          }
        } while (itemsDirty && !closed);
      } catch (err) {
        itemsDirty = true;
        if (!closed) {
          console.error(`[web-latex-mcp ui] stream items error: ${(err as Error).message}`);
        }
      } finally {
        itemsInFlight = false;
      }
    };

    const listener = (ev: ChatStreamEvent): void => {
      if (closed) return;
      if (!ready) {
        if (ev.type === 'items') itemsDirty = true;
        else if (ev.type === 'state') stateDirty = true;
        return;
      }
      if (ev.type === 'live-delta') writeEvent('live-delta', { delta: ev.delta });
      else if (ev.type === 'live-reset') writeEvent('live-reset', {});
      else if (ev.type === 'thinking-delta') writeEvent('thinking-delta', { delta: ev.delta });
      else if (ev.type === 'state') writeEvent('state', ev.snapshot);
      else if (ev.type === 'items') void flushItems();
    };

    this.streams.add(cleanup);
    req.on('aborted', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
    unsub = this.opts.chats.subscribe(paper, listener);

    let read;
    let snap;
    try {
      read = await this.opts.chats.store.read(paper, offset, epoch || undefined);
      snap = await this.opts.chats.snapshot(paper);
    } catch (err) {
      cleanup();
      throw err;
    }
    if (closed) {
      cleanup();
      return;
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      'x-accel-buffering': 'no',
      connection: 'keep-alive',
      'x-content-type-options': 'nosniff',
    });
    res.flushHeaders?.();

    // Sync live text right before flipping ready=true so no delta is duplicated or dropped.
    snap.live = this.opts.chats.live(paper);
    cursor = { offset: read.next, epoch: read.epoch };
    writeEvent('snapshot', { ...read, ...snap });
    if (closed) return;
    ready = true;

    keepAlive = setInterval(() => {
      if (closed || res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      try {
        res.write(': keepalive\n\n');
      } catch {
        cleanup();
      }
    }, SSE_KEEPALIVE_MS);
    keepAlive.unref?.();

    if (itemsDirty) void flushItems();
    if (stateDirty) this.opts.chats.notifyState(paper);
  }

  private async api(method: string, url: URL, body: Record<string, unknown>): Promise<unknown> {
    const route = `${method} ${url.pathname}`;
    try {
      switch (route) {
        case 'GET /api/state':
          return await this.state();
        // Each open page asks every second in dev mode: no call to the shared server here.
        case 'GET /api/rev':
          return {
            dev: Boolean(this.opts.dev),
            ...(this.opts.rev ? { rev: this.opts.rev } : {}),
            ...this.opts.dev?.page?.(),
          };
        case 'GET /api/chat': {
          const paper = await this.requirePaper(url.searchParams.get('paper'));
          const offset = Number(url.searchParams.get('offset') ?? 0);
          const epoch = url.searchParams.get('epoch') ?? undefined;
          const read = await this.opts.chats.store.read(
            paper,
            Number.isInteger(offset) ? offset : 0,
            epoch || undefined,
          );
          return { ...read, ...(await this.opts.chats.snapshot(paper)) };
        }
        case 'POST /api/chat': {
          const paper = await this.requirePaper(body.paper);
          const chats = this.opts.chats;
          if (body.reset === true) await chats.reset(paper);
          else if (body.interrupt === true) await chats.interrupt(paper);
          else if (body.compact === true) await chats.compact(paper);
          else if (body.queueOp === 'remove' && typeof body.uuid === 'string') {
            chats.removeQueued(paper, body.uuid);
          } else if (body.queueOp === 'edit' && typeof body.uuid === 'string' && typeof body.text === 'string') {
            chats.editQueued(paper, body.uuid, body.text);
          } else if (typeof body.text === 'string') {
            await chats.send(paper, body.text, body.viaVoice === true);
          } else if (typeof body.mode === 'string') await chats.setMode(paper, body.mode);
          else if (typeof body.agent === 'string') {
            await chats.setAgent(paper, body.agent);
            if (body.model !== undefined || body.effort !== undefined) {
              await chats.settings(paper, {
                ...(typeof body.model === 'string' ? { model: body.model } : {}),
                ...(typeof body.effort === 'string' ? { effort: body.effort } : {}),
              });
            }
          } else if (body.model !== undefined || body.effort !== undefined) {
            await chats.settings(paper, {
              ...(typeof body.model === 'string' ? { model: body.model } : {}),
              ...(typeof body.effort === 'string' ? { effort: body.effort } : {}),
            });
          } else {
            throw new HttpError(400, 'Nothing to do: send text, interrupt, compact, reset, mode, agent or settings.');
          }
          return { ok: true, ...(await chats.snapshot(paper)) };
        }
        case 'GET /api/chat/ask-full': {
          const paper = await this.requirePaper(url.searchParams.get('paper'));
          const id = url.searchParams.get('id') ?? '';
          const full = this.opts.chats.getAskFull(paper, id);
          if (!full) throw new HttpError(404, 'That request is no longer pending.');
          return { full };
        }
        case 'GET /api/chat/history': {
          const paper = await this.requirePaper(url.searchParams.get('paper'));
          return { archives: await this.opts.chats.store.listArchives(paper) };
        }
        case 'POST /api/chat/restore': {
          const paper = await this.requirePaper(body.paper);
          const stamp = typeof body.stamp === 'string' ? body.stamp : '';
          await this.opts.chats.store.restoreArchive(paper, stamp);
          this.opts.chats.notifyState(paper);
          return { ok: true };
        }
        case 'POST /api/answer': {
          const paper = await this.requirePaper(body.paper);
          if (typeof body.id !== 'string') throw new HttpError(400, 'Name the request.');
          const decision = body.decision;
          if (decision !== 'allow' && decision !== 'always' && decision !== 'deny') {
            throw new HttpError(400, 'decision must be allow, always or deny.');
          }
          let answers: Record<string, string> | undefined;
          if (body.answers !== undefined) {
            if (typeof body.answers !== 'object' || body.answers === null) {
              throw new HttpError(400, 'answers must map each question to its answer.');
            }
            answers = Object.create(null) as Record<string, string>;
            for (const [q, a] of Object.entries(body.answers as Record<string, unknown>)) {
              if (typeof a === 'string') answers[q] = a;
            }
          }
          await this.opts.chats.answer(paper, body.id, {
            decision,
            ...(typeof body.message === 'string' ? { message: body.message } : {}),
            ...(answers ? { answers } : {}),
            ...(typeof body.mode === 'string' ? { mode: body.mode } : {}),
          });
          return { ok: true };
        }
        case 'POST /api/papers':
          return await this.papersOp(body);
        case 'POST /api/register':
          return await this.register(body);
        case 'POST /api/unregister':
          return await this.unregister(await this.requirePaper(body.paper));
        case 'POST /api/sync':
          return await this.sync(await this.requirePaper(body.paper));
        case 'GET /api/sync-mode': {
          const paper = await this.requirePaper(url.searchParams.get('paper'));
          if (paper === DEV_CHAT) throw new HttpError(404, 'The dev chat has no sync settings.');
          return await this.interactiveSync.get(paper);
        }
        case 'POST /api/sync-mode': {
          const paper = await this.requirePaper(body.paper);
          if (paper === DEV_CHAT) throw new HttpError(404, 'The dev chat has no sync settings.');
          if (body.op === 'now') {
            return await this.interactiveSync.syncOne(paper, { manual: true });
          }
          if (body.op === 'dismiss') {
            return this.interactiveSync.dismiss(paper) ?? (await this.interactiveSync.get(paper));
          }
          if (body.op === 'ask' || body.op === 'propose' || body.op === 'auto') {
            const snap = await this.interactiveSync.get(paper);
            if (!snap.state.conflictText) {
              throw new HttpError(400, 'There are no overlapping edits to review right now.');
            }
            return await this.askAgent(
              paper,
              'pull',
              snap.state.conflictText,
              syncConflictPrompt(body.op, snap.state.conflictText),
            );
          }
          if (body.op === 'set') {
            const patch: Partial<SyncSettings> = {};
            if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
            if (body.intervalSec !== undefined) patch.intervalSec = Number(body.intervalSec);
            if (body.conflictMode !== undefined) {
              if (!isSyncConflictMode(body.conflictMode)) {
                throw new HttpError(400, 'Choose a valid option for overlapping edits.');
              }
              patch.conflictMode = body.conflictMode;
            }
            if (typeof body.autoCompile === 'boolean') patch.autoCompile = body.autoCompile;
            return await this.interactiveSync.setSettings(paper, patch);
          }
          throw new HttpError(400, 'Unknown sync-mode op.');
        }
        case 'POST /api/push':
          return await this.push(await this.requirePaper(body.paper));
        case 'GET /api/viewer': {
          const paper = await this.requirePaper(url.searchParams.get('paper'));
          const v = await this.openViewer(paper);
          return { path: this.viewer.learn(v.url), rootFile: v.rootFile, rootSource: v.rootSource };
        }
        case 'POST /api/root':
          return await this.setRootFile(await this.requirePaper(body.paper), body.rootFile);
        case 'POST /api/comments/send':
          return await this.sendComments(await this.requirePaper(body.paper), body.ids);
        case 'GET /api/remote':
          return this.opts.remote ? { on: true, ...this.opts.remote.status() } : { on: false };
        case 'POST /api/remote': {
          const remote = this.opts.remote;
          if (!remote) {
            throw new HttpError(
              400,
              'Phone pairing is turned off. Restart with phone access enabled (--remote) to pair a device.',
            );
          }
          if (body.op === 'pair') return remote.pairing();
          if (body.op === 'revoke-all') return { ok: true, removed: await remote.devices.revokeAll() };
          if (body.op !== 'remove') throw new HttpError(400, 'op must be pair, remove or revoke-all.');
          await remote.devices.remove(body.id);
          return { ok: true };
        }
        case 'GET /api/dirs':
          return await this.listDirs(
            url.searchParams.get('path') ?? undefined,
            url.searchParams.get('hidden') === '1',
          );
        case 'GET /api/files': {
          const paper = await this.requireSources(url.searchParams.get('paper'));
          const filter = url.searchParams.get('filter');
          if (filter === 'roots') return await this.sources().listRoots(paper);
          return await this.sources().list(paper, filter === 'tex' ? 'tex' : 'all');
        }
        // An open file is asked after every couple of seconds, with the revision the page has.
        case 'GET /api/file':
          return await this.sources().read(
            await this.requireSources(url.searchParams.get('paper')),
            requirePath(url.searchParams.get('path')),
            url.searchParams.get('rev') ?? undefined,
          );
        case 'POST /api/file':
          return await this.sources().save(
            await this.requireSources(body.paper),
            saveRequest(body),
          );
        case 'POST /api/compile':
          return await this.sources().compile(await this.requireSources(body.paper));
        case 'GET /api/git':
          return await this.gitStatus(
            await this.requireSources(url.searchParams.get('paper')),
            url.searchParams.get('diff') === '1',
            url.searchParams.get('path') ?? undefined,
          );
        case 'POST /api/git':
          return await this.gitOp(await this.requireSources(body.paper), body);
        case 'POST /api/search':
          return await this.searchSources(await this.requireSources(body.paper), body);
        case 'GET /api/references':
          return await this.getReferences(await this.requireSources(url.searchParams.get('paper')));
        case 'POST /api/references/search':
          return await this.searchReferences(await this.requireSources(body.paper), body);
        case 'POST /api/references/add':
          return await this.addReference(await this.requireSources(body.paper), body);
        case 'GET /api/project-settings':
          return await this.getProjectSettings(await this.requireSources(url.searchParams.get('paper')));
        case 'POST /api/project-settings':
          return await this.setProjectSettings(await this.requireSources(body.paper), body);
        case 'GET /api/commands':
          return { commands: await this.opts.chats.commands() };
        case 'GET /api/doctor':
          return await this.doctorReport();
        case 'POST /api/credentials':
          return await this.saveCredential(body);
        case 'GET /api/keys':
          await this.apiKeys.load();
          return this.apiKeys.status();
        case 'POST /api/keys':
          return await this.keysOp(body);
        case 'GET /api/voice':
          return this.voice.state();
        case 'POST /api/voice/session':
          return await this.startVoiceSession(body);
        case 'POST /api/voice/webrtc': {
          const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
          const offerSdp = typeof body.offerSdp === 'string' ? body.offerSdp : '';
          if (!sessionId || !offerSdp) {
            throw new HttpError(400, 'sessionId and offerSdp are required.');
          }
          return await this.voice.exchangeGeminiWebrtc(sessionId, offerSdp);
        }
        case 'POST /api/voice/close': {
          const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
          if (sessionId) await this.voice.closeGeminiSession(sessionId);
          return { ok: true };
        }
        case 'POST /api/voice/mistral/transcribe':
          return await this.voice.transcribeMistral({
            audioBase64: typeof body.audioBase64 === 'string' ? body.audioBase64 : '',
            ...(typeof body.mimeType === 'string' ? { mimeType: body.mimeType } : {}),
            ...(typeof body.language === 'string' ? { language: body.language } : {}),
          });
        case 'POST /api/voice/mistral/speak':
          return await this.voice.speakMistral({
            text: typeof body.text === 'string' ? body.text : '',
            ...(typeof body.voiceId === 'string' ? { voiceId: body.voiceId } : {}),
          });
        default:
          throw new HttpError(404, `No such call: ${route}`);
      }
    } catch (err) {
      if (err instanceof VoiceError || err instanceof ApiKeyError) {
        throw new HttpError(err.status, err.message);
      }
      if (err instanceof UiInputError || err instanceof ChatError) {
        throw new HttpError(400, err.message);
      }
      throw err;
    }
  }

  /**
   * Send the paper's Claude some comments of the PDF, for the app. As on the page
   * (`sendComments` in `ui/js/viewer.js`), the caller names them and the message is worded from the
   * comments themselves, by the page's own file: one wording for both.
   */
  private async sendComments(paper: string, ids: unknown): Promise<unknown> {
    if (paper === DEV_CHAT) throw new HttpError(404, 'The dev chat has no PDF.');
    const file = path.join(this.opts.staticDir, 'js', 'comments.js');
    const words = (await import(pathToFileURL(file).href)) as {
      pickComments(list: unknown, ids: unknown): Array<{ id: string }>;
      commentsMessage(comments: Array<{ id: string }>, doc: string | null): string;
    };
    const list = await this.viewer
      .readJson(paper, `/p/${encodeURIComponent(paper)}/comments`)
      .catch((err: unknown) => {
        throw new HttpError(502, `The comments could not be read: ${(err as Error).message}`);
      });
    const picked = words.pickComments(list, ids);
    if (picked.length === 0) throw new HttpError(400, 'Those comments are no longer open.');
    await this.opts.chats.send(paper, words.commentsMessage(picked, null));
    return { ok: true, ids: picked.map((c) => c.id) };
  }

  private async keysOp(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const op = body.op;
    if (!isApiKeyId(body.id)) {
      throw new HttpError(400, 'Choose a supported API key provider (gemini or mistral).');
    }
    if (op === 'set') {
      const value = typeof body.value === 'string' ? body.value : '';
      const key = await this.apiKeys.set(body.id, value);
      await this.opts.chats.agentsState(true).catch(() => undefined);
      return { ok: true, key, status: this.apiKeys.status(), voice: this.voice.state() };
    }
    if (op === 'delete') {
      const key = await this.apiKeys.delete(body.id);
      await this.opts.chats.agentsState(true).catch(() => undefined);
      return { ok: true, key, status: this.apiKeys.status(), voice: this.voice.state() };
    }
    throw new HttpError(400, 'op must be set or delete.');
  }

  private async startVoiceSession(body: Record<string, unknown>): Promise<unknown> {
    const paper = await this.requirePaper(body.paper);
    const provider = typeof body.provider === 'string' ? body.provider : 'gemini';
    if (provider !== 'gemini') {
      throw new HttpError(400, `Unsupported WebRTC voice session provider: ${provider}.`);
    }
    const [chatRead, meta, snap, agents] = await Promise.all([
      this.opts.chats.store.read(paper, 0),
      this.opts.papers.read(),
      this.opts.chats.snapshot(paper),
      this.opts.chats.agentsState(),
    ]);
    const paperTitle = Object.hasOwn(meta.papers, paper) ? meta.papers[paper]?.title : undefined;
    const agentLabel = agents[snap.agent]?.label ?? snap.agent;
    const editorContext =
      typeof body.editorContext === 'object' && body.editorContext !== null
        ? (body.editorContext as { rootFile?: string; openFile?: string; compileErrors?: string[] })
        : undefined;
    return await this.voice.createGeminiSession({
      paper,
      ...(paperTitle ? { paperTitle } : {}),
      agentLabel,
      ...(typeof body.voice === 'string' ? { voice: body.voice } : {}),
      ...(typeof body.language === 'string' ? { language: body.language } : {}),
      ...(editorContext ? { editorContext } : {}),
      history: chatRead.items,
    });
  }

  private async doctorReport(): Promise<Record<string, unknown>> {
    const [r, agents] = await Promise.all([
      this.opts.backend.call('doctor', {}),
      this.opts.chats.agentsState(true),
    ]);
    if (r.isError) throw new HttpError(502, r.text || 'Could not check your setup.');
    return { ...(r.structured ?? {}), text: r.text, agents, voice: this.voice.state() };
  }

  private async saveCredential(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const host = typeof body.host === 'string' ? body.host.trim() : '';
    const token = typeof body.token === 'string' ? body.token.trim() : '';
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    if (!host) throw new HttpError(400, 'Choose Overleaf or GitHub (or enter a server address).');
    if (!token) throw new HttpError(400, "Paste your access token to save it in your computer's keychain.");
    const r = await this.opts.backend.call('set_credential', {
      host,
      token,
      ...(username ? { username } : {}),
      confirm: true,
    });
    if (r.isError) throw new HttpError(400, r.text || 'Could not save your sign-in details.');
    const s = r.structured ?? {};
    return {
      ok: true,
      host: typeof s.host === 'string' ? s.host : host,
      username: typeof s.username === 'string' ? s.username : username || 'git',
      persisted: Boolean(s.persisted),
      message: r.text,
    };
  }

  private async state(): Promise<{ papers: PaperRow[] } & Record<string, unknown>> {
    const [rows, meta, agents] = await Promise.all([
      this.projects(),
      this.opts.papers.read(),
      this.opts.chats.agentsState(),
    ]);
    const byId = new Map(rows.map((r) => [String(r.project), r]));
    const papers: PaperRow[] = orderedIds([...byId.keys()], meta.order).map((id) => {
      const r = byId.get(id) as Record<string, unknown>;
      const m = Object.hasOwn(meta.papers, id) ? meta.papers[id] : undefined;
      const syncSummary = this.interactiveSync.summary(id);
      return {
        id,
        ...(m?.title ? { title: m.title } : {}),
        ...(m?.group ? { group: m.group } : {}),
        ...(m?.codeDir ? { codeDir: m.codeDir } : {}),
        labels: m?.labels ?? [],
        mode: String(r.mode ?? 'git'),
        ...(typeof r.gitUrl === 'string' ? { gitUrl: r.gitUrl } : {}),
        ...(typeof r.branch === 'string' ? { branch: r.branch } : {}),
        ...(typeof r.tokenEnv === 'string' ? { tokenEnv: r.tokenEnv } : {}),
        ...(typeof r.username === 'string' ? { username: r.username } : {}),
        ...(typeof r.path === 'string' ? { path: r.path } : {}),
        ...(typeof r.rewriteMode === 'string' ? { rewriteMode: r.rewriteMode } : {}),
        ...(typeof r.rewriteModeSource === 'string' ? { rewriteModeSource: r.rewriteModeSource } : {}),
        ...(typeof r.envConfigured === 'boolean' ? { envConfigured: r.envConfigured } : {}),
        cloned: r.cloned === true,
        status: this.opts.chats.status(id),
        ...(syncSummary
          ? {
              syncEnabled: syncSummary.enabled,
              syncStatus: syncSummary.status,
            }
          : {}),
      };
    });
    const labels = [...new Set(papers.flatMap((p) => p.labels))].sort((a, b) => a.localeCompare(b));
    const dev = this.opts.dev;
    const build = dev?.build?.();
    return {
      version: getServerVersion(),
      ...(this.opts.rev ? { rev: this.opts.rev } : {}),
      dev: dev
        ? {
            chat: Boolean(dev.repo),
            ...(dev.repo ? { repo: dev.repo } : {}),
            ...(dev.problem ? { problem: dev.problem } : {}),
            ...(dev.error ? { error: dev.error } : {}),
            pending: dev.pending(),
            status: dev.repo ? this.opts.chats.status(DEV_CHAT) : 'off',
            ...(dev.live ? { live: await dev.live() } : {}),
            ...(build ? { build } : {}),
          }
        : null,
      workspace: this.opts.workspaceRoot,
      ...(this.projectsCache?.legacyWorkspaceRoot
        ? { legacyWorkspaceRoot: this.projectsCache.legacyWorkspaceRoot }
        : {}),
      papers,
      groups: meta.groups,
      labels,
      agents,
      voice: this.voice.state(),
    };
  }

  private async papersOp(body: Record<string, unknown>): Promise<unknown> {
    const store = this.opts.papers;
    switch (body.op) {
      case 'set': {
        const paper = await this.requirePaper(body.paper);
        let codeDir: string | null | undefined;
        let prevCodeDir: string | undefined;
        if (body.codeDir !== undefined) {
          const currentState = await store.read();
          prevCodeDir = Object.hasOwn(currentState.papers, paper)
            ? currentState.papers[paper]?.codeDir
            : undefined;
          if (body.codeDir === null || body.codeDir === '') {
            codeDir = null;
          } else {
            const normalized = cleanCodeDir(body.codeDir);
            let info;
            try {
              info = await stat(normalized);
            } catch {
              throw new HttpError(400, `That folder does not exist on this machine: ${normalized}`);
            }
            if (!info.isDirectory()) {
              throw new HttpError(400, `That path is not a directory: ${normalized}`);
            }
            codeDir = normalized;
          }
        }
        const updated = await store.setPaper(paper, {
          ...(body.title !== undefined ? { title: body.title as string | null } : {}),
          ...(body.group !== undefined ? { group: body.group as string | null } : {}),
          ...(codeDir !== undefined ? { codeDir } : {}),
          ...(body.labels !== undefined ? { labels: body.labels } : {}),
        });
        if (codeDir !== undefined && prevCodeDir !== updated.codeDir) {
          this.opts.chats.codeDirChanged(paper);
        }
        return { paper: updated };
      }
      case 'group-add':
        return { group: await store.addGroup(body.name) };
      case 'group-rename':
        await store.renameGroup(String(body.id), body.name);
        return { ok: true };
      case 'group-delete':
        await store.deleteGroup(String(body.id));
        return { ok: true };
      case 'order':
        if (body.groups !== undefined) await store.orderGroups(body.groups);
        if (body.papers !== undefined) await store.orderPapers(body.papers);
        return { ok: true };
      default:
        throw new HttpError(400, 'Unknown op.');
    }
  }

  /**
   * The paper's "Pull" button: clone or fast-forward when possible, and use the guarded rebase
   * for diverged commits. If local work blocks the sync, ask the paper's agent to finish it.
   * A successful update is compiled so its PDF is current.
   */
  private async sync(paper: string): Promise<unknown> {
    if (paper === DEV_CHAT) throw new HttpError(404, 'The dev chat has no paper to pull.');
    let r = await this.opts.backend.call('project_sync', { project: paper });
    if (!r.isError && r.structured?.action === 'diverged') {
      r = await this.opts.backend.call('project_sync', { project: paper, mode: 'rebase' });
    }
    this.invalidateProjects();
    const action = typeof r.structured?.action === 'string' ? r.structured.action : null;
    if (r.isError && !this.localWorkRefusal(r.text)) {
      throw new HttpError(400, r.text || 'Could not sync with Overleaf.');
    }
    if (r.isError || action === 'conflict' || action === 'diverged') {
      return this.askAgent(
        paper,
        'pull',
        r.text,
        'Please pull the latest remote changes into this paper and recompile the PDF. ' +
          'The automatic pull was blocked because local work needs to be reconciled. ' +
          'Inspect status and use project_sync with mode "rebase", preserving all local edits ' +
          "and respecting other sessions' ownership. Keep the result local. " +
          'Ask me if a conflict cannot be resolved safely with the available tools.',
      );
    }
    const compiled =
      action === 'pulled' || action === 'cloned' || action === 'rebased'
        ? await this.compileAfterUpdate(paper)
        : { compiled: null };
    return { action, text: r.text, ...compiled };
  }

  /** Push existing commits with the tool's normal rebase and live-peer guards.
   * The agent can review and commit intended local work when those guards refuse a push.
   */
  private async push(paper: string): Promise<unknown> {
    if (paper === DEV_CHAT) throw new HttpError(404, 'The dev chat has no paper to push.');
    const r = await this.opts.backend.call(
      'push',
      { project: paper, confirm: true },
      { retry: false },
    );
    this.invalidateProjects();
    const action = r.structured?.status;
    if (r.isError && !this.localWorkRefusal(r.text)) {
      throw new HttpError(400, r.text || 'Could not upload changes.');
    }
    if (r.isError || action === 'conflict' || action === 'remote-moved') {
      return this.askAgent(
        paper,
        'push',
        r.text,
        "Please push this paper's intended local changes to its configured remote. " +
          'The automatic push was blocked because local work or remote changes need attention. ' +
          'Inspect status and diff, commit only the intended paper edits with an appropriate message, ' +
          'and use the guarded push tool with confirm=true and no commit message. ' +
          "Preserve all local work and respect other sessions' ownership. " +
          'Recompile the PDF once the push succeeds. ' +
          'Ask me if a conflict or ownership issue cannot be resolved safely.',
      );
    }
    if (action !== 'pushed' && action !== 'nothing-to-push') {
      throw new HttpError(502, r.text || 'The push did not return a result.');
    }
    const text =
      r.text ||
      (typeof r.structured?.summary === 'string' ? r.structured.summary : 'Push completed.');
    // A push may have brought upstream edits into the clone, including when all our
    // commits were already upstream. Refresh the PDF after the successful operation.
    return { action, text, ...(await this.compileAfterUpdate(paper)) };
  }

  /** Known local-work refusals from the pull/rebase and push tools. */
  private localWorkRefusal(text: string): boolean {
    return [
      'The pull was refused; nothing changed',
      'The rebase a push needs was aborted. Nothing was pushed',
      'Uncommitted changes to tracked file(s):',
      "Uncommitted changes in the shared clone are not this session's:",
    ].some((prefix) => text.startsWith(prefix));
  }

  private async askAgent(
    paper: string,
    operation: 'pull' | 'push',
    blockedText: string,
    request: string,
  ): Promise<unknown> {
    try {
      await this.opts.chats.send(paper, request);
    } catch (err) {
      const reason =
        blockedText.split('\n')[0]?.slice(0, 300) || `The automatic ${operation} was blocked.`;
      throw new HttpError(
        400,
        `${reason}\nCould not ask the agent to ${operation}: ${(err as Error).message}`,
      );
    }
    return {
      action: 'asked-agent',
      text: `Asked the agent to complete the ${operation}.`,
      compiled: null,
    };
  }

  private async compileAfterUpdate(
    paper: string,
  ): Promise<{ compiled: boolean; compileText?: string }> {
    const c = await this.opts.backend.call('compile', { project: paper }).catch((err: unknown) => ({
      structured: undefined,
      text: err instanceof Error ? err.message : String(err),
      isError: true,
    }));
    const compiled = !c.isError && c.structured?.success === true;
    return {
      compiled,
      ...(!compiled
        ? { compileText: c.text.split('\n')[0]?.slice(0, 300) || 'The compile failed.' }
        : {}),
    };
  }

  private async register(body: Record<string, unknown>): Promise<unknown> {
    const args: Record<string, unknown> = {};
    for (const k of ['project', 'gitUrl', 'path', 'rootFile', 'branch']) {
      if (typeof body[k] === 'string' && (body[k] as string).trim()) {
        args[k] = (body[k] as string).trim();
      }
    }
    if (typeof args.gitUrl === 'string') {
      const cmd = parseCloneCommand(args.gitUrl);
      args.gitUrl = cmd.url;
      if (cmd.branch && !args.branch) args.branch = cmd.branch;
      if (/\s/.test(cmd.url)) {
        throw new HttpError(400, "That Overleaf or GitHub link shouldn't contain spaces.");
      }
    }
    if (!args.gitUrl && !args.path) {
      throw new HttpError(400, 'Paste an Overleaf/GitHub link or choose a folder on your computer.');
    }
    if (!args.project) {
      const name = defaultPaperName(
        args.gitUrl as string | undefined,
        args.path as string | undefined,
      );
      if (!name) throw new HttpError(400, 'Give the paper a name.');
      args.project = name;
    }
    const r = await this.opts.backend.call('register_project', args);
    this.invalidateProjects();
    if (r.isError) throw new HttpError(400, r.text || 'Could not add this paper.');
    return { ok: true, text: r.text, project: r.structured?.project ?? args.project ?? null };
  }

  /** The ⋯ menu's Remove: unregister_project, which forgets the paper and deletes no file. */
  private async unregister(paper: string): Promise<unknown> {
    const r = await this.opts.backend.call('unregister_project', { project: paper });
    this.invalidateProjects();
    if (r.isError) throw new HttpError(400, r.text || 'Could not remove this paper.');
    return { ok: true, text: r.text };
  }

  private async gitStatus(paper: string, wantDiff: boolean, filePath?: string): Promise<unknown> {
    if (wantDiff) {
      const args: Record<string, unknown> = { project: paper };
      if (filePath) args.paths = [filePath];
      const d = await this.opts.backend.call('diff', args);
      if (d.isError) throw new HttpError(400, d.text || 'Could not show changes.');
      return { diff: d.text || '' };
    }
    const [st, sh] = await Promise.all([
      this.opts.backend.call('status', { project: paper }),
      this.opts.backend.call('list_shelves', { project: paper }).catch(() => ({
        isError: true,
        text: '',
        structured: undefined,
      })),
    ]);
    if (st.isError) throw new HttpError(400, st.text || 'Could not check your changes.');
    const s = (st.structured ?? {}) as Record<string, unknown>;
    const files: Array<{ path: string; scope: string; conflict: boolean; stat?: string }> = [];
    const seen = new Set<string>();
    const addList = (arr: unknown, scope: string, conflict = false): void => {
      if (!Array.isArray(arr)) return;
      for (const item of arr) {
        const p =
          typeof item === 'string'
            ? item
            : typeof item === 'object' && item !== null && typeof (item as Record<string, unknown>).path === 'string'
              ? String((item as Record<string, unknown>).path)
              : '';
        if (!p || seen.has(`${scope}:${p}`)) continue;
        seen.add(`${scope}:${p}`);
        files.push({ path: p, scope, conflict });
      }
    };
    addList(s.conflictedChanges, 'conflict', true);
    addList(s.sessionChanges, 'yours');
    addList(s.otherChanges, 'peer');
    addList(s.externalChanges, 'external');
    addList(s.untracked, 'untracked');
    const activeSessions = Array.isArray(s.activeSessions) ? s.activeSessions : [];
    const sessions = activeSessions.map((x) => {
      const rec = x as Record<string, unknown>;
      return {
        ...rec,
        ...(typeof rec.id !== 'string' && typeof rec.session === 'string'
          ? { id: rec.session }
          : {}),
        live: rec.live !== false,
      };
    });
    const shelvesRaw = !sh.isError && sh.structured && Array.isArray(sh.structured.shelves)
      ? sh.structured.shelves
      : [];
    const ahead = typeof s.ahead === 'number' ? s.ahead : 0;
    const behind = typeof s.behind === 'number' ? s.behind : 0;
    const conflictCount = Array.isArray(s.conflictedChanges) ? s.conflictedChanges.length : 0;
    return {
      branch: typeof s.branch === 'string' ? s.branch : undefined,
      ahead,
      behind,
      clean: files.length === 0,
      changedCount: files.length,
      conflictCount,
      livePeers: sessions.filter((x) => x.live).length,
      files,
      sessions,
      shelves: shelvesRaw,
      statusText: st.text || '',
    };
  }

  private async gitOp(paper: string, body: Record<string, unknown>): Promise<unknown> {
    const op = typeof body.op === 'string' ? body.op : '';
    let r: ToolAnswer;
    if (op === 'commit') {
      const msg = typeof body.message === 'string' ? body.message.trim() : '';
      if (!msg) throw new HttpError(400, 'Add a short note describing your changes.');
      r = await this.opts.backend.call('commit', { project: paper, message: msg });
    } else if (op === 'shelve') {
      let paths = Array.isArray(body.paths)
        ? body.paths.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        : [];
      if (!paths.length) {
        const st = await this.opts.backend.call('status', { project: paper });
        if (st.isError) throw new HttpError(400, st.text || 'Could not check your changes.');
        const s = (st.structured ?? {}) as Record<string, unknown>;
        const unstaged = Array.isArray(s.unstaged) ? s.unstaged.filter((x): x is string => typeof x === 'string') : [];
        const untracked = Array.isArray(s.untracked) ? s.untracked.filter((x): x is string => typeof x === 'string') : [];
        paths = [...new Set([...unstaged, ...untracked])];
      }
      if (!paths.length) {
        throw new HttpError(400, 'There are no unstaged or untracked changes to set aside.');
      }
      const args: Record<string, unknown> = { project: paper, paths };
      if (typeof body.label === 'string' && body.label.trim()) args.label = body.label.trim();
      r = await this.opts.backend.call('shelve', args);
    } else if (op === 'unshelve') {
      const shelfId =
        typeof body.shelf === 'string' && body.shelf
          ? body.shelf
          : typeof body.id === 'string'
            ? body.id
            : '';
      if (!shelfId) throw new HttpError(400, 'Choose a saved draft to restore.');
      r = await this.opts.backend.call('unshelve', { project: paper, id: shelfId });
    } else if (op === 'discard') {
      const args: Record<string, unknown> = { project: paper, confirm: true };
      if (Array.isArray(body.paths)) args.paths = body.paths.filter((x) => typeof x === 'string');
      r = await this.opts.backend.call('discard', args);
    } else {
      throw new HttpError(400, `Unsupported history action: ${op}`);
    }
    this.invalidateProjects();
    const opFail = new Map<string, string>([
      ['commit', 'Could not save this version.'],
      ['shelve', 'Could not save this draft aside.'],
      ['unshelve', 'Could not restore this draft.'],
      ['discard', 'Could not undo these changes.'],
    ]);
    const opDone = new Map<string, string>([
      ['commit', 'Saved version.'],
      ['shelve', 'Draft set aside.'],
      ['unshelve', 'Draft restored.'],
      ['discard', 'Changes undone.'],
    ]);
    if (r.isError) throw new HttpError(400, r.text || opFail.get(op) || 'Could not update paper history.');
    return { ok: true, text: r.text || opDone.get(op) || 'Done.' };
  }

  private async searchSources(paper: string, body: Record<string, unknown>): Promise<unknown> {
    const query = typeof body.query === 'string' ? body.query : '';
    if (!query.trim()) throw new HttpError(400, 'Enter a search query.');
    const r = await this.opts.backend.call('search_files', {
      project: paper,
      pattern: query,
      ...(body.regex === true ? { regex: true } : {}),
      caseInsensitive: body.caseSensitive !== true,
      ...(body.excludeComments === true ? { excludeComments: true } : {}),
    });
    if (r.isError) throw new HttpError(400, r.text || 'Could not search files.');
    const s = (r.structured ?? {}) as Record<string, unknown>;
    return {
      matches: Array.isArray(s.matches) ? s.matches : [],
      commentMatches: typeof s.commentMatches === 'number' ? s.commentMatches : 0,
      text: r.text || '',
    };
  }

  private async getReferences(paper: string): Promise<unknown> {
    const [list, check] = await Promise.all([
      this.opts.backend.call('list_references', { project: paper }),
      this.opts.backend.call('check_citations', { project: paper }).catch(() => ({
        isError: true,
        text: '',
        structured: undefined,
      })),
    ]);
    if (list.isError) throw new HttpError(400, list.text || 'Could not load references.');
    const ls = (list.structured ?? {}) as Record<string, unknown>;
    const entries = Array.isArray(ls.entries) ? ls.entries : [];
    const cs = (!check.isError && check.structured ? check.structured : {}) as Record<string, unknown>;
    const extractKeys = (arr: unknown): string[] =>
      Array.isArray(arr)
        ? arr
            .map((item) =>
              typeof item === 'string'
                ? item
                : item &&
                    typeof item === 'object' &&
                    typeof (item as Record<string, unknown>).key === 'string'
                  ? String((item as Record<string, unknown>).key)
                  : '',
            )
            .filter(Boolean)
        : [];
    return {
      entries,
      health: {
        missing: extractKeys(cs.undefinedCitations),
        unused: extractKeys(cs.uncitedEntries),
        duplicates: extractKeys(cs.duplicateKeys),
        incomplete: Array.isArray(cs.incompleteEntries) ? cs.incompleteEntries : [],
        raw: check.text || '',
      },
    };
  }

  private async searchReferences(paper: string, body: Record<string, unknown>): Promise<unknown> {
    const query = typeof body.query === 'string' ? body.query.trim() : '';
    if (!query) throw new HttpError(400, 'Enter a search query.');
    const source = body.source === 'arxiv' ? 'arxiv' : 'papers';
    const tool = source === 'arxiv' ? 'search_arxiv' : 'search_references';
    const r = await this.opts.backend.call(tool, { query, maxResults: 10 });
    if (r.isError) throw new HttpError(400, r.text || 'Could not search references.');
    const s = (r.structured ?? {}) as Record<string, unknown>;
    const results = Array.isArray(s.results) ? s.results : [];
    return { results, text: r.text || '' };
  }

  private async addReference(paper: string, body: Record<string, unknown>): Promise<unknown> {
    const rawKey = typeof body.key === 'string' ? body.key.trim() : '';
    const rawDoi = typeof body.doi === 'string' ? body.doi.trim() : '';
    const key = rawKey || rawDoi;
    if (!key) {
      throw new HttpError(
        400,
        body.arxivId
          ? 'This arXiv entry has no DOI or record key. Search Papers to add verified BibTeX.'
          : 'Provide a reference key or DOI.',
      );
    }
    const args: Record<string, unknown> = { project: paper, key };
    if (typeof body.bibFile === 'string' && body.bibFile.trim()) {
      args.bibFile = body.bibFile.trim();
    }
    const r = await this.opts.backend.call('add_citation', args);
    if (r.isError) throw new HttpError(400, r.text || 'Could not add citation.');
    const s = (r.structured ?? {}) as Record<string, unknown>;
    return {
      ok: true,
      ...(typeof s.key === 'string' ? { key: s.key } : {}),
      text: r.text || 'Citation added.',
    };
  }

  private async getProjectSettings(paper: string): Promise<unknown> {
    const [rows, compileRes] = await Promise.all([
      this.projects(true),
      this.opts.backend.call('set_compile_defaults', { project: paper }).catch(() => ({
        isError: true,
        text: '',
        structured: undefined,
      })),
    ]);
    const row = rows.find((p) => p.project === paper) ?? {};
    const compileDefaults =
      !compileRes.isError &&
      compileRes.structured?.defaults &&
      typeof compileRes.structured.defaults === 'object'
        ? compileRes.structured.defaults
        : undefined;
    return {
      rewriteMode: typeof row.rewriteMode === 'string' ? row.rewriteMode : 'off',
      rewriteModeSource: typeof row.rewriteModeSource === 'string' ? row.rewriteModeSource : undefined,
      compileDefaults,
      branch: typeof row.branch === 'string' ? row.branch : undefined,
      tokenEnv: typeof row.tokenEnv === 'string' ? row.tokenEnv : undefined,
      username: typeof row.username === 'string' ? row.username : undefined,
      mode: String(row.mode ?? 'git'),
      gitUrl: typeof row.gitUrl === 'string' ? row.gitUrl : undefined,
      path: typeof row.path === 'string' ? row.path : undefined,
      envConfigured: row.envConfigured === true,
    };
  }

  private async setProjectSettings(paper: string, body: Record<string, unknown>): Promise<unknown> {
    const ops: Array<Promise<ToolAnswer>> = [];
    if (typeof body.rewriteMode === 'string' && body.rewriteMode) {
      ops.push(
        this.opts.backend.call('set_rewrite_mode', {
          project: paper,
          mode: body.rewriteMode,
        }),
      );
    }
    if (body.compiler !== undefined || body.engine !== undefined || body.timeoutSec !== undefined) {
      const currentRes = await this.opts.backend
        .call('set_compile_defaults', { project: paper })
        .catch(() => ({ isError: true, text: '', structured: undefined }));
      const current =
        !currentRes.isError &&
        currentRes.structured?.defaults &&
        typeof currentRes.structured.defaults === 'object'
          ? ({ ...(currentRes.structured.defaults as Record<string, unknown>) } as Record<
              string,
              unknown
            >)
          : {};
      const next: Record<string, unknown> = {};
      if (current.warningsFilter !== undefined) next.warningsFilter = current.warningsFilter;

      const assignString = (field: 'compiler' | 'engine'): void => {
        if (body[field] === undefined) {
          if (current[field] !== undefined) next[field] = current[field];
        } else if (typeof body[field] === 'string' && (body[field] as string).trim()) {
          next[field] = (body[field] as string).trim();
        }
      };
      assignString('compiler');
      assignString('engine');

      if (body.timeoutSec === undefined) {
        if (current.timeoutSec !== undefined) next.timeoutSec = current.timeoutSec;
      } else if (body.timeoutSec !== null && body.timeoutSec !== '') {
        const timeoutSec = Number(body.timeoutSec);
        if (!Number.isInteger(timeoutSec) || timeoutSec <= 0) {
          throw new HttpError(400, 'Timeout must be a positive whole number of seconds.');
        }
        next.timeoutSec = timeoutSec;
      }

      if (Object.keys(next).length === 0) {
        ops.push(this.opts.backend.call('set_compile_defaults', { project: paper, clear: true }));
      } else {
        ops.push(this.opts.backend.call('set_compile_defaults', { project: paper, defaults: next }));
      }
    }
    if (body.branch !== undefined || body.tokenEnv !== undefined || body.username !== undefined) {
      const rows = await this.projects(true);
      const row = rows.find((p) => p.project === paper);
      if (row && row.mode !== 'local' && typeof row.gitUrl === 'string') {
        const regArgs: Record<string, unknown> = { project: paper, gitUrl: row.gitUrl };
        if (typeof body.branch === 'string' && body.branch) regArgs.branch = body.branch;
        if (typeof body.tokenEnv === 'string' && body.tokenEnv) regArgs.tokenEnv = body.tokenEnv;
        if (typeof body.username === 'string' && body.username) regArgs.username = body.username;
        ops.push(this.opts.backend.call('register_project', regArgs));
      }
    }
    const results = await Promise.all(ops);
    this.invalidateProjects();
    const failed = results.find((r) => r.isError);
    if (failed) throw new HttpError(400, failed.text || 'Could not save project settings.');
    return { ok: true };
  }
}

/**
 * Overleaf's Git dialog shows `git clone https://git.overleaf.com/<id>`, and that whole line is what
 * gets pasted. Take the URL out of a `git clone [options] <url> [<dir>]` line (and its `-b`/`--branch`);
 * leave anything else as it was: register_project judges the URL itself.
 */
export function syncConflictPrompt(
  mode: 'ask' | 'propose' | 'auto',
  conflictText: string,
): string {
  const header =
    'Auto-sync paused because your edits and changes on Overleaf touched the same lines:\n\n' +
    conflictText +
    '\n\n';
  if (mode === 'propose') {
    return (
      header +
      'Please check the paper status and review the conflicting sections (original / your version / ' +
      "Overleaf's version), draft a combined version with a short explanation for each section, " +
      'and wait for my approval before changing any files or uploading. Offer me three options: ' +
      'Accept combined version, Keep mine, or Use Overleaf.'
    );
  }
  if (mode === 'auto') {
    return (
      header +
      'Automatic combining is turned on for this paper. Please check the paper status and review ' +
      "the conflicting sections (original / your version / Overleaf's version). Only combine " +
      'sections where both edits clearly belong together by safely combining changes (never ' +
      'overwriting Overleaf history or dropping local work). Do NOT automatically combine ' +
      'non-text/binary files or cases where one side deleted text the other edited — if any ' +
      'section is ambiguous, stop and ask me before changing it. Recompile the PDF once the ' +
      'changes are combined.'
    );
  }
  return (
    header +
    "Please show the conflicting sections (original / your version / Overleaf's version) " +
    'clearly and ask me which version to keep or how to combine them before changing any files.'
  );
}

export function parseCloneCommand(text: string): { url: string; branch?: string } {
  const words = text.trim().split(/\s+/);
  if (words.length < 3 || words[0] !== 'git' || words[1] !== 'clone') return { url: text.trim() };
  let branch: string | undefined;
  let url: string | undefined;
  for (let i = 2; i < words.length; i++) {
    const w = words[i] as string;
    if (w === '-b' || w === '--branch') branch = words[++i];
    else if (w.startsWith('--branch=')) branch = w.slice('--branch='.length);
    // An option's value (`--depth 1`) is a word too: the URL is the first that reads as one.
    else if (!url && !w.startsWith('-') && /:\/\/|^[^\s@/]+@[^\s:/]+:/.test(w)) url = w;
  }
  return url ? { url, ...(branch ? { branch } : {}) } : { url: text.trim() };
}

/**
 * The name the dialog promises when its Name field is left empty: the URL's last path segment
 * (without `.git`), else the folder's name (a `.tex` named in place of the folder counts as its
 * folder). register_project still judges it as an id; `''` when nothing usable is there.
 */
export function defaultPaperName(gitUrl?: string, localPath?: string): string {
  if (gitUrl) {
    const noQuery = gitUrl.replace(/[?#].*$/, '');
    const segs = noQuery.split(/[/\\:]+/).filter(Boolean);
    const last = segs.length > 1 ? (segs[segs.length - 1] as string) : '';
    return last.replace(/\.git$/i, '');
  }
  if (localPath) {
    const segs = localPath.split(/[/\\]+/).filter(Boolean);
    let last = segs[segs.length - 1] ?? '';
    if (/\.(tex|md|markdown)$/i.test(last)) last = segs[segs.length - 2] ?? '';
    return last === '~' ? '' : last;
  }
  return '';
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(body));
}

function requirePath(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 1024) {
    throw new HttpError(400, 'Name a file.');
  }
  return value;
}

function saveRequest(body: Record<string, unknown>): SaveRequest {
  const s = body.splice as Record<string, unknown> | undefined;
  const splice =
    typeof s === 'object' &&
    s !== null &&
    Number.isInteger(s.from) &&
    Number.isInteger(s.to) &&
    typeof s.insert === 'string'
      ? { from: s.from as number, to: s.to as number, insert: s.insert }
      : undefined;
  return {
    path: requirePath(body.path),
    ...(typeof body.rev === 'string' ? { rev: body.rev } : {}),
    ...(splice ? { splice } : {}),
    ...(typeof body.length === 'number' ? { length: body.length } : {}),
    ...(typeof body.base === 'string' ? { base: body.base } : {}),
    ...(typeof body.text === 'string' ? { text: body.text } : {}),
    ...(body.prefer === 'mine' || body.prefer === 'theirs' ? { prefer: body.prefer } : {}),
  };
}

async function readJson(
  req: http.IncomingMessage,
  max = MAX_BODY,
  res?: http.ServerResponse,
): Promise<Record<string, unknown>> {
  const type = req.headers['content-type'] ?? '';
  // A JSON body only: a cross-site form post (text/plain, urlencoded) is not even parsed.
  if (!/^application\/json\b/i.test(type)) {
    res?.setHeader('connection', 'close');
    req.resume();
    throw new HttpError(415, 'Send JSON.');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) {
      res?.setHeader('connection', 'close');
      req.resume();
      throw new HttpError(413, 'The request is too large.');
    }
    chunks.push(chunk as Buffer);
  }
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error();
    return v as Record<string, unknown>;
  } catch {
    throw new HttpError(400, 'The body is not a JSON object.');
  }
}
