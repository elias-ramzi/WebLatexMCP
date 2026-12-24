import type { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import {
  isInitializeRequest,
  isJSONRPCRequest,
  type JSONRPCMessage,
  type RequestId,
} from '@modelcontextprotocol/server';
import { HEADER_CLIENT_ENV, HEADER_CREDENTIALS } from '../daemon/sessionHeaders.js';

/**
 * The stdio proxy's relay (docs/design/shared-server.md §9.1): JSON-RPC from the client's stdin to
 * the daemon over Streamable HTTP and back, nothing else — it never reads tool arguments or
 * results. stdout carries only relayed messages; every log line goes to `log` (stderr).
 *
 * Reconnect: when a send fails, or the event stream errors and the daemon no longer answers, the
 * relay asks for a daemon once more (`reconnect`, which restarts it), replays the cached
 * `initialize` under the same session headers — so the session id, and with it the session's
 * shadow and the ownership of its edits, survives — and answers every request still waiting with
 * an error saying the server restarted. A daemon lost again within `RESTART_AGAIN_MS` of a
 * restart ends the relay; a later loss is restarted like the first.
 */

export interface Endpoint {
  url: string;
  token: string;
}

export interface RelayOptions {
  stdin: Readable;
  stdout: Writable;
  /** Per-connection headers (`sessionRequestHeaders`), sent with every request. */
  headers: Record<string, string>;
  /** The daemon to relay to first. */
  endpoint: Endpoint;
  /** Find or start a daemon after the first one went away. */
  reconnect: () => Promise<Endpoint>;
  /** Whether the current daemon still answers (after an event-stream error, or a dropped hold). */
  isAlive: () => Promise<boolean>;
  log: (line: string) => void;
  /** Called once with the function that ends the relay (DELETE, then close): wire signals to it. */
  onStop?: (stop: () => void) => void;
  /** First wait before holding again after a hold drops (`HOLD_RETRY_MS`; a test seam). */
  holdRetryMs?: number;
  /** `RESTART_AGAIN_MS` (a test seam). */
  restartAgainMs?: number;
}

/**
 * A daemon lost again within this long of the relay's last restart is taken to be crashing on
 * something this session sends (the replayed `initialize`, a request it retries), and the relay
 * gives up rather than restart it in a loop. A loss after that is a new one and gets its own
 * restart: the relay used to give up on any second loss, so a `daemon restart --force` hours after
 * an earlier one cut off every session that had lived through both.
 */
export const RESTART_AGAIN_MS = 60_000;

/**
 * The first wait before a dropped hold is opened again, doubled after each hold that dropped
 * within a minute, up to `HOLD_RETRY_MAX_MS`.
 */
export const HOLD_RETRY_MS = 1_000;
const HOLD_RETRY_MAX_MS = 30_000;
/** A hold that lasted this long dropped for a reason of its own: start the backoff again. */
const HOLD_SETTLED_MS = 60_000;

/** The id the relay's own replayed `initialize` carries; never one a client would pick. */
const REPLAY_ID = 'web-latex-mcp-proxy-replay';

export const RESTARTED_MESSAGE =
  'The shared web-latex-mcp server restarted while this request was running; retry it.';

export class RelayEndedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RelayEndedError';
  }
}

/**
 * Hold a connection open on the daemon (`GET /hold`) until `signal` aborts: the 2026-07-28
 * stand-in for the 2025 GET stream, which keeps this connection's session from going idle while
 * the proxy runs (`HEADER_CONNECTION`, src/daemon/sessionHeaders.ts).
 *
 * A hold that drops while the same daemon still answers (`stillServed`) is opened again, after
 * `retryMs`, doubling per quick drop: without it the session closed a minute after the drop and
 * reopened with nothing in memory (the out-of-band-edit baselines, finished tasks). A daemon of a
 * build before this fix sends nothing on a hold, and `fetch` drops a body silent for 5 minutes,
 * so this is what keeps such a daemon's session open. A daemon that is gone is left to the relay's
 * restart, which holds again itself. A refusal (a build before #288 answers 404) ends it: a 2025
 * session keeps itself alive through the SDK's own GET stream. Failures are only ever logged.
 */
async function holdConnection(
  endpoint: Endpoint,
  headers: Record<string, string>,
  signal: AbortSignal,
  log: (line: string) => void,
  stillServed: () => Promise<boolean>,
  retryMs: number,
): Promise<void> {
  let wait = retryMs;
  while (!signal.aborted) {
    const heldFrom = Date.now();
    try {
      const res = await fetch(new URL('/hold', endpoint.url), {
        headers: { ...headers, authorization: `Bearer ${endpoint.token}` },
        signal,
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return;
      }
      // Only keep-alive newlines come on it: read until the daemon (or `signal`) ends it.
      for await (const _chunk of res.body ?? []) {
        /* drained */
      }
    } catch (err) {
      if (signal.aborted) return;
      log(`relay: hold: ${(err as Error).message}`);
    }
    if (signal.aborted || !(await stillServed().catch(() => false))) return;
    if (Date.now() - heldFrom >= HOLD_SETTLED_MS) wait = retryMs;
    await delay(wait, undefined, { signal }).catch(() => {});
    wait = Math.min(wait * 2, HOLD_RETRY_MAX_MS);
  }
}

/**
 * Headers omitted from control requests (`GET /hold`, connection `DELETE`): neither endpoint calls
 * `parseSessionHeaders`. `makeHttp` keeps the full header set because `initialize`,
 * `server/discover`, `openModern` (including reopen after idle or restart), and replayed
 * `initialize` all read them.
 */
const TRIMMED_CONTROL_HEADERS = new Set([HEADER_CREDENTIALS, HEADER_CLIENT_ENV]);

function controlHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (TRIMMED_CONTROL_HEADERS.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

/** Relay until the client closes stdin (resolves) or the daemon is lost twice (rejects). */
export async function runRelay(opts: RelayOptions): Promise<void> {
  const stdio = new StdioServerTransport(opts.stdin, opts.stdout);
  const sessionControlHeaders = controlHeaders(opts.headers);
  let endpoint = opts.endpoint;
  /** Hold this connection on the current daemon until the returned controller aborts. */
  const startHold = (): AbortController => {
    const controller = new AbortController();
    void holdConnection(
      endpoint,
      sessionControlHeaders,
      controller.signal,
      opts.log,
      opts.isAlive,
      opts.holdRetryMs ?? HOLD_RETRY_MS,
    );
    return controller;
  };
  let hold: AbortController | undefined;
  let initRequest: JSONRPCMessage | undefined;
  /** Whether the daemon answered the client's own `initialize`. */
  let initAnswered = false;
  let initializedNote: JSONRPCMessage | undefined;
  let protocolVersion: string | undefined;
  /**
   * Client requests handed to a daemon and not yet answered, with the transport that carried them.
   * Only these can be lost with a daemon; a request queued behind a restart was never sent and is
   * sent to the new one instead — telling the client to retry it would run it twice.
   */
  const inflight = new Map<RequestId, StreamableHTTPClientTransport>();
  /** When the last restart reconnected (`RESTART_AGAIN_MS`). */
  let restartedAt: number | undefined;
  let restarting: Promise<void> | undefined;
  let ended = false;
  let finish!: () => void;
  let fail!: (err: Error) => void;
  const done = new Promise<void>((res, rej) => {
    finish = res;
    fail = rej;
  });
  let replayAnswered: ((m: JSONRPCMessage) => void) | undefined;

  const answerWithError = (id: RequestId, message: string): void => {
    void stdio.send({ jsonrpc: '2.0', id, error: { code: -32000, message } }).catch(() => {});
  };

  const makeHttp = (endpoint: Endpoint): StreamableHTTPClientTransport => {
    const t = new StreamableHTTPClientTransport(new URL(endpoint.url), {
      requestInit: { headers: { ...opts.headers, authorization: `Bearer ${endpoint.token}` } },
    });
    t.onmessage = (message) => {
      if (t !== http) return; // a transport being replaced
      if ('id' in message && !('method' in message)) {
        if (message.id === REPLAY_ID) {
          replayAnswered?.(message);
          return; // the client never asked for this one
        }
        if (initRequest && 'id' in initRequest && message.id === initRequest.id) {
          initAnswered = true;
          const v = (message as { result?: { protocolVersion?: unknown } }).result?.protocolVersion;
          if (typeof v === 'string') {
            protocolVersion = v;
            t.setProtocolVersion(v);
          }
        }
        if (message.id !== null && message.id !== undefined) inflight.delete(message.id);
      }
      void stdio.send(message).catch(() => {});
    };
    t.onerror = (err) => {
      if (t !== http || ended) return;
      opts.log(`relay: ${err.message}`);
      // An event stream that broke may mean the daemon is gone; it is only restarted if so.
      void opts
        .isAlive()
        .catch(() => false)
        .then((alive) => (alive ? undefined : restart()))
        .catch(() => {});
    };
    return t;
  };

  let http = makeHttp(opts.endpoint);
  await http.start();
  hold = startHold();

  const restart = (): Promise<void> => {
    restarting ??= (async () => {
      if (ended) return;
      const window = opts.restartAgainMs ?? RESTART_AGAIN_MS;
      if (restartedAt !== undefined && Date.now() - restartedAt < window) {
        end(
          new RelayEndedError(
            `the shared server was lost again within ${Math.round(window / 1000)} s of a ` +
              'restart; giving up',
          ),
        );
        return;
      }
      opts.log('relay: the shared server went away; restarting it');
      const old = http;
      const initId = initRequest && 'id' in initRequest ? initRequest.id : undefined;
      try {
        endpoint = await opts.reconnect();
        http = makeHttp(endpoint);
        await old.close().catch(() => {});
        await http.start();
        hold?.abort();
        hold = startHold();
        if (initRequest && !initAnswered) {
          // The client's own initialize was lost: send it again, as itself, so its answer reaches
          // the client — a client does not retry an initialize.
          inflight.set(initId as RequestId, http);
          await http.send(initRequest);
        } else if (initRequest) {
          const answered = new Promise<JSONRPCMessage>((r) => (replayAnswered = r));
          await http.send({ ...(initRequest as object), id: REPLAY_ID } as JSONRPCMessage);
          let timer: NodeJS.Timeout | undefined;
          const answer = await Promise.race([
            answered,
            new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), 15_000))),
          ]);
          clearTimeout(timer);
          replayAnswered = undefined;
          if (!answer || 'error' in answer) {
            throw new Error('the restarted server refused the session');
          }
          if (protocolVersion) http.setProtocolVersion(protocolVersion);
          if (initializedNote) await http.send(initializedNote);
        }
        restartedAt = Date.now();
      } catch (err) {
        end(new RelayEndedError(`could not restart the shared server: ${(err as Error).message}`));
        return;
      } finally {
        restarting = undefined;
      }
      // What the lost server was running will not be answered: say so, so the client can retry.
      for (const [id, carrier] of [...inflight]) {
        if (carrier !== old) continue;
        inflight.delete(id);
        answerWithError(id, RESTARTED_MESSAGE);
      }
      opts.log('relay: reconnected; the session id is unchanged');
    })();
    return restarting;
  };

  const end = (err?: Error): void => {
    if (ended) return;
    ended = true;
    hold?.abort();
    if (err) opts.log(`relay: ${err.message}`);
    void (async () => {
      // Always end the session on the daemon, so its scope closes now rather than when idle: a
      // 2025 session by its id, a 2026 one by this proxy's connection (a no-op for the other).
      await http.terminateSession().catch(() => {});
      await fetch(endpoint.url, {
        method: 'DELETE',
        headers: { ...sessionControlHeaders, authorization: `Bearer ${endpoint.token}` },
        signal: AbortSignal.timeout(5_000),
      })
        .then((res) => res.body?.cancel())
        .catch(() => {});
      await http.close().catch(() => {});
      await stdio.close().catch(() => {});
      if (err) fail(err);
      else finish();
    })();
  };

  stdio.onmessage = (message) => {
    if (ended) return;
    if (isInitializeRequest(message)) initRequest = message;
    else if ('method' in message && message.method === 'notifications/initialized') {
      initializedNote = message;
    }
    const send = async (): Promise<void> => {
      if (restarting) await restarting;
      if (ended) return;
      const carrier = http;
      if (isJSONRPCRequest(message)) inflight.set(message.id, carrier);
      try {
        await carrier.send(message);
      } catch (err) {
        if (ended) return;
        const reason = (err as Error).message;
        opts.log(`relay: send failed: ${reason}`);
        if (await opts.isAlive().catch(() => false)) {
          // The daemon answers: it refused this message (a body over its cap, say). Pass that
          // on; the session is fine and must not be re-opened under another id.
          if (isJSONRPCRequest(message) && inflight.get(message.id) === carrier) {
            inflight.delete(message.id);
            answerWithError(message.id, `The shared server refused this request: ${reason}`);
          }
          return;
        }
        // Gone: `restart` answers this request with the others the lost server held.
        await restart();
      }
    };
    void send().catch((err) => {
      opts.log(`relay: send error: ${(err as Error).message}`);
    });
  };
  stdio.onclose = () => end();
  // The SDK's stdio transport never notices its input ending: the client closing stdin (or
  // exiting) is the proxy's cue to end the session on the daemon.
  opts.stdin.once('end', () => end());
  opts.stdin.once('close', () => end());
  // A proxy killed by a signal ends its session too (the caller wires the signals).
  opts.onStop?.(() => end());
  stdio.onerror = (err) => opts.log(`relay: stdin: ${err.message}`);
  await stdio.start();
  return done;
}
