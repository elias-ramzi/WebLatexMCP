import { loadConfig, quoteEnvValue } from '../config.js';
import { CredentialResolver, loadIdentity } from '../services/auth.js';
import { ProjectRegistry } from '../services/projectRegistry.js';
import { stampLines } from '../lib/stampedLines.js';
import { startDaemon, type RunningDaemon } from './daemon.js';

/**
 * `web-latex-mcp serve [--keep-alive] [--port <n>] [--tailscale [<address>]]`: run the daemon in
 * the foreground until it is stopped (`/shutdown`, SIGINT/SIGTERM, or idleness unless kept alive).
 * Logs go to stderr, each line time-stamped (`stampLines`); stdout stays empty. `--tailscale`
 * enables the separate direct-MCP listener and implies `--keep-alive`.
 */

export const SERVE_USAGE =
  '  npx web-latex-mcp serve [--keep-alive] [--port <n>]\n' +
  '      run one shared server (Streamable HTTP on 127.0.0.1) for every session on the\n' +
  '      workspace; without --keep-alive it exits after 30 minutes with no open session\n' +
  '  npx web-latex-mcp serve --tailscale [<tailscale-ipv4>] [--tailscale-port <n>] [--tailscale-read-only]\n' +
  '      also serve direct MCP over Tailscale (port 7798 by default), with separate phone\n' +
  '      pairing; --tailscale-read-only restricts it to the read-only preview surface.\n' +
  '      This implies --keep-alive and never enables LAN or public access\n';

export interface ServeArgs {
  keepAlive: boolean;
  port?: number;
  /** `''` asks the local Tailscale CLI for the address. */
  tailscale?: string;
  tailscalePort?: number;
  tailscaleReadOnly?: boolean;
}

/** Parse `serve`'s arguments; a string is the refusal. */
export function parseServeArgs(args: string[], env: NodeJS.ProcessEnv): ServeArgs | string {
  const out: ServeArgs = { keepAlive: false };
  let portText = env.WEB_LATEX_MCP_PORT?.trim() || undefined;
  let portSource = 'WEB_LATEX_MCP_PORT';
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--keep-alive') out.keepAlive = true;
    else if (arg === '--tailscale-read-only') out.tailscaleReadOnly = true;
    else if (arg === '--tailscale') {
      const value = args[i + 1];
      out.tailscale = value !== undefined && !value.startsWith('-') ? (i++, value) : '';
    } else if (arg === '--port' || arg === '--tailscale-port') {
      const value = args[++i];
      if (value === undefined) return `${arg} needs a value.`;
      const n = /^\d{1,5}$/.test(value) ? Number(value) : NaN;
      if (!Number.isInteger(n) || n < 1 || n > 65535) {
        return `${arg} ${quoteEnvValue(value)} is not a port (1-65535).`;
      }
      if (arg === '--port') {
        portText = value;
        portSource = '--port';
      } else out.tailscalePort = n;
    } else return `Unknown argument to serve: ${quoteEnvValue(arg ?? '')}.`;
  }
  if (portText !== undefined) {
    const n = /^\d{1,5}$/.test(portText) ? Number(portText) : NaN;
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
      return `${portSource} ${quoteEnvValue(portText)} is not a port (1-65535).`;
    }
    out.port = n;
  }
  if (out.tailscalePort !== undefined && out.tailscale === undefined) {
    return '--tailscale-port goes with --tailscale.';
  }
  if (out.tailscaleReadOnly && out.tailscale === undefined) {
    return '--tailscale-read-only goes with --tailscale.';
  }
  return out;
}

export async function runServe(
  args: string[],
  io: { env: NodeJS.ProcessEnv; err: (text: string) => void; out?: (text: string) => void },
): Promise<number> {
  const parsed = parseServeArgs(args, io.env);
  if (typeof parsed === 'string') {
    io.err(`${parsed}\n\nUsage:\n${SERVE_USAGE}`);
    return 2;
  }
  process.env.GIT_TERMINAL_PROMPT ??= '0';
  process.env.GCM_INTERACTIVE ??= 'never';
  // Every line this process writes from here on, the daemon's log, carries its time.
  stampLines(process.stderr);

  let daemon: RunningDaemon;
  try {
    const config = loadConfig(io.env);
    if (config.envProjectIds && config.envProjectIds.length > 0) {
      // A daemon serves every client; one client's env list would leak to the rest (Q2).
      io.err(
        '[web-latex-mcp] WEB_LATEX_MCP_PROJECTS is set in the daemon environment; those projects ' +
          'apply to every session. Prefer `web-latex-mcp import-env-projects` to register them.\n',
      );
    }
    daemon = await startDaemon({
      config,
      env: io.env,
      credentials: new CredentialResolver(io.env),
      identity: loadIdentity(io.env),
      registry: new ProjectRegistry(config.workspaceRoot),
      // A paired phone is a persistent remote client, not a reason for the service to disappear
      // after the daemon's ordinary half-hour idle timeout.
      keepAlive: parsed.keepAlive || parsed.tailscale !== undefined,
      ...(parsed.port !== undefined ? { port: parsed.port } : {}),
      ...(parsed.tailscale !== undefined
        ? {
            tailscale: {
              ...(parsed.tailscale ? { address: parsed.tailscale } : {}),
              ...(parsed.tailscalePort !== undefined ? { port: parsed.tailscalePort } : {}),
              ...(parsed.tailscaleReadOnly ? { readOnly: true } : {}),
            },
          }
        : {}),
    });
  } catch (err) {
    io.err(`web-latex-mcp serve: ${(err as Error).message}\n`);
    return 1;
  }
  const onSignal = (signal: string) => () => void daemon.stop(`${signal}`);
  process.once('SIGINT', onSignal('SIGINT'));
  process.once('SIGTERM', onSignal('SIGTERM'));
  await daemon.stopped;
  return 0;
}
