import http from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  NodeStreamableHTTPServerTransport as StreamableHTTPServerTransport,
  toNodeHandler,
} from '@modelcontextprotocol/node';
import type { McpServer } from '@modelcontextprotocol/server';
import {
  PROTOCOL_VERSION_META_KEY,
  createMcpHandler,
  isInitializeRequest,
} from '@modelcontextprotocol/server';
import { createServer } from '../server.js';
import {
  createSessionContext,
  createSharedServices,
  type SessionScope,
  type SharedServices,
} from '../context.js';
import { processNonce, withFileLock, LockTimeoutError } from '../lib/fileLock.js';
import { isSessionIdHeld } from '../lib/openScopes.js';
import {
  clientNameIn,
  stripsOutputSchema,
  type OutputSchemaMode,
} from '../lib/outputSchemaCompat.js';
import { loadSessionGuides } from '../lib/sessionGuides.js';
import { quoteId } from '../lib/projectId.js';
import { locateViewerPdf } from '../lib/pdfLocate.js';
import { resolveRootFile } from '../lib/rootFile.js';
import { getServerVersion } from '../lib/version.js';
import { currentBuildId } from '../lib/buildId.js';
import type { CredentialResolver, CommitIdentity } from '../services/auth.js';
import { FileService } from '../services/fileService.js';
import { ProjectManager, type ProjectRegistryStore } from '../services/projectManager.js';
import { DEV_CHAT } from '../ui/devMode.js';
import type { ChatStreamEvent } from '../ui/chatEngine.js';
import type { ServerConfig } from '../types.js';
import { guardRequest } from './requestGuard.js';
import { qrTerminal } from '../lib/qr.js';
import { DIRECT_MCP_PREVIEW_TOOLS, DIRECT_MCP_V2_TOOLS } from '../lib/toolAllowlist.js';
import { attachRemoteChat } from './remoteChat.js';
import {
  TailscaleRemote,
  matchRemotePdfRoute,
  remoteConnectionId,
  type TailscalePairing,
  type TailscaleRemoteOptions,
  type TailscaleRemoteStatus,
} from './tailscaleRemote.js';
import {
  daemonLockPath,
  ensureDaemonDir,
  removeDaemonInfo,
  writeDaemonInfo,
  type DaemonInfo,
} from './daemonFiles.js';
import { findDaemon } from '../proxy/discovery.js';
import {
  HEADER_CONNECTION,
  HEADER_SESSION,
  SessionHeaderError,
  connectionIdOf,
  deviceIdOf,
  parseSessionHeaders,
  uniqueSessionId,
} from './sessionHeaders.js';

/**
 * `web-latex-mcp serve`: one MCP server over Streamable HTTP for every session on a workspace
 * (docs/design/shared-server.md §4, milestone 4). One set of shared services; one `SessionScope`,
 * `McpServer` and transport per MCP session — the same `createServer` stdio runs.
 *
 * Lifecycle, in order:
 * 1. take `<workspace>/.daemon/daemon.lock` (refused when another daemon holds it), held until stop;
 * 2. listen on `127.0.0.1`, then write `daemon.json` (`0600`) with the port and a fresh token;
 * 3. serve; a session closes on `DELETE`, transport close, or `sessionIdleMs` without a request
 *    and without an open stream (§5.3), first draining its calls still running;
 * 4. stop on `/shutdown`, a signal, or — unless `keepAlive` — `idleExitMs` with no open session:
 *    close every session, delete `daemon.json` if it is still ours, release the lock.
 */

export const DEFAULT_SESSION_IDLE_MS = 30 * 60 * 1000;
export const DEFAULT_IDLE_EXIT_MS = 30 * 60 * 1000;
export const DEFAULT_MAX_SESSIONS = 64;
/**
 * How long a session whose client held an event stream open survives losing all of them. The
 * SDK's client transport re-opens a dropped stream within seconds (1 s, then backoff), so a minute
 * without one means the client is gone.
 */
export const DEFAULT_STREAM_LOSS_MS = 60 * 1000;
/**
 * How often a hold (`GET /hold`) gets a keep-alive byte. Node's `fetch` (undici) drops a response
 * body that stays silent for 5 minutes (`bodyTimeout`): a silent hold ended there, and the
 * connection's 2026 session closed a minute later. The SDK's own event streams send a comment
 * every 15 s for the same reason.
 */
export const DEFAULT_HOLD_KEEP_ALIVE_MS = 15_000;
const SSE_KEEPALIVE_MS = 15_000;
export const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;
/** How long a closing session waits for its running calls (a compile) before closing anyway. */
export const DEFAULT_DRAIN_MS = 10 * 60 * 1000;
/** How long a stopping daemon gives each session's running writes. */
export const STOP_DRAIN_MS = 10_000;
/**
 * How long `serve` waits for the daemon lock when no daemon answers on `daemon.json`. Long enough
 * for `withFileLock` to reclaim a crashed daemon's lock whose pid was reused (two stale sightings
 * `STALE_CONFIRM_MS` apart, or `OWN_PID_STALE_MS`, `src/lib/fileLock.ts`) — a pid-1 container
 * restart is the usual case. A live daemon is detected at once by its `/health` instead.
 */
const LOCK_WAIT_MS = 30_000;

export type DaemonTailscaleOptions = Omit<
  TailscaleRemoteOptions,
  'workspaceRoot' | 'target' | 'log'
>;

export interface DaemonRemoteControl {
  status: () => TailscaleRemoteStatus;
  pairing: () => TailscalePairing;
  removeDevice: (id: unknown) => Promise<void>;
}

export interface DaemonOptions {
  config: ServerConfig;
  env: NodeJS.ProcessEnv;
  credentials: CredentialResolver;
  identity: CommitIdentity;
  registry?: ProjectRegistryStore;
  /** `0` (default) picks a free port; `WEB_LATEX_MCP_PORT` fixes it. */
  port?: number;
  /** Opt-in direct MCP over Tailscale; absent keeps the daemon loopback-only. */
  tailscale?: DaemonTailscaleOptions;
  /** Never exit for idleness (`serve --keep-alive`, for launchd/systemd units). */
  keepAlive?: boolean;
  sessionIdleMs?: number;
  streamLossMs?: number;
  holdKeepAliveMs?: number;
  idleExitMs?: number;
  drainMs?: number;
  maxSessions?: number;
  maxBodyBytes?: number;
  /** The entry script, recorded in `daemon.json` (§9.2). */
  buildPath?: string;
  /** Logging sink; stderr by default. Never stdout. */
  log?: (line: string) => void;
}

export interface RunningDaemon {
  port: number;
  /** The bearer token; a test or the proxy reads it from `daemon.json` in practice. */
  token: string;
  url: string;
  /** Present only when the opt-in Tailscale listener was started. */
  remote?: DaemonRemoteControl;
  info: DaemonInfo;
  /** Open MCP sessions, by session id (the scope's, not the transport's). */
  sessionIds: () => string[];
  /**
   * Stop serving (idempotent): resolves once every session is closed and `daemon.json` is gone;
   * the lock file is removed just after (await `stopped` for that).
   */
  stop: (reason: string) => Promise<void>;
  /** Settles when the daemon has stopped, for whatever reason. */
  stopped: Promise<void>;
}

/**
 * One MCP session: one `SessionScope`, served either in the 2025 era (one `McpServer` over one
 * sessionful transport, keyed by `Mcp-Session-Id`) or in the 2026-07-28 era (`modern`: a handler
 * that builds a server per request, keyed by the proxy's connection id, since that revision has no
 * protocol session at all).
 */
interface Session {
  sessionId: string;
  /** The paired device that owns this session; absent for an ordinary loopback/stdio session. */
  deviceId?: string;
  scope: SessionScope;
  /** 2025 era: the session's server and its transport. */
  server?: McpServer;
  transport?: StreamableHTTPServerTransport;
  /** 2026-07-28: what serves the connection's requests (`openModern`). */
  modern?: ModernServing;
  /**
   * Open streams: a 2025 session's GET (SSE) streams, or a 2026 connection's holds (`GET /hold`,
   * the proxy's stand-in for that GET stream). A session with one is never idle.
   */
  openStreams: number;
  /** Whether the client ever held a stream open: one that drops all of them has likely gone. */
  hadStream: boolean;
  /** 2026-07-28 requests still being answered (a 2025 session's are its transport's business). */
  inflight: number;
  /** Accompanies the session of this id rather than being it (`HEADER_COMPANION_OF`). */
  companion: boolean;
  /** Does not hold off the daemon's replacement (`HEADER_YIELDS`). */
  yields: boolean;
  idleTimer?: NodeJS.Timeout;
  closing?: Promise<void>;
}

/** How a 2026-07-28 connection is served: one handler per output shape, built on first use. */
interface ModernServing {
  connection: string;
  outputSchema: OutputSchemaMode;
  serve: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: unknown,
    stripOutputSchema: boolean,
  ) => Promise<void>;
  close: () => Promise<void>;
}

/**
 * Whether a parsed POST body is a 2026-07-28 message: its `_meta` envelope claims a protocol
 * revision of that era. A 2025 client never sends the claim (the `io.modelcontextprotocol/` prefix
 * is reserved in 2025-11-25 too), so everything else is 2025 traffic, as `isLegacyRequest` decides.
 */
export function isModernMessage(body: unknown): boolean {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return false;
  const params = (body as { params?: unknown }).params;
  if (params === null || typeof params !== 'object') return false;
  const meta = (params as { _meta?: unknown })._meta;
  if (meta === null || typeof meta !== 'object') return false;
  const claim = (meta as Record<string, unknown>)[PROTOCOL_VERSION_META_KEY];
  return typeof claim === 'string' && claim >= MODERN_ERA_FIRST_REVISION;
}

/** Whether a parsed POST body is a `server/discover` request (the 2026 era probe). */
export function isDiscoverRequest(body: unknown): boolean {
  return (
    body !== null &&
    typeof body === 'object' &&
    !Array.isArray(body) &&
    (body as { method?: unknown }).method === 'server/discover'
  );
}

/** The first protocol revision of the per-request era: revisions are ISO dates, so they sort. */
const MODERN_ERA_FIRST_REVISION = '2026-07-28';

export class DaemonAlreadyRunningError extends Error {
  constructor(workspaceRoot: string, holder: string) {
    super(`Another web-latex-mcp daemon already serves ${quoteId(workspaceRoot)} (${holder}).`);
    this.name = 'DaemonAlreadyRunningError';
  }
}

export async function startDaemon(opts: DaemonOptions): Promise<RunningDaemon> {
  const log = opts.log ?? ((line: string) => process.stderr.write(`[web-latex-mcp] ${line}\n`));
  const { config } = opts;
  const workspace = config.workspaceRoot;
  await ensureDaemonDir(workspace);
  // A live daemon answers its own /health: refuse at once rather than wait out the lock.
  const running = await findDaemon(workspace);
  if (running) {
    throw new DaemonAlreadyRunningError(
      workspace,
      `pid ${running.info.pid}, port ${running.info.port}`,
    );
  }

  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  let started!: (d: RunningDaemon) => void;
  let failed!: (err: unknown) => void;
  const ready = new Promise<RunningDaemon>((res, rej) => {
    started = res;
    failed = rej;
  });

  const stopped = withFileLock(
    daemonLockPath(workspace),
    async () => {
      let daemon: RunningDaemon;
      try {
        daemon = await serve(opts, log, release);
      } catch (err) {
        failed(err);
        return;
      }
      started(daemon);
      await released;
    },
    { timeoutMs: LOCK_WAIT_MS, owner: `daemon pid ${process.pid}` },
  ).catch((err: unknown) => {
    failed(
      err instanceof LockTimeoutError
        ? new DaemonAlreadyRunningError(
            workspace,
            `its lock ${quoteId(daemonLockPath(workspace))} is held; if no daemon runs, delete ` +
              'that file and retry',
          )
        : err,
    );
  });
  const daemon = await ready;
  return { ...daemon, stopped: stopped.then(() => undefined) };
}

async function serve(
  opts: DaemonOptions,
  log: (line: string) => void,
  releaseLock: () => void,
): Promise<RunningDaemon> {
  const { config, env } = opts;
  const sessionIdleMs = opts.sessionIdleMs ?? DEFAULT_SESSION_IDLE_MS;
  const streamLossMs = opts.streamLossMs ?? DEFAULT_STREAM_LOSS_MS;
  const holdKeepAliveMs = opts.holdKeepAliveMs ?? DEFAULT_HOLD_KEEP_ALIVE_MS;
  const idleExitMs = opts.idleExitMs ?? DEFAULT_IDLE_EXIT_MS;
  const drainMs = opts.drainMs ?? DEFAULT_DRAIN_MS;
  const maxSessions = opts.maxSessions ?? DEFAULT_MAX_SESSIONS;
  const maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const remoteReadOnly = opts.tailscale?.readOnly === true;
  const token = randomBytes(32).toString('base64url');
  const shared: SharedServices = createSharedServices(
    { ...config, serverMode: 'daemon' },
    opts.credentials,
    opts.identity,
    opts.registry,
  );
  // Read-only view of configured/registered projects for direct remote PDF lookups and stream
  // project validation without forcing a new session open.
  const remoteProjectManager = new ProjectManager(config, opts.registry, shared.locks);
  const remoteFiles = new FileService();
  remoteFiles.setLinkPolicy((dir) => remoteProjectManager.followsUserLinks(dir));

  type RpcRefusal = { status: number; message: string; code?: number };
  type OpenModernResult = { session: Session } | { refusal: RpcRefusal };

  /** 2025-era sessions, by transport session id (the `Mcp-Session-Id` header). */
  const sessions = new Map<string, Session>();
  /** 2026-07-28 sessions, by the proxy's connection id (`HEADER_CONNECTION`). */
  const connections = new Map<string, Session>();
  /** 2026 sessions being opened, so two first requests of one connection open one session. */
  const connecting = new Map<string, Promise<OpenModernResult>>();
  /** Holds (`GET /hold`) open per connection, counted before its session exists too. */
  const holds = new Map<string, number>();
  /**
   * The session id each 2026 connection was given, kept until the proxy ends it (`DELETE`): a
   * session closed for idleness reopens under the same id, so its shadow and the ownership of its
   * edits survive, as a 2025 session's do across a daemon restart.
   */
  const connectionSessionIds = new Map<string, string>();
  /** Active direct-remote SSE chat stream cleanups, grouped by authenticated device id. */
  const remoteChatStreams = new Map<string, Set<() => void>>();
  /** Trusted device principals attached by the remote listener, never by the MCP payload. */
  const devicePrincipals = new WeakMap<http.IncomingMessage, string>();
  const principalOf = (req: http.IncomingMessage): string | undefined => devicePrincipals.get(req);
  /** Loopback clients keep their existing authority; a remote device may open only its own sessions. */
  const owns = (req: http.IncomingMessage, s: Session): boolean => {
    const device = principalOf(req);
    return device === undefined || s.deviceId === device;
  };
  /** Modern connection ids are namespaced so equal UUIDs from two principals never share state. */
  const connectionKey = (req: http.IncomingMessage, connection: string): string =>
    `${principalOf(req) ?? 'local'}:${connection}`;
  const openSessions = (): Session[] => [
    ...new Set([...sessions.values(), ...connections.values()]),
  ];
  /** Session ids (case-folded) handed out to an `initialize` still being set up. */
  const reserved = new Set<string>();
  /** Opening sessions per authenticated device, so concurrent initializes cannot evade a quota. */
  const reservedDevices = new Map<string, number>();
  /** Initializes still being set up, which `stop` waits for before closing every session. */
  const opening = new Set<Promise<void>>();
  /**
   * Closes already under way, including sessions removed from the routing maps by `closeSession`.
   * `stop` must await these too: map membership alone would let it release the workspace lock while
   * an earlier DELETE or revocation was still draining that session's writes.
   */
  const closingSessions = new Set<Promise<void>>();
  let stopping: Promise<void> | undefined;
  let idleExitTimer: NodeJS.Timeout | undefined;
  /** A newer build's proxy asked this daemon to make way once nobody uses it (§9.2). */
  let replaceRequested = false;
  const buildPath = opts.buildPath ?? process.argv[1] ?? '';
  const buildId = currentBuildId(buildPath);
  /**
   * Resolves `STOP_DRAIN_MS` after `stop` begins: no session's drain outlasts it, including one
   * whose close (a DELETE) began before the stop with the longer `drainMs` cap.
   */
  let passStopDeadline!: () => void;
  const stopDeadline = new Promise<void>((r) => (passStopDeadline = r));

  // Folded: on a case-insensitive disk `Alice` and `alice` are one session directory and one
  // shadow, so a second session asking for either while the other is open gets a suffix.
  const fold = (id: string): string => id.toLowerCase();
  const idTaken = (id: string): boolean =>
    reserved.has(fold(id)) ||
    openSessions().some((s) => !s.companion && fold(s.sessionId) === fold(id)) ||
    isSessionIdHeld(config.workspaceRoot, id);
  /**
   * The id a new connection runs under, and what reserves it until its session is in the maps. A
   * companion takes the very id it names, held or not, and reserves nothing anyone could ask for
   * (no id has a `:`): the session itself may be opening at the same moment.
   */
  const assignId = (
    settings: ReturnType<typeof parseSessionHeaders>,
    previous?: string,
  ): { sessionId: string; reservation: string } => {
    const requested = settings.requestedSessionId;
    if (settings.companion === true && requested !== undefined) {
      return { sessionId: requested, reservation: `companion:${randomUUID()}` };
    }
    const sessionId =
      previous !== undefined && !idTaken(previous)
        ? previous
        : uniqueSessionId(requested ?? `session-${randomBytes(4).toString('hex')}`, idTaken);
    return { sessionId, reservation: fold(sessionId) };
  };

  const scheduleIdleExit = (): void => {
    clearTimeout(idleExitTimer);
    idleExitTimer = undefined;
    if (stopping || reserved.size > 0) return;
    const open = openSessions();
    // Open comments live in this process only, so they hold a replacement off as a session does.
    const yields = replaceRequested && !shared.comments.hasOpen();
    if (open.some((s) => !(yields && s.yields))) return;
    if (replaceRequested && !opts.keepAlive) {
      void stop('a newer build asked to replace this one');
      return;
    }
    if (opts.keepAlive) return;
    idleExitTimer = setTimeout(() => void stop('idle: no open session'), idleExitMs);
    idleExitTimer.unref?.();
  };

  const armIdle = (s: Session): void => {
    clearTimeout(s.idleTimer);
    // A client that kept an event stream open and lost every one has likely gone (a proxy killed
    // without a DELETE): a short grace, enough for its transport to reconnect, rather than the
    // whole idle timeout during which the session would read live and hold its id.
    const wait =
      s.hadStream && s.openStreams === 0 ? Math.min(streamLossMs, sessionIdleMs) : sessionIdleMs;
    s.idleTimer = setTimeout(() => {
      if (
        s.openStreams > 0 ||
        s.inflight > 0 ||
        s.scope.ctx.projectManager.isBusy() ||
        s.scope.ctx.remoteChat?.active() === true
      ) {
        armIdle(s);
      } else {
        void closeSession(s, 'idle');
      }
    }, wait);
    s.idleTimer.unref?.();
  };

  const closeSession = (s: Session, reason: string): Promise<void> => {
    if (s.closing) return s.closing;
    const drainCapMs = drainMs;
    const closing = (async () => {
      clearTimeout(s.idleTimer);
      // Refuse new requests first (the map is what routes them), then let running calls finish
      // so their writes land while the scope is still open — a write after close would re-create
      // a record peers in this process read dead (§5.3).
      for (const [key, value] of sessions) if (value === s) sessions.delete(key);
      for (const [key, value] of connections) if (value === s) connections.delete(key);
      // Every write runs inside `runExclusive`, which keeps running when the client cancels or
      // the transport aborts the call; so wait for those, not for responses.
      let capTimer: NodeJS.Timeout | undefined;
      await Promise.race([
        s.scope.ctx.projectManager.whenIdle(),
        new Promise<void>((r) => (capTimer = setTimeout(r, drainCapMs))),
        stopDeadline,
      ]);
      clearTimeout(capTimer);
      await s.scope.close();
      await s.server?.close().catch(() => {});
      await s.modern?.close().catch(() => {});
      log(`session ${quoteId(s.sessionId)} closed (${reason})`);
      scheduleIdleExit();
    })();
    s.closing = closing;
    closingSessions.add(closing);
    void closing.then(
      () => closingSessions.delete(closing),
      () => closingSessions.delete(closing),
    );
    return closing;
  };

  let remote: TailscaleRemote | undefined;
  let remoteControl: DaemonRemoteControl | undefined;
  const httpServer = http.createServer((req, res) => {
    void handle(req, res).catch((err: unknown) => {
      log(`request failed: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal error' });
      else res.end();
    });
  });

  let port = 0;

  const attachChat = (req: http.IncomingMessage, scope: SessionScope, sessionId: string): void => {
    if (principalOf(req) === undefined) return;
    attachRemoteChat({
      scope,
      workspaceRoot: config.workspaceRoot,
      sessionId,
      endpoint: () => ({ url: `http://127.0.0.1:${port}/mcp`, token }),
      full: !remoteReadOnly,
      log: (line) => log(line),
    });
  };

  /** Direct-MCP tool surface, selected by the authenticated principal and listener mode. */
  const shapeFor = (req: http.IncomingMessage): { toolAllowlist?: readonly string[] } =>
    principalOf(req) === undefined
      ? {}
      : { toolAllowlist: remoteReadOnly ? DIRECT_MCP_PREVIEW_TOOLS : DIRECT_MCP_V2_TOOLS };

  /** Revocation also closes the daemon scopes and any direct SSE chat streams. */
  const closeRemoteDeviceSessions = (id: string): void => {
    if (!/^[0-9a-f]{12}$/.test(id)) return;
    const streams = remoteChatStreams.get(id);
    if (streams) {
      remoteChatStreams.delete(id);
      for (const cleanup of [...streams]) cleanup();
    }
    // Modern connection keys start with the authenticated device id. Do not let a revoked
    // connection reopen under its old session id if a request raced with revocation.
    for (const key of connectionSessionIds.keys()) {
      if (key.startsWith(`${id}:`)) connectionSessionIds.delete(key);
    }
    for (const s of openSessions()) {
      if (s.deviceId === id) void closeSession(s, 'device revoked');
    }
  };
  const removeRemoteDevice = async (id: unknown): Promise<void> => {
    const control = remote;
    if (!control) throw new Error('Direct MCP is not enabled on this daemon.');
    // The listener revokes and destroys its streams before returning this promise. Remove routing
    // ownership in the same turn too, then repeat after disk settles for anything that raced us.
    const removal = control.removeDevice(id);
    if (typeof id === 'string') closeRemoteDeviceSessions(id);
    try {
      await removal;
    } finally {
      if (typeof id === 'string') closeRemoteDeviceSessions(id);
    }
  };

  /** A revocation can race an initialize that is still awaiting guides or a transport. */
  const deviceIsPaired = (req: http.IncomingMessage): boolean => {
    const device = principalOf(req);
    return device === undefined || remote?.devices.has(device) === true;
  };

  const reserveSession = (req: http.IncomingMessage, reservation: string): void => {
    reserved.add(reservation);
    const device = principalOf(req);
    if (device !== undefined) reservedDevices.set(device, (reservedDevices.get(device) ?? 0) + 1);
  };
  const releaseReservation = (req: http.IncomingMessage, reservation: string): void => {
    reserved.delete(reservation);
    const device = principalOf(req);
    if (device === undefined) return;
    const left = (reservedDevices.get(device) ?? 1) - 1;
    if (left > 0) reservedDevices.set(device, left);
    else reservedDevices.delete(device);
  };

  /** Keep one loopback slot and at most two opening/open sessions for each paired phone. */
  const sessionLimitRefusal = (req: http.IncomingMessage): RpcRefusal | undefined => {
    const device = principalOf(req);
    const capacity = device === undefined ? maxSessions : Math.max(0, maxSessions - 1);
    const deviceSessions =
      device === undefined
        ? 0
        : openSessions().filter((s) => s.deviceId === device).length +
          (reservedDevices.get(device) ?? 0);
    if (openSessions().length + reserved.size < capacity && deviceSessions < 2) return undefined;
    return {
      status: 503,
      message:
        device === undefined
          ? `Too many open sessions (at most ${maxSessions}).`
          : 'Direct-MCP session limit reached (two per phone; one loopback slot is reserved).',
    };
  };

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const refusal = guardRequest(
      {
        host: req.headers.host,
        origin: req.headers.origin,
        authorization: req.headers.authorization,
      },
      { port, token },
    );
    if (refusal) return sendJson(res, refusal.status, { error: refusal.message });

    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    try {
      const device = deviceIdOf(req.headersDistinct);
      if (device !== undefined) {
        // The remote proxy forwards only `/mcp` plus, unless read-only, direct PDF and chat-stream
        // routes. Keep that boundary true even if another caller presents the internal header to
        // the loopback listener, and re-check the current pairing state rather than trusting a
        // startup snapshot.
        const pdfRoute = !remoteReadOnly ? matchRemotePdfRoute(url.pathname) : null;
        const isMcp = url.pathname === '/mcp';
        const isChatStream =
          !remoteReadOnly && req.method === 'GET' && url.pathname === '/chat/stream';
        const isPdf =
          pdfRoute !== null &&
          ((pdfRoute.kind === 'version' && req.method === 'GET') ||
            (pdfRoute.kind === 'pdf' && (req.method === 'GET' || req.method === 'HEAD')));
        if (!isMcp && !isChatStream && !isPdf) {
          return sendJson(res, 404, { error: 'Not found' });
        }
        if (!remote?.devices.has(device)) {
          return sendJson(res, 401, { error: 'This phone is not paired with this daemon.' });
        }
        devicePrincipals.set(req, device);
        if (isChatStream) return serveRemoteChatStream(req, res, url, device);
        if (isPdf) return serveRemotePdf(req, res, pdfRoute.project, pdfRoute.kind);
      }
    } catch (err) {
      if (err instanceof SessionHeaderError) return sendRpcError(res, 400, err.message);
      throw err;
    }
    // Administration stays on the guarded loopback listener. The Tailscale proxy forwards only
    // /mcp, so these routes cannot be reached with a phone's device token.
    if (url.pathname === '/remote/status' && req.method === 'GET') {
      return sendJson(res, 200, remote ? { on: true, ...remote.status() } : { on: false });
    }
    if (url.pathname === '/remote/pairing' && req.method === 'POST') {
      const control = remote;
      if (!control)
        return sendJson(res, 400, { error: 'Direct MCP is not enabled on this daemon.' });
      return sendJson(res, 200, control.pairing());
    }
    if (url.pathname === '/remote/devices' && req.method === 'GET') {
      return sendJson(res, 200, { devices: remote?.status().devices ?? [] });
    }
    if (url.pathname === '/remote/devices/remove' && req.method === 'POST') {
      const control = remoteControl;
      if (!control)
        return sendJson(res, 400, { error: 'Direct MCP is not enabled on this daemon.' });
      const read = await readBody(req, 4096);
      if (read === 'too-large') return sendJson(res, 413, { error: 'The request is too large.' });
      let body: unknown;
      try {
        body = JSON.parse(read) as unknown;
      } catch {
        return sendJson(res, 400, { error: 'The body is not JSON.' });
      }
      try {
        await control.removeDevice((body as { id?: unknown } | null)?.id);
        return sendJson(res, 200, { ok: true });
      } catch (err) {
        return sendJson(res, 400, { error: (err as Error).message });
      }
    }
    if (url.pathname === '/health' && req.method === 'GET') {
      // A stopping daemon is not one to connect to: say so, so a proxy starts another.
      if (stopping) return sendJson(res, 503, { error: 'Stopping', processNonce });
      return sendJson(res, 200, {
        version: getServerVersion(),
        processNonce,
        pid: process.pid,
        buildId,
        sessions: openSessions().length,
        keepAlive: opts.keepAlive === true,
        replaceRequested,
      });
    }
    if (url.pathname === '/shutdown' && req.method === 'POST') {
      // A proxy stops an older daemon only when nobody uses it (§9.2); `?force=1` is the shell's.
      if (openSessions().length + reserved.size > 0 && url.searchParams.get('force') !== '1') {
        return sendJson(res, 409, { error: 'Sessions are open', sessions: openSessions().length });
      }
      sendJson(res, 200, { stopping: true });
      void stop('shutdown requested');
      return;
    }
    if (url.pathname === '/hold' && req.method === 'GET') return holdConnection(req, res);
    if (url.pathname !== '/mcp') return sendJson(res, 404, { error: 'Not found' });
    if (stopping) return sendRpcError(res, 503, 'The server is shutting down.');

    let body: unknown;
    if (req.method === 'POST') {
      const read = await readBody(req, maxBodyBytes);
      if (read === 'too-large') {
        return sendRpcError(res, 413, `Request body over ${maxBodyBytes} bytes.`);
      }
      try {
        body = JSON.parse(read);
      } catch {
        return sendRpcError(res, 400, 'Parse error: the body is not JSON.', -32700);
      }
    }

    const transportId = req.headers['mcp-session-id'];
    if (typeof transportId === 'string') {
      const s = sessions.get(transportId);
      if (!s || !owns(req, s)) return sendRpcError(res, 404, 'Session not found.', -32001);
      armIdle(s);
      if (req.method === 'GET') {
        s.openStreams++;
        s.hadStream = true;
        res.on('close', () => {
          s.openStreams--;
          armIdle(s);
        });
      }
      return s.transport!.handleRequest(req, res, body);
    }
    // Protocol revision 2026-07-28: no session id at all, the era claimed in each message's own
    // `_meta` envelope, the session named by the proxy's connection id (#288).
    if (req.method === 'POST' && isModernMessage(body)) return serveModern(req, res, body);
    if (req.method === 'DELETE') return endConnection(req, res);
    if (req.method !== 'POST' || !isInitializeRequest(body)) {
      return sendRpcError(res, 400, 'Bad request: no valid session id, and not an initialize.');
    }
    await openSession(req, res, body);
  };

  const findDeviceSession = (device: string): Session | undefined => {
    for (const s of openSessions()) {
      if (s.deviceId === device && !s.closing) return s;
    }
    return undefined;
  };

  const isRemoteProjectAllowed = (pm: ProjectManager, project: string): boolean => {
    if (!project || project === DEV_CHAT || project.startsWith('.')) return false;
    try {
      pm.getProjectConfig(project);
      return true;
    } catch {
      return false;
    }
  };

  const ensureDeviceSession = async (
    req: http.IncomingMessage,
    device: string,
  ): Promise<OpenModernResult> => {
    const existing = findDeviceSession(device);
    if (existing) return { session: existing };
    if (stopping) return { refusal: { status: 503, message: 'The server is shutting down.' } };
    if (!deviceIsPaired(req)) {
      return { refusal: { status: 401, message: 'This phone is not paired with this daemon.' } };
    }
    let connection: string;
    try {
      connection = connectionIdOf(req.headersDistinct) ?? remoteConnectionId(device);
    } catch (err) {
      if (err instanceof SessionHeaderError) {
        return { refusal: { status: 400, message: err.message } };
      }
      throw err;
    }
    const key = connectionKey(req, connection);
    const current = connections.get(key);
    if (current && owns(req, current) && !current.closing) return { session: current };
    let opened = connecting.get(key);
    if (!opened) {
      opened = openModern(req, key).finally(() => connecting.delete(key));
      connecting.set(key, opened);
    }
    return opened;
  };

  const serveRemotePdf = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    project: string,
    kind: 'pdf' | 'version',
  ): Promise<void> => {
    if (stopping) return sendJson(res, 503, { error: 'The server is shutting down.' });
    if (!deviceIsPaired(req)) {
      return sendJson(res, 401, { error: 'This phone is not paired with this daemon.' });
    }
    const device = principalOf(req)!;
    const existing = findDeviceSession(device);
    const pm = existing?.scope.ctx.projectManager ?? remoteProjectManager;
    const files = existing?.scope.ctx.files ?? remoteFiles;
    if (!isRemoteProjectAllowed(pm, project)) {
      return sendJson(res, 404, { error: 'Unknown project.' });
    }
    let pdfPath: string | undefined;
    try {
      const { dir } = await pm.requireProjectDir(project);
      const root = await resolveRootFile(files, dir, pm.registeredRootFile(project));
      pdfPath = (await locateViewerPdf(config, project, dir, root.rootFile))?.pdf;
    } catch {
      pdfPath = undefined;
    }
    if (!deviceIsPaired(req)) {
      return sendJson(res, 401, { error: 'This phone is not paired with this daemon.' });
    }
    if (!pdfPath) return sendJson(res, 404, { error: 'No PDF yet.' });
    let st: Awaited<ReturnType<typeof stat>>;
    try {
      st = await stat(pdfPath);
    } catch {
      return sendJson(res, 404, { error: 'No PDF yet.' });
    }
    if (!deviceIsPaired(req)) {
      return sendJson(res, 401, { error: 'This phone is not paired with this daemon.' });
    }
    if (res.destroyed) return;
    if (kind === 'version') {
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(String(st.mtimeMs));
      return;
    }
    const etag = `"${st.mtimeMs}"`;
    const baseHeaders: http.OutgoingHttpHeaders = {
      'content-type': 'application/pdf',
      'cache-control': 'no-store',
      'accept-ranges': 'bytes',
      etag,
    };
    const range = parseByteRange(req.headers.range, st.size);
    if (range === 'invalid') {
      res.writeHead(416, {
        ...baseHeaders,
        'content-range': `bytes */${st.size}`,
      });
      res.end();
      return;
    }
    const status = range ? 206 : 200;
    const contentLength = range ? range.end - range.start + 1 : st.size;
    res.writeHead(status, {
      ...baseHeaders,
      'content-length': String(contentLength),
      ...(range ? { 'content-range': `bytes ${range.start}-${range.end}/${st.size}` } : {}),
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = range
      ? createReadStream(pdfPath, { start: range.start, end: range.end })
      : createReadStream(pdfPath);
    stream.on('error', () => res.destroy());
    res.on('close', () => {
      if (!res.writableEnded) stream.destroy();
    });
    stream.pipe(res);
  };

  const serveRemoteChatStream = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    device: string,
  ): Promise<void> => {
    if (stopping) return sendJson(res, 503, { error: 'The server is shutting down.' });
    if (!deviceIsPaired(req)) {
      return sendJson(res, 401, { error: 'This phone is not paired with this daemon.' });
    }
    const project = url.searchParams.get('project') ?? '';
    const existing = findDeviceSession(device);
    if (
      !isRemoteProjectAllowed(existing?.scope.ctx.projectManager ?? remoteProjectManager, project)
    ) {
      return sendJson(res, 404, { error: 'Unknown project.' });
    }
    const opened = await ensureDeviceSession(req, device);
    if ('refusal' in opened) {
      if (!res.headersSent) {
        sendJson(res, opened.refusal.status, { error: opened.refusal.message });
      }
      return;
    }
    const s = opened.session;
    if (!owns(req, s) || s.closing || !deviceIsPaired(req)) {
      return sendJson(res, 401, { error: 'This phone is not paired with this daemon.' });
    }
    if (!isRemoteProjectAllowed(s.scope.ctx.projectManager, project)) {
      return sendJson(res, 404, { error: 'Unknown project.' });
    }
    const chats = s.scope.ctx.remoteChat;
    if (!chats) return sendJson(res, 503, { error: 'Remote chat is unavailable.' });
    if (res.destroyed || req.aborted) return;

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

    s.openStreams++;
    s.hadStream = true;
    armIdle(s);

    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      if (keepAlive) clearInterval(keepAlive);
      keepAlive = undefined;
      unsub?.();
      unsub = undefined;
      const set = remoteChatStreams.get(device);
      set?.delete(cleanup);
      if (set?.size === 0) remoteChatStreams.delete(device);
      s.openStreams = Math.max(0, s.openStreams - 1);
      if (!s.closing) armIdle(s);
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
          const next = await chats.store.read(project, cursor.offset, cursor.epoch);
          if (closed) return;
          cursor = { offset: next.next, epoch: next.epoch };
          if (next.restart || next.items.length > 0) writeEvent('items', next);
        } while (itemsDirty && !closed);
      } catch (err) {
        itemsDirty = true;
        if (!closed) {
          log(`chat stream items error (${quoteId(project)}): ${(err as Error).message}`);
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

    let deviceStreams = remoteChatStreams.get(device);
    if (!deviceStreams) {
      deviceStreams = new Set();
      remoteChatStreams.set(device, deviceStreams);
    }
    deviceStreams.add(cleanup);
    req.on('aborted', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
    unsub = chats.subscribe(project, listener);

    let read;
    let snap;
    try {
      read = await chats.store.read(project, offset, epoch || undefined);
      snap = await chats.snapshot(project);
    } catch (err) {
      cleanup();
      throw err;
    }
    if (closed) {
      cleanup();
      return;
    }
    if (!deviceIsPaired(req)) {
      cleanup();
      return sendJson(res, 401, { error: 'This phone is not paired with this daemon.' });
    }
    if (stopping || s.closing) {
      cleanup();
      return sendJson(res, 503, { error: 'The server is shutting down.' });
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
    snap.live = chats.live(project);
    cursor = { offset: read.next, epoch: read.epoch };
    writeEvent('snapshot', { ...read, ...snap });
    if (closed) return;
    ready = true;

    keepAlive = setInterval(() => {
      if (closed || res.writableEnded || res.destroyed || !deviceIsPaired(req)) {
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
    if (stateDirty) chats.notifyState(project);
  };

  /** The connection id a request names; answers the request itself (and is `null`) when bad. */
  const connectionOf = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): string | undefined | null => {
    try {
      return connectionIdOf(req.headersDistinct);
    } catch (err) {
      if (!(err instanceof SessionHeaderError)) throw err;
      sendRpcError(res, 400, err.message);
      return null;
    }
  };

  /**
   * `GET /hold`: the proxy holds this open for as long as it runs, naming its connection — the
   * 2026 stand-in for the 2025 GET stream, which that revision dropped. A connection's 2026
   * session is never idle while a hold is open, and closes `streamLossMs` after its last one goes
   * (a proxy killed without a `DELETE`). Only a newline is ever written to it, every
   * `holdKeepAliveMs` (`DEFAULT_HOLD_KEEP_ALIVE_MS`: `fetch` drops a body silent for 5 minutes).
   */
  const holdConnection = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    const connection = connectionOf(req, res);
    if (connection === null) return;
    if (connection === undefined) {
      return sendRpcError(res, 400, `A hold names its connection (${HEADER_CONNECTION}).`);
    }
    if (stopping) return sendRpcError(res, 503, 'The server is shutting down.');
    const key = connectionKey(req, connection);
    const s = connections.get(key);
    if (s && !owns(req, s)) return sendRpcError(res, 404, 'Session not found.', -32001);
    holds.set(key, (holds.get(key) ?? 0) + 1);
    if (s) {
      s.openStreams++;
      s.hadStream = true;
      armIdle(s);
    }
    res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
    res.flushHeaders();
    const keepAlive = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) res.write('\n');
    }, holdKeepAliveMs);
    keepAlive.unref?.();
    res.on('close', () => {
      clearInterval(keepAlive);
      const left = (holds.get(key) ?? 1) - 1;
      if (left > 0) holds.set(key, left);
      else holds.delete(key);
      const open = connections.get(key);
      if (open) {
        open.openStreams = Math.max(0, open.openStreams - 1);
        armIdle(open);
      }
    });
  };

  /** `DELETE /mcp` with no session id: the proxy ending its 2026 connection. */
  const endConnection = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> => {
    const connection = connectionOf(req, res);
    if (connection === null) return;
    if (connection === undefined) {
      return sendRpcError(res, 400, 'Bad request: no valid session id, and not an initialize.');
    }
    const key = connectionKey(req, connection);
    connectionSessionIds.delete(key);
    const pending = connecting.get(key);
    let s = connections.get(key);
    if (!s && pending) {
      const opened = await pending;
      if ('session' in opened) s = opened.session;
    }
    if (s && !owns(req, s)) return sendRpcError(res, 404, 'Session not found.', -32001);
    // A concurrent openModern may have populated connectionSessionIds while we awaited it.
    if (pending) connectionSessionIds.delete(key);
    res.writeHead(200).end();
    // Not awaited: the answer must not wait for a compile to drain.
    if (s) void closeSession(s, 'ended by the client');
  };

  /**
   * A `server/discover` on a connection with no session yet: answered from a scope opened for it
   * alone and closed at once, so a probe opens no session; the connection's session opens on its
   * first other message. A probe often comes from a process that is gone a moment later: the SDK's
   * client probes a stdio server through a sibling process it then kills (outright on Windows, so
   * that proxy never sends its `DELETE`), and Claude Code may probe beside a 2025 `initialize` on
   * one proxy. A session the probe opened outlived it holding the name the client asked for, and
   * the client's real session got another (`modern-2`). The discover result is the same either
   * way: instructions and capabilities depend on the daemon's guides, not on the session.
   */
  const serveDiscover = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: unknown,
  ): Promise<void> => {
    if (stopping) return sendRpcError(res, 503, 'The server is shutting down.');
    try {
      // Refused as the session would be, so the client falls back the same way.
      parseSessionHeaders(req.headersDistinct, env);
    } catch (err) {
      if (err instanceof SessionHeaderError) return sendRpcError(res, 400, err.message);
      throw err;
    }
    // Discovery opens a real scope while it answers, so a paired phone must consume the same
    // quota as any other remote opening. Ordinary loopback discovery keeps its historical bypass.
    const remoteProbe = principalOf(req) !== undefined;
    const reservation = `probe:${randomUUID()}`;
    if (remoteProbe) {
      const limit = sessionLimitRefusal(req);
      if (limit) return sendRpcError(res, limit.status, limit.message, limit.code);
      reserveSession(req, reservation);
    }
    let done!: () => void;
    const settled = new Promise<void>((r) => (done = r));
    opening.add(settled);
    try {
      const guides = await loadSessionGuides(env, config.extraWritingGuidePath);
      if (!deviceIsPaired(req)) {
        return sendRpcError(res, 401, 'This phone is not paired with this daemon.');
      }
      const scope = createSessionContext(shared, {
        sessionId: uniqueSessionId(`probe-${randomBytes(4).toString('hex')}`, idTaken),
      });
      const mcp = createMcpHandler(
        () =>
          createServer(
            scope.ctx,
            guides.writingGuide,
            guides.concurrencyGuide,
            guides.skills,
            guides.writingGuideHasExtra,
            undefined,
            shapeFor(req),
          ),
        {
          legacy: 'reject',
          maxRequestBodySize: maxBodyBytes,
          onerror: (err) => log(`server/discover: ${err.message}`),
        },
      );
      try {
        await toNodeHandler(mcp, { maxRequestBodySize: maxBodyBytes })(req, res, body);
      } finally {
        await mcp.close().catch(() => {});
        await scope.close();
      }
    } finally {
      if (remoteProbe) {
        releaseReservation(req, reservation);
        scheduleIdleExit();
      }
      opening.delete(settled);
      done();
    }
  };

  /** One 2026-07-28 message: to its connection's session, opened on its first message. */
  const serveModern = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: unknown,
  ): Promise<void> => {
    const named = connectionOf(req, res);
    if (named === null) return;
    // A client that reaches the daemon without a proxy (the web UI's Claude) names no connection
    // but always names its session: its requests share that session, run after run. The prefix
    // keeps such a key apart from every connection id (a UUID).
    const sessionHeader = req.headersDistinct[HEADER_SESSION];
    const connection =
      named ??
      (sessionHeader?.length === 1 && sessionHeader[0] ? `session:${sessionHeader[0]}` : undefined);
    if (connection === undefined) {
      // A proxy of a build before #288, relaying a 2026 client's probe: any error makes that
      // client fall back to the 2025 handshake, which this daemon serves.
      return sendRpcError(
        res,
        400,
        `Protocol 2026-07-28 needs the proxy's connection id (${HEADER_CONNECTION}) or a ` +
          `session id (${HEADER_SESSION}); use the 2025 initialize handshake.`,
      );
    }
    const key = connectionKey(req, connection);
    let s = connections.get(key);
    if (s && (!owns(req, s) || s.closing || !deviceIsPaired(req))) {
      return sendRpcError(res, 404, 'Session not found.', -32001);
    }
    if (!s && !connecting.has(key) && isDiscoverRequest(body)) {
      return serveDiscover(req, res, body);
    }
    if (!s) {
      let opened = connecting.get(key);
      if (!opened) {
        opened = openModern(req, key).finally(() => connecting.delete(key));
        connecting.set(key, opened);
      }
      const result = await opened;
      if ('refusal' in result) {
        if (!res.headersSent) {
          sendRpcError(res, result.refusal.status, result.refusal.message, result.refusal.code);
        }
        return;
      }
      s = result.session;
      if (!owns(req, s) || s.closing || !deviceIsPaired(req)) {
        return sendRpcError(res, 404, 'Session not found.', -32001);
      }
    }
    s.inflight++;
    clearTimeout(s.idleTimer);
    try {
      const strip = stripsOutputSchema(s.modern!.outputSchema, clientNameIn(body));
      await s.modern!.serve(req, res, body, strip);
    } finally {
      s.inflight--;
      if (!s.closing) armIdle(s);
    }
  };

  /**
   * Admit a new session: enforce the local and per-device limits, parse per-connection headers,
   * and record a replacement request when asked. Returns a refusal descriptor when rejected.
   */
  const admitSession = (
    req: http.IncomingMessage,
  ): { settings: ReturnType<typeof parseSessionHeaders> } | { refusal: RpcRefusal } => {
    const limit = sessionLimitRefusal(req);
    if (limit) return { refusal: limit };
    let settings: ReturnType<typeof parseSessionHeaders>;
    try {
      // Distinct: Node joins a repeated custom header into one "a, b" string.
      settings = parseSessionHeaders(req.headersDistinct, env);
    } catch (err) {
      if (err instanceof SessionHeaderError) {
        return { refusal: { status: 400, message: err.message } };
      }
      throw err;
    }
    if (settings.replaceWhenIdle && !replaceRequested) {
      replaceRequested = true;
      log('a newer build asked to replace this daemon; it stops once its last session closes');
      for (const open of openSessions()) open.scope.ctx.config.restartPending = true;
    }
    return { settings };
  };

  /** Load per-session guides and create a configured `SessionScope` for `sessionId`. */
  const createConfiguredScope = async (
    req: http.IncomingMessage,
    settings: ReturnType<typeof parseSessionHeaders>,
    sessionId: string,
  ): Promise<{
    guides: Awaited<ReturnType<typeof loadSessionGuides>>;
    scope: SessionScope;
  }> => {
    const requested = settings.requestedSessionId;
    const guides = await loadSessionGuides(env, config.extraWritingGuidePath);
    const scope = createSessionContext(shared, {
      sessionId,
      ...(settings.defaultProject !== undefined
        ? { defaultProject: settings.defaultProject, defaultProjectExplicit: true }
        : {}),
      ...(settings.credentialOverlay ? { credentialOverlay: settings.credentialOverlay } : {}),
      ...(settings.companion === true ? { companion: true } : {}),
    });
    attachChat(req, scope, sessionId);
    // The scope's config is its own copy: what this session was built with.
    Object.assign(scope.ctx.config, {
      extraWritingGuideLoaded: guides.extraWritingGuideLoaded,
      ...(requested !== undefined && requested !== sessionId
        ? { sessionIdRequested: requested }
        : {}),
      ...(settings.ignoredEnv.length > 0 ? { ignoredClientEnv: settings.ignoredEnv } : {}),
      ...(replaceRequested ? { restartPending: true } : {}),
      ...(settings.approvals !== undefined ? { approvals: settings.approvals } : {}),
    });
    return { guides, scope };
  };

  /**
   * Open the 2026 session of `connection`, as `openSession` does a 2025 one: the same headers,
   * the same scope, the same guides. It is served by `createMcpHandler`, which builds a server per
   * request from one factory — one handler per output shape, since the client (and with it whether
   * `outputSchema` is left out) is named in each request's envelope. Returns a refusal descriptor
   * when rejected so every concurrent waiter can answer its own response.
   */
  const openModern = async (
    req: http.IncomingMessage,
    connection: string,
  ): Promise<OpenModernResult> => {
    const admitted = admitSession(req);
    if ('refusal' in admitted) return admitted;
    const { settings } = admitted;
    const requested = settings.requestedSessionId;
    const { sessionId, reservation } = assignId(settings, connectionSessionIds.get(connection));
    reserveSession(req, reservation);
    clearTimeout(idleExitTimer);
    let done!: () => void;
    const settled = new Promise<void>((r) => (done = r));
    opening.add(settled);
    try {
      const { guides, scope } = await createConfiguredScope(req, settings, sessionId);
      const handlers = new Map<boolean, ReturnType<typeof toNodeHandler>>();
      const mcpHandlers: Array<ReturnType<typeof createMcpHandler>> = [];
      const handlerFor = (strip: boolean): ReturnType<typeof toNodeHandler> => {
        let node = handlers.get(strip);
        if (!node) {
          // Intentionally construct a fresh `McpServer` per request (no pooling):
          // `@modelcontextprotocol/server` v2's `createMcpHandler` calls `assertNotServing`, writes
          // per-request protocol version / modern-only handlers / client identity from the envelope,
          // replaces `server.onclose`, and closes the instance after the exchange.
          const mcp = createMcpHandler(
            () =>
              createServer(
                scope.ctx,
                guides.writingGuide,
                guides.concurrencyGuide,
                guides.skills,
                guides.writingGuideHasExtra,
                undefined,
                { ...shapeFor(req), stripOutputSchema: strip },
              ),
            {
              legacy: 'reject',
              maxRequestBodySize: maxBodyBytes,
              onerror: (err) => log(`session ${quoteId(sessionId)}: ${err.message}`),
            },
          );
          mcpHandlers.push(mcp);
          node = toNodeHandler(mcp, { maxRequestBodySize: maxBodyBytes });
          handlers.set(strip, node);
        }
        return node;
      };
      const held = holds.get(connection) ?? 0;
      const s: Session = {
        sessionId,
        deviceId: principalOf(req),
        scope,
        modern: {
          connection,
          outputSchema: settings.outputSchema,
          serve: (rq, rs, body, strip) => handlerFor(strip)(rq, rs, body),
          close: async () => {
            await Promise.all(mcpHandlers.map((h) => h.close().catch(() => {})));
          },
        },
        openStreams: held,
        hadStream: held > 0,
        inflight: 0,
        companion: settings.companion === true,
        yields: settings.yields === true,
      };
      if (stopping) {
        await scope.close();
        return { refusal: { status: 503, message: 'The server is shutting down.' } };
      }
      if (!deviceIsPaired(req)) {
        await scope.close();
        return { refusal: { status: 401, message: 'This phone is not paired with this daemon.' } };
      }
      connections.set(connection, s);
      connectionSessionIds.set(connection, sessionId);
      armIdle(s);
      log(
        `session ${quoteId(sessionId)} opened (protocol 2026-07-28)` +
          (requested !== undefined && requested !== sessionId
            ? ` (asked for ${quoteId(requested)}, already open)`
            : ''),
      );
      return { session: s };
    } finally {
      releaseReservation(req, reservation);
      opening.delete(settled);
      done();
      scheduleIdleExit();
    }
  };

  const openSession = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: unknown,
  ): Promise<void> => {
    const admitted = admitSession(req);
    if ('refusal' in admitted) {
      return sendRpcError(
        res,
        admitted.refusal.status,
        admitted.refusal.message,
        admitted.refusal.code,
      );
    }
    const { settings } = admitted;
    const requested = settings.requestedSessionId;
    const { sessionId, reservation } = assignId(settings);
    reserveSession(req, reservation);
    clearTimeout(idleExitTimer);
    let done!: () => void;
    const settled = new Promise<void>((r) => (done = r));
    opening.add(settled);
    try {
      const { guides, scope } = await createConfiguredScope(req, settings, sessionId);
      // Built for the client the `initialize` names: no `outputSchema` for one that chokes on it
      // (src/lib/outputSchemaCompat.ts).
      const server = createServer(
        scope.ctx,
        guides.writingGuide,
        guides.concurrencyGuide,
        guides.skills,
        guides.writingGuideHasExtra,
        undefined,
        {
          ...shapeFor(req),
          stripOutputSchema: stripsOutputSchema(settings.outputSchema, clientNameIn(body)),
        },
      );
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          sessions.set(id, s);
          armIdle(s);
          log(
            `session ${quoteId(sessionId)} opened` +
              (requested !== undefined && requested !== sessionId
                ? ` (asked for ${quoteId(requested)}, already open)`
                : ''),
          );
        },
        // Not awaited: the DELETE's answer must not wait for a compile to drain.
        onsessionclosed: () => void closeSession(s, 'ended by the client'),
      });
      const s: Session = {
        sessionId,
        deviceId: principalOf(req),
        scope,
        server,
        transport,
        openStreams: 0,
        hadStream: false,
        inflight: 0,
        companion: settings.companion === true,
        yields: settings.yields === true,
      };
      // Set before `connect`, which chains its own handler after this one.
      transport.onclose = () => void closeSession(s, 'transport closed');
      if (!deviceIsPaired(req)) {
        await server.close().catch(() => {});
        await scope.close();
        return sendRpcError(res, 401, 'This phone is not paired with this daemon.');
      }
      try {
        await server.connect(transport);
        await transport.handleRequest(req, res, body);
      } catch (err) {
        await closeSession(s, 'initialize failed');
        throw err;
      }
      if (!deviceIsPaired(req)) {
        // Revocation may have happened while the initialize was in flight, before the session
        // reached the routing map and was visible to removeRemoteDevice.
        await closeSession(s, 'device revoked');
      } else if (transport.sessionId === undefined || !sessions.has(transport.sessionId)) {
        // The initialize failed (the transport answered with the error): nothing to keep open.
        await closeSession(s, 'initialize failed');
      } else if (stopping) {
        // `stop` began while this session was being set up; it will not see it otherwise.
        await closeSession(s, 'server stopping');
      }
    } finally {
      releaseReservation(req, reservation);
      opening.delete(settled);
      done();
      scheduleIdleExit();
    }
  };

  const stop = (reason: string): Promise<void> => {
    stopping ??= (async () => {
      clearTimeout(idleExitTimer);
      log(`stopping (${reason})`);
      const deadlineTimer = setTimeout(passStopDeadline, STOP_DRAIN_MS);
      deadlineTimer.unref?.();
      try {
        // Stop new remote work and break its active streams before draining the sessions they own.
        for (const streams of remoteChatStreams.values()) {
          for (const cleanup of [...streams]) cleanup();
        }
        remoteChatStreams.clear();
        await remote?.close().catch(() => {});
        remote = undefined;
        remoteControl = undefined;
        // An initialize under way finishes (and, seeing `stopping`, closes itself) before the rest.
        await Promise.all([...opening]);
        await Promise.all(openSessions().map((s) => closeSession(s, 'server stopping')));
        // A DELETE/revocation may already have removed a session from the maps while its writes
        // drain. It is no longer in openSessions(), but the lock must not be released before it ends.
        await Promise.all([...closingSessions]);
      } finally {
        clearTimeout(deadlineTimer);
      }
      await new Promise<void>((r) => {
        httpServer.close(() => r());
        httpServer.closeAllConnections();
      });
      // Their own listeners: left open, they would keep the process alive past its lock.
      await shared.viewer.close().catch(() => {});
      await shared.credentialPortal.close().catch(() => {});
      await removeDaemonInfo(config.workspaceRoot, processNonce).catch(() => {});
      releaseLock();
    })();
    return stopping;
  };

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(opts.port ?? 0, '127.0.0.1', () => {
      httpServer.off('error', reject);
      resolve();
    });
  });
  const address = httpServer.address();
  port = typeof address === 'object' && address ? address.port : 0;
  httpServer.requestTimeout = 0; // a tool call (a compile) may run for minutes on an open request

  if (opts.tailscale) {
    const control = new TailscaleRemote({
      ...opts.tailscale,
      workspaceRoot: config.workspaceRoot,
      target: { port, token },
      log: (line) => log(`tailscale: ${line}`),
    });
    remote = control;
    try {
      const status = await control.start();
      remoteControl = {
        status: () => control.status(),
        pairing: () => control.pairing(),
        removeDevice: removeRemoteDevice,
      };
      log(
        `direct MCP is on ${status.url} (Tailscale only; ` +
          `${remoteReadOnly ? 'read-only preview' : 'full'}; do not forward this port)`,
      );
      if (status.devices.length === 0) {
        const pairing = control.pairing();
        log(
          'Pair the iPhone with this one-time link (10 minutes):\n' +
            `${qrTerminal(pairing.link)}${pairing.link}`,
        );
      }
    } catch (err) {
      await control.close().catch(() => {});
      remote = undefined;
      remoteControl = undefined;
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections();
      });
      throw err;
    }
  }

  const info: DaemonInfo = {
    pid: process.pid,
    processNonce,
    port,
    token,
    version: getServerVersion(),
    buildPath,
    buildId,
    startedAt: new Date().toISOString(),
  };
  try {
    await writeDaemonInfo(config.workspaceRoot, info);
  } catch (err) {
    await remote?.close().catch(() => {});
    remote = undefined;
    remoteControl = undefined;
    await new Promise<void>((r) => {
      httpServer.close(() => r());
      httpServer.closeAllConnections();
    });
    throw err;
  }
  log(
    `daemon ready on 127.0.0.1:${port} for workspace ${quoteId(config.workspaceRoot)}` +
      (opts.keepAlive ? ' (keep-alive)' : ''),
  );
  scheduleIdleExit();

  return {
    port,
    token,
    url: `http://127.0.0.1:${port}/mcp`,
    ...(remoteControl ? { remote: remoteControl } : {}),
    info,
    sessionIds: () => openSessions().map((s) => s.sessionId),
    stop,
    stopped: Promise.resolve(),
  };
}

/** The body as text, or `'too-large'` once it passes `cap` bytes (the rest is not read). */
function readBody(req: http.IncomingMessage, cap: number): Promise<string | 'too-large'> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > cap) {
        resolve('too-large');
        req.removeAllListeners('data');
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function parseByteRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | 'invalid' | null {
  if (header === undefined) return null;
  if (size <= 0) return 'invalid';
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return 'invalid';
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return 'invalid';
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'invalid';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(rawStart);
  const end = rawEnd ? Number(rawEnd) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return 'invalid';
  if (start < 0 || start >= size || end < start) return 'invalid';
  return { start, end: Math.min(end, size - 1) };
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

function sendRpcError(
  res: http.ServerResponse,
  status: number,
  message: string,
  code = -32000,
): void {
  sendJson(res, status, { jsonrpc: '2.0', error: { code, message }, id: null });
}
