import { Client } from '@modelcontextprotocol/client';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { getServerVersion } from '../lib/version.js';
import { credentialVarNames, daemonSpawnEnv, sessionRequestHeaders } from '../proxy/clientEnv.js';
import { autostartDaemon, findDaemon, type FoundDaemon } from '../proxy/discovery.js';
import {
  HEADER_APPROVALS,
  HEADER_COMPANION_OF,
  HEADER_SESSION,
  HEADER_YIELDS,
} from '../daemon/sessionHeaders.js';
import type { DaemonEndpoint } from './chatEngine.js';
import { UiInputError } from './paperMeta.js';

/**
 * The UI server's own MCP session on the shared server: it lists and registers projects and asks
 * for the viewer's URL through the same tools a client uses, so every guard of theirs applies.
 * The daemon is found as the proxy finds it (`daemon.json` + `/health`), started when none runs,
 * and found again after it restarts (new port, new token).
 */

export interface ToolAnswer {
  structured: Record<string, unknown> | undefined;
  text: string;
  isError: boolean;
}

export interface CallOptions {
  /** Call once more on a fresh connection when this one was lost (default true). */
  retry?: boolean;
  /** How long to wait for the answer (default {@link CALL_TIMEOUT_MS}). */
  timeoutMs?: number;
}

/** A clone or a compile takes minutes; the SDK's own default gives up after one. */
const CALL_TIMEOUT_MS = 20 * 60_000;
/** How long a refused connection is not tried again: an open page asks every couple of seconds. */
const REFUSED_MS = 15_000;

export interface DaemonClientOptions {
  workspaceRoot: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  /**
   * Accompany this session instead of being the UI's own (`SessionOptions.companion`): what is
   * written through this client is that session's. A shared server too old to know the header would
   * make it a session of its own, and the edits nobody's commit: the connection is then refused.
   */
  companionOf?: string;
  /** Test seams. */
  find?: (workspaceRoot: string) => Promise<FoundDaemon | undefined>;
  start?: (workspaceRoot: string, env: NodeJS.ProcessEnv) => Promise<FoundDaemon>;
}

export const UI_SERVER_SESSION = 'ui-server';

export class DaemonClient {
  private found: FoundDaemon | undefined;
  private client: Client | undefined;
  private transport: StreamableHTTPClientTransport | undefined;
  private connecting: Promise<Client> | undefined;
  private refused: { at: number; err: Error } | undefined;

  constructor(private readonly opts: DaemonClientOptions) {}

  /** The daemon answering now, started if none does. */
  async daemon(): Promise<FoundDaemon> {
    const find = this.opts.find ?? findDaemon;
    const now = await find(this.opts.workspaceRoot);
    if (now) {
      if (this.found && this.found.info.processNonce !== now.info.processNonce) this.drop();
      this.found = now;
      return now;
    }
    this.drop();
    const names = credentialVarNames(this.opts.env, this.opts.workspaceRoot);
    const env = daemonSpawnEnv(this.opts.env, this.opts.workspaceRoot, names, this.opts.cwd);
    const start =
      this.opts.start ??
      ((ws: string, e: NodeJS.ProcessEnv) => autostartDaemon({ workspaceRoot: ws, env: e }));
    this.found = await start(this.opts.workspaceRoot, env);
    return this.found;
  }

  async endpoint(): Promise<DaemonEndpoint> {
    const d = await this.daemon();
    return { url: `http://127.0.0.1:${d.info.port}/mcp`, token: d.info.token };
  }

  /**
   * Forget the connection; `end` also closes the session on the daemon (DELETE), which a plain
   * `close()` does not do — the daemon would count it open until its idle timeout.
   *
   * A connection being made is left alone: `connect` drops the one before through `daemon()`, and
   * calls that fail together must all wait for the one new connection. Two made at once would leave
   * one open that nothing closes, and the UI would not exit.
   */
  private drop(end = false): Promise<void> {
    const c = this.client;
    const t = this.transport;
    this.client = undefined;
    this.transport = undefined;
    return (async () => {
      if (end && t) await t.terminateSession().catch(() => undefined);
      await c?.close().catch(() => undefined);
    })();
  }

  private async connect(): Promise<Client> {
    if (this.client) return this.client;
    this.connecting ??= this.open().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private async open(): Promise<Client> {
    if (this.refused && performance.now() - this.refused.at < REFUSED_MS) throw this.refused.err;
    const { companionOf } = this.opts;
    const ep = await this.endpoint();
    const names = credentialVarNames(this.opts.env, this.opts.workspaceRoot);
    const headers: Record<string, string> = {
      ...sessionRequestHeaders(this.opts.env, names),
      authorization: `Bearer ${ep.token}`,
      ...(companionOf !== undefined
        ? { [HEADER_COMPANION_OF]: companionOf, [HEADER_APPROVALS]: 'flag' }
        : { [HEADER_SESSION]: UI_SERVER_SESSION }),
      [HEADER_YIELDS]: '1',
    };
    const transport = new StreamableHTTPClientTransport(new URL(ep.url), {
      requestInit: { headers },
    });
    const client = new Client({ name: 'web-latex-mcp-ui', version: getServerVersion() });
    await client.connect(transport);
    if (companionOf !== undefined) {
      const info = await client.callTool({ name: 'server_info', arguments: {} });
      const { sessionId } = (info.structuredContent ?? {}) as { sessionId?: unknown };
      if (sessionId !== companionOf) {
        await transport.terminateSession().catch(() => undefined);
        await client.close().catch(() => undefined);
        const err = new UiInputError(
          'Editing needs a newer shared server than the one running. It is replaced by itself once ' +
            'no session uses it; `web-latex-mcp daemon restart --force` does it now.',
        );
        this.refused = { at: performance.now(), err };
        throw err;
      }
    }
    this.client = client;
    this.transport = transport;
    return client;
  }

  /** Call a tool; once more on a fresh connection if the daemon went away meanwhile. */
  async call(
    name: string,
    args: Record<string, unknown> = {},
    opts: CallOptions = {},
  ): Promise<ToolAnswer> {
    for (let attempt = 0; ; attempt++) {
      let client: Client | undefined;
      try {
        client = await this.connect();
        const res = (await client.callTool(
          { name, arguments: args },
          { timeout: opts.timeoutMs ?? CALL_TIMEOUT_MS },
        )) as {
          content?: Array<{ type?: string; text?: string }>;
          structuredContent?: Record<string, unknown>;
          isError?: boolean;
        };
        return {
          structured: res.structuredContent,
          text: (res.content ?? [])
            .filter((c) => c.type === 'text')
            .map((c) => c.text ?? '')
            .join('\n'),
          isError: res.isError === true,
        };
      } catch (err) {
        // Only the connection this call used: another call may have made a new one since.
        if (client && client === this.client) void this.drop();
        if (attempt >= 1 || opts.retry === false) throw err;
      }
    }
  }

  /** End the session on the daemon and close the connection. */
  async close(): Promise<void> {
    await this.connecting?.catch(() => undefined);
    await this.drop(true);
  }
}
