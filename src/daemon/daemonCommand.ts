import { resolveWorkspace } from '../config.js';
import { quoteId } from '../lib/projectId.js';
import { qrTerminal } from '../lib/qr.js';
import { credentialVarNames, daemonSpawnEnv } from '../proxy/clientEnv.js';
import { autostartDaemon, findDaemon, shutdownDaemon, waitGone } from '../proxy/discovery.js';
import { HEADER_DEFAULT_PROJECT, HEADER_SESSION } from './sessionHeaders.js';
import type { TailscalePairing, TailscaleRemoteStatus } from './tailscaleRemote.js';

/**
 * `web-latex-mcp daemon status | stop [--force] | restart [--force] | headers | pair | devices |
 * unpair <id>`: manage the workspace's shared server from a shell. Prints to stdout; never prints
 * the loopback token, a device token, or a stored hash.
 */

export const DAEMON_USAGE =
  '  npx web-latex-mcp daemon status | stop [--force] | restart [--force] | headers\n' +
  "      show, stop or restart the workspace's shared server; --force stops it even with\n" +
  '      sessions open; headers prints the JSON headers a direct HTTP client needs\n' +
  '  npx web-latex-mcp daemon pair | devices | unpair <device-id>\n' +
  '      manage the separate direct-MCP Tailscale pairings (loopback administration only)\n';

type Found = NonNullable<Awaited<ReturnType<typeof findDaemon>>>;

class ControlError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number,
  ) {
    super(message);
    this.name = 'ControlError';
  }
}

async function control(
  found: Found,
  method: string,
  path: string,
  body?: unknown,
): Promise<unknown> {
  const response = await fetch(`http://127.0.0.1:${found.info.port}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${found.info.token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(5_000),
  });
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    parsed = undefined;
  }
  if (!response.ok) {
    const message = (parsed as { error?: unknown } | undefined)?.error;
    throw new ControlError(
      typeof message === 'string' ? message : `the daemon answered ${response.status}`,
      response.status,
    );
  }
  return parsed;
}

async function remoteStatus(found: Found): Promise<TailscaleRemoteStatus | undefined> {
  try {
    const status = (await control(found, 'GET', '/remote/status')) as
      | (Partial<TailscaleRemoteStatus> & { on?: boolean })
      | undefined;
    if (status?.on === false) return undefined;
    if (status?.on === true && typeof status.url === 'string' && Array.isArray(status.devices)) {
      return status as TailscaleRemoteStatus;
    }
    throw new Error('the daemon returned an invalid direct-MCP status');
  } catch (err) {
    // Only an explicit missing route means an older daemon. Timeouts, 500s and malformed answers
    // are unknown, not permission to restart without the listener's configuration.
    if (err instanceof ControlError && err.httpStatus === 404) return undefined;
    throw err;
  }
}

export async function runDaemonCommand(
  args: string[],
  io: { env: NodeJS.ProcessEnv; cwd: string; out: (t: string) => void; err: (t: string) => void },
): Promise<number> {
  const [action, ...rest] = args;
  const actions = ['status', 'stop', 'restart', 'headers', 'pair', 'devices', 'unpair'];
  const validRest =
    action === 'unpair'
      ? rest.length === 1 && !rest[0]!.startsWith('-')
      : action === 'pair' || action === 'devices'
        ? rest.length === 0
        : rest.every((arg) => arg === '--force');
  if (!actions.includes(action ?? '') || !validRest) {
    io.err(`Usage:\n${DAEMON_USAGE}`);
    return 2;
  }
  const force = rest.includes('--force');
  let workspace: string;
  try {
    workspace = resolveWorkspace(io.env.WEB_LATEX_MCP_WORKSPACE, io.cwd);
  } catch (err) {
    io.err(`web-latex-mcp: ${(err as Error).message}\n`);
    return 1;
  }
  const found = await findDaemon(workspace);

  if (action === 'pair' || action === 'devices' || action === 'unpair') {
    if (!found) {
      io.err(
        `No shared server answers for ${quoteId(workspace)}; start one with \`serve --tailscale\`.\n`,
      );
      return 1;
    }
    try {
      if (action === 'pair') {
        const pairing = (await control(found, 'POST', '/remote/pairing')) as TailscalePairing;
        io.out(`${qrTerminal(pairing.link)}${pairing.link}\n`);
      } else if (action === 'devices') {
        const status = (await control(found, 'GET', '/remote/devices')) as {
          devices?: Array<{ id: string; name: string; pairedAt: string; lastSeenAt?: string }>;
        };
        const devices = status.devices ?? [];
        if (devices.length === 0) io.out('No phones are paired for direct MCP.\n');
        for (const device of devices) {
          io.out(
            `${device.id}  ${device.name}  paired ${device.pairedAt}` +
              `${device.lastSeenAt ? `  last seen ${device.lastSeenAt}` : ''}\n`,
          );
        }
      } else {
        const id = rest[0]!;
        await control(found, 'POST', '/remote/devices/remove', { id });
        io.out(`Removed direct-MCP pairing ${quoteId(id)}.\n`);
      }
      return 0;
    } catch (err) {
      io.err(`web-latex-mcp daemon ${action}: ${(err as Error).message}\n`);
      return 1;
    }
  }

  if (action === 'headers') {
    // For a client connecting over HTTP directly (Claude Code's `headersHelper`): the bearer token,
    // read from daemon.json, and this client's session settings. The token is printed on purpose,
    // to stdout only, for the user who can already read daemon.json.
    if (!found) {
      io.err(
        `No shared server answers for ${quoteId(workspace)}; start one (\`serve --keep-alive\`).\n`,
      );
      return 1;
    }
    const headers: Record<string, string> = { Authorization: `Bearer ${found.info.token}` };
    const session = io.env.WEB_LATEX_MCP_SESSION?.trim();
    if (session) headers[HEADER_SESSION] = session;
    const project = io.env.WEB_LATEX_MCP_DEFAULT_PROJECT?.trim();
    if (project) headers[HEADER_DEFAULT_PROJECT] = project;
    io.out(`${JSON.stringify(headers)}\n`);
    return 0;
  }

  if (action === 'status') {
    if (!found) {
      io.out(`No shared server answers for ${quoteId(workspace)}.\n`);
      return 1;
    }
    const h = found.health;
    let remote: TailscaleRemoteStatus | undefined;
    try {
      remote = await remoteStatus(found);
    } catch (err) {
      io.err(
        `web-latex-mcp daemon status: could not confirm direct-MCP state: ${(err as Error).message}\n`,
      );
      return 1;
    }
    io.out(
      `Shared server for ${quoteId(workspace)}: pid ${h.pid}, 127.0.0.1:${found.info.port}, ` +
        `version ${h.version}, ${h.sessions} open session${h.sessions === 1 ? '' : 's'}` +
        `${h.keepAlive ? ', keep-alive' : ''}` +
        `${h.replaceRequested ? ', to be replaced by a newer build once idle' : ''}` +
        `${remote ? `, direct MCP ${remote.url}, ${remote.devices.length} paired phone${remote.devices.length === 1 ? '' : 's'}` : ''}.\n`,
    );
    return 0;
  }

  if (action === 'restart' && found) {
    let remote: TailscaleRemoteStatus | undefined;
    try {
      remote = await remoteStatus(found);
    } catch (err) {
      io.err(
        `web-latex-mcp daemon restart: could not confirm direct-MCP state; the running daemon was left untouched: ${(err as Error).message}\n`,
      );
      return 1;
    }
    if (remote) {
      io.err(
        'web-latex-mcp daemon: this daemon has direct MCP enabled; stop it and start it again ' +
          'with `serve --tailscale` so the listener and its address are preserved.\n',
      );
      return 1;
    }
  }

  if (found) {
    const asked = await shutdownDaemon(found, { force });
    if (asked !== 'stopping') {
      io.err(
        asked === 'busy'
          ? `The shared server has ${found.health.sessions} open session(s) and was left running; ` +
              'pass --force to stop it anyway.\n'
          : `The shared server (pid ${found.health.pid}) did not accept the request to stop.\n`,
      );
      return 1;
    }
    if (!(await waitGone(workspace))) {
      io.err(`The shared server (pid ${found.health.pid}) did not stop within 30 s.\n`);
      return 1;
    }
    io.out(`Stopped the shared server for ${quoteId(workspace)}.\n`);
  } else if (action === 'stop') {
    io.out(`No shared server answers for ${quoteId(workspace)}; nothing to stop.\n`);
    return 0;
  }
  if (action === 'restart') {
    try {
      const names = credentialVarNames(io.env, workspace);
      const started = await autostartDaemon({
        workspaceRoot: workspace,
        env: daemonSpawnEnv(io.env, workspace, names, io.cwd),
      });
      io.out(`Started the shared server: pid ${started.health.pid}, port ${started.info.port}.\n`);
    } catch (err) {
      io.err(`web-latex-mcp: ${(err as Error).message}\n`);
      return 1;
    }
  }
  return 0;
}
