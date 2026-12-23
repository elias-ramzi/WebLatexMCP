import path from 'node:path';
import http from 'node:http';
import { existsSync } from 'node:fs';
import { open as openFile, readFile, rm } from 'node:fs/promises';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolveWorkspace, quoteEnvValue } from '../config.js';
import { openBrowser } from '../lib/openBrowser.js';
import { openAppWindow } from '../lib/appWindow.js';
import { desktopAlert } from '../lib/desktopAlert.js';
import { ChatManager, uiSessionId } from './chatEngine.js';
import { ChatStore } from './chatStore.js';
import { DaemonClient } from './daemonClient.js';
import { PaperMetaStore } from './paperMeta.js';
import { SourceFiles } from './sourceFiles.js';
import {
  ensureUiDir,
  packageRoot,
  readUiInfo,
  removeUiInfo,
  uiDir,
  uiInfoPath,
  writeUiInfo,
} from './uiFiles.js';
import { ApiKeyStore } from './apiKeyStore.js';
import { UiServer, type UiDevState } from './uiServer.js';
import { VoiceService } from './voice.js';
import {
  CHILD_ENV,
  DEV_CHAT,
  DevReloader,
  devSystemPrompt,
  ERROR_ENV,
  findDevRepo,
  liveStep,
  PageWatcher,
  RELOAD_EXIT,
  sourceRev,
  superviseUi,
  SUPERVISOR_ENV,
  TOKEN_ENV,
  WATCH_ENV,
} from './devMode.js';
import {
  BuildWatcher,
  buildEntry,
  defaultLiveDir,
  goodDir,
  keepBuild,
  LIVE_BRANCH,
  liveStatus,
  liveSystemPrompt,
  prepareLive,
  type BuildState,
  type LiveStatus,
} from './liveMode.js';

/**
 * `web-latex-mcp ui [--port <n>] [--no-open] [--to <workspace>] [--dev [--repo <dir>] [--live
 * [<dir>]]]`: the web
 * UI — papers in a sidebar, a Claude chat and the live viewer side by side (docs/ui.md). Runs in
 * the foreground until Ctrl+C. A second launch on the same workspace opens the running one's page
 * instead. `--dev` runs it under a supervisor that restarts it on each new build, with a chat
 * that changes WebLatexMCP itself (`devMode.ts`); with `--live`, the UI runs from a worktree that chat
 * edits in place, shipped as one pull request when the user says so (`liveMode.ts`). `--remote`
 * lets the iPhone app in, by a listener of its own (`remoteAccess.ts`).
 */

export const UI_USAGE =
  '  npx web-latex-mcp ui [--port <n>] [--no-open] [--app] [--detach] [--to <workspace>]\n' +
  '                     [--remote [<address>]] [--remote-port <n>]\n' +
  '                     [--dev [--repo <dir>] [--live [<dir>]]]\n' +
  '      the web UI: your papers and a chat (Claude, Mistral, Codex, or Gemini) beside\n' +
  '      the live PDF; Ctrl+C stops it. --app: in a Chrome/Edge app window.\n' +
  '      --detach: in the background (what the desktop shortcut runs). --remote:\n' +
  '      the iPhone app can connect, from your private networks. --dev: it\n' +
  '      restarts on each new build, and "Improve WebLatexMCP" changes it.\n' +
  '      --live: it runs from a worktree that chat edits in place, shipped on demand\n';

export interface UiIo {
  env: NodeJS.ProcessEnv;
  cwd: string;
  out: (text: string) => void;
  err: (text: string) => void;
  /** The CLI's path as started (default `process.argv[1]`): what `--dev` starts again. */
  entry?: string;
  /** `--detach`'s failure, shown with no terminal (default: a desktop dialog when stderr is no TTY). */
  alert?: (text: string) => Promise<unknown>;
}

interface UiArgs {
  port: number;
  open: boolean;
  /** `--app`: open the page in a Chrome/Edge app window rather than a browser tab. */
  app: boolean;
  /** `--detach`: run in the background, open the page, and return (`web-latex-mcp shortcut`). */
  detach: boolean;
  to?: string;
  dev: boolean;
  repo?: string;
  /** `--live [<dir>]`: `''` when no folder is named (the default one). */
  live?: string;
  /** `--remote [<address>]`: `''` when none is named (every private one). */
  remote?: string;
  remotePort?: number;
}

export function parseUiArgs(args: string[]): UiArgs | string {
  const out: UiArgs = { port: 0, open: true, app: false, detach: false, dev: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--no-open') out.open = false;
    else if (arg === '--open') out.open = true;
    else if (arg === '--app') out.app = true;
    else if (arg === '--detach') out.detach = true;
    else if (arg === '--dev') out.dev = true;
    else if (arg === '--live') {
      const v = args[i + 1];
      out.live = v !== undefined && !v.startsWith('-') ? (i++, v) : '';
    }
    else if (arg === '--remote') {
      const v = args[i + 1];
      out.remote = v !== undefined && !v.startsWith('-') ? (i++, v) : '';
    }
    else if (arg === '--port' || arg === '--remote-port' || arg === '--to' || arg === '--repo') {
      const v = args[++i];
      if (v === undefined) return `${arg} needs a value.`;
      if (arg === '--to') out.to = v;
      else if (arg === '--repo') out.repo = v;
      else {
        const n = /^\d{1,5}$/.test(v) ? Number(v) : NaN;
        if (!Number.isInteger(n) || n < 1 || n > 65535) {
          return `${arg} ${quoteEnvValue(v)} is not a port (1-65535).`;
        }
        if (arg === '--port') out.port = n;
        else out.remotePort = n;
      }
    } else return `Unknown argument to ui: ${quoteEnvValue(arg ?? '')}.`;
  }
  if (out.repo !== undefined && !out.dev) return '--repo goes with --dev.';
  if (out.live !== undefined && !out.dev) return '--live goes with --dev.';
  if (out.remotePort !== undefined && out.remote === undefined) {
    return '--remote-port goes with --remote.';
  }
  return out;
}

/** The arguments a live-mode child gets: the checkout and the worktree, as found by its supervisor. */
export function liveChildArgs(args: string[], repo: string, dir: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === '--repo') i++;
    else if (arg === '--live') {
      const v = args[i + 1];
      if (v !== undefined && !v.startsWith('-')) i++;
    } else if (!['--open', '--no-open', '--app', '--detach'].includes(arg)) out.push(arg);
  }
  return [...out, '--repo', repo, '--live', dir];
}

/** `liveStatus` at most every few seconds: the page asks for the state often. */
function cachedLiveStatus(dir: string, everyMs = 3000): () => Promise<LiveStatus> {
  let last: { at: number; status: Promise<LiveStatus> } | undefined;
  return () => {
    if (!last || Date.now() - last.at > everyMs) {
      last = {
        at: Date.now(),
        status: liveStatus(dir).catch((err: unknown) => ({
          dir,
          branch: '',
          ahead: 0,
          changed: 0,
          problem: (err as Error).message,
        })),
      };
    }
    return last.status;
  };
}

/**
 * `ui --dev --live`: make the live worktree ready, then supervise the UI run from it, keeping a
 * copy of each build that starts for a broken one to fall back to.
 */
async function superviseLive(
  parsed: UiArgs,
  workspaceRoot: string,
  args: string[],
  io: UiIo,
): Promise<number> {
  const found = findDevRepo({ given: parsed.repo, env: io.env, cwd: io.cwd, root: packageRoot() });
  if (!found.repo) {
    io.err(`web-latex-mcp ui: --live needs the WebLatexMCP checkout: ${found.problem ?? ''}\n`);
    return 1;
  }
  const repo = found.repo;
  const dir = parsed.live ? path.resolve(io.cwd, parsed.live) : defaultLiveDir(repo);
  let entry: string;
  try {
    entry = await prepareLive({ repo, dir, log: io.err });
  } catch (err) {
    io.err(`web-latex-mcp ui: the live worktree is not ready: ${(err as Error).message}\n`);
    return 1;
  }
  const good = goodDir(workspaceRoot);
  const kept = buildEntry(good);
  let running: ChildProcess | undefined;
  const tell = (state: BuildState): void => {
    if (running?.connected) running.send({ build: state }, () => undefined);
  };
  const builder = new BuildWatcher(dir, (state) => {
    if (state.problem) io.err(`web-latex-mcp ui: ${state.problem}\n`);
    else if (state.errors) {
      io.err(`Live mode: not built, ${state.errors} type error(s): ${state.first ?? ''}\n`);
    }
    tell(state);
  });
  // Until superviseUi handles the signals: a stop during the first build leaves no compiler behind.
  const quit = (): void => {
    builder.stop();
    process.exit(130);
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  for (const sig of signals) process.on(sig, quit);
  io.out('Live mode: building the worktree (then again on each save)…\n');
  await builder.start();
  for (const sig of signals) process.off(sig, quit);
  io.out(`Live mode: the UI runs from ${dir} (branch ${LIVE_BRANCH}).\n`);
  try {
    return await superviseUi(
      {
        entry,
        args: liveChildArgs(args, repo, dir),
        open: parsed.open,
        keep: () => keepBuild(dir, good),
        onReady: (child) => {
          running = child;
          tell(builder.state);
        },
        ...(existsSync(kept) ? { lastGood: kept } : {}),
      },
      io,
    );
  } finally {
    builder.stop();
  }
}

function openPage(url: string, app: boolean): Promise<boolean> {
  return app ? openAppWindow(url) : openBrowser(url);
}

/** Whether a UI answers on `port`: any HTTP answer to its icon, within `timeoutMs`. */
export function uiAnswers(port: number, timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: '/static/icon.svg', timeout: timeoutMs, agent: false },
      (res) => {
        res.resume();
        resolve(true);
      },
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
  });
}

/** How long `--detach` waits for the UI it started: a first start may start the shared server too. */
const DETACH_WAIT_MS = 90_000;

/**
 * `ui --detach`: open the running UI, or start one in the background and open it once it answers.
 * What the desktop shortcut runs, so it returns at once when a UI runs (only `ui.json` and one
 * local request), and says what went wrong in a dialog when no terminal shows it. The background
 * UI writes to `<workspace>/.ui/ui.log`.
 *
 * A `ui.json` whose process lives but whose port does not answer is a stale one (a pid reused after
 * a reboot, or WSL restarted): it is removed, so the new UI does not take it for itself.
 */
async function runDetached(
  parsed: UiArgs,
  args: string[],
  workspaceRoot: string,
  io: UiIo,
): Promise<number> {
  const fail = async (text: string): Promise<number> => {
    io.err(`web-latex-mcp ui: ${text}\n`);
    if (io.alert) await io.alert(text);
    else if (!process.stderr.isTTY) await desktopAlert('WebLatexMCP', text);
    return 1;
  };
  const opened = async (port: number, token: string): Promise<number> => {
    const url = pageUrl(port, token);
    io.out(`WebLatexMCP UI: ${url}\n`);
    if (parsed.open) await openPage(url, parsed.app);
    return 0;
  };
  const running = await readUiInfo(workspaceRoot);
  if (running) {
    if (await uiAnswers(running.port)) return opened(running.port, running.token);
    await rm(uiInfoPath(workspaceRoot), { force: true });
  }
  const entry = io.entry ?? process.argv[1];
  if (!entry) return fail('cannot tell which file started it, so it cannot start the UI.');
  let logPath: string;
  let child: ChildProcess;
  try {
    logPath = path.join(await ensureUiDir(workspaceRoot), 'ui.log');
    const log = await openFile(logPath, 'a', 0o600);
    try {
      await log.write(`\n--- ${new Date().toISOString()} web-latex-mcp ui --detach\n`);
      child = spawn(
        process.execPath,
        [
          entry,
          'ui',
          ...args.filter((a) => !['--detach', '--app', '--open', '--no-open'].includes(a)),
          '--no-open',
        ],
        {
          cwd: io.cwd,
          env: io.env,
          detached: true,
          stdio: ['ignore', log.fd, log.fd],
          windowsHide: true,
        },
      );
    } finally {
      await log.close();
    }
  } catch (err) {
    return fail(`could not start the UI: ${(err as Error).message}`);
  }
  let exited: string | undefined;
  child.once('exit', (code, signal) => (exited = signal ?? `status ${code ?? '?'}`));
  child.once('error', (err) => (exited = err.message));
  child.unref();
  const deadline = Date.now() + DETACH_WAIT_MS;
  while (Date.now() < deadline) {
    const info = await readUiInfo(workspaceRoot);
    if (info && (await uiAnswers(info.port))) return opened(info.port, info.token);
    if (exited !== undefined) {
      let tail = '';
      try {
        tail = (await readFile(logPath, 'utf8')).split('\n').slice(-12).join('\n').trim();
      } catch {
        // no log to quote
      }
      return fail(
        `the UI stopped as it started (${exited}). The end of ${uiDir(workspaceRoot)}` +
          `${path.sep}ui.log:\n${tail}`,
      );
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return fail(
    `the UI did not answer within ${DETACH_WAIT_MS / 1000} s. See ${logPath} for what it is doing.`,
  );
}

export function pageUrl(port: number, token: string): string {
  return `http://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`;
}

/**
 * The Agent SDK warns, on every start, that `allowedTools` lets the web-latex-mcp tools through
 * without `canUseTool`: that is the intent (they keep to the server's sandbox). Every other warning
 * is printed as before.
 */
function quietSdkWarning(): void {
  const emit = process.emitWarning.bind(process) as (...args: unknown[]) => void;
  process.emitWarning = ((warning: unknown, ...rest: unknown[]) => {
    const opts = rest[0];
    const code =
      typeof opts === 'object' && opts !== null
        ? (opts as { code?: unknown }).code
        : typeof rest[1] === 'string'
          ? rest[1]
          : (warning as { code?: unknown } | undefined)?.code;
    if (code === 'CLAUDE_SDK_CAN_USE_TOOL_SHADOWED') return;
    emit(warning, ...rest);
  }) as typeof process.emitWarning;
}

export async function runUi(args: string[], io: UiIo): Promise<number> {
  const parsed = parseUiArgs(args);
  if (typeof parsed === 'string') {
    io.err(`web-latex-mcp ui: ${parsed}\n`);
    return 2;
  }
  let workspaceRoot: string;
  try {
    workspaceRoot = parsed.to
      ? path.resolve(io.cwd, parsed.to)
      : resolveWorkspace(io.env.WEB_LATEX_MCP_WORKSPACE, io.cwd);
  } catch (err) {
    io.err(`web-latex-mcp ui: ${(err as Error).message}\n`);
    return 1;
  }

  if (parsed.detach && io.env[CHILD_ENV] !== '1') return runDetached(parsed, args, workspaceRoot, io);

  // `--dev`: this process supervises; the UI itself runs in a child it restarts on each build.
  const child = io.env[CHILD_ENV] === '1';
  if (parsed.dev && !child) {
    const running = await readUiInfo(workspaceRoot);
    if (running) {
      io.err(
        `web-latex-mcp ui: a UI already runs on this workspace (pid ${running.pid}): stop it ` +
          'first, then start it again with --dev.\n',
      );
      return 1;
    }
    if (parsed.live !== undefined) return superviseLive(parsed, workspaceRoot, args, io);
    const entry = io.entry ?? process.argv[1];
    if (!entry) {
      io.err('web-latex-mcp ui: --dev cannot tell which file started it.\n');
      return 1;
    }
    return superviseUi(
      {
        entry,
        // the child keeps --dev (and --repo): it knows it is the child from CHILD_ENV
        args: args.filter((a) => !['--open', '--no-open', '--app', '--detach'].includes(a)),
        open: parsed.open,
      },
      io,
    );
  }

  const running = child ? undefined : await readUiInfo(workspaceRoot);
  if (running) {
    const url = pageUrl(running.port, running.token);
    io.out(`The UI already runs (pid ${running.pid}): ${url}\n`);
    if (parsed.remote !== undefined) {
      io.err('web-latex-mcp ui: --remote is taken at the start: stop that one, then start it again.\n');
    }
    if (parsed.open) await openPage(url, parsed.app);
    return 0;
  }

  quietSdkWarning();
  const daemon = new DaemonClient({ workspaceRoot, env: io.env, cwd: io.cwd });
  try {
    await daemon.daemon();
  } catch (err) {
    io.err(`web-latex-mcp ui: the shared server could not be reached: ${(err as Error).message}\n`);
    return 1;
  }
  // A dev child keeps its supervisor's token across restarts; no Claude it starts inherits it.
  const given = child ? io.env[TOKEN_ENV] : undefined;
  delete process.env[TOKEN_ENV];
  const token = given || randomBytes(24).toString('base64url');
  const watch = child ? io.env[WATCH_ENV] : undefined;
  const found = child
    ? findDevRepo({ given: parsed.repo, env: io.env, cwd: io.cwd, root: packageRoot() })
    : {};
  // live mode: the dev chat works in the worktree the UI runs from
  const liveDir =
    found.repo && parsed.live !== undefined && parsed.live !== ''
      ? path.resolve(io.cwd, parsed.live)
      : undefined;
  const apiKeys = new ApiKeyStore({ env: io.env });
  await apiKeys.load().catch((err: unknown) => {
    io.err(`web-latex-mcp ui: could not load saved API keys: ${(err as Error).message}\n`);
  });
  const holder: { server?: UiServer; reloader?: DevReloader } = {};
  const chats = new ChatManager({
    workspaceRoot,
    store: new ChatStore(workspaceRoot),
    endpoint: () => daemon.endpoint(),
    paperDir: (paper) => holder.server?.paperDir(paper) ?? Promise.resolve(undefined),
    paperCodeDir: (paper) => holder.server?.paperCodeDir(paper) ?? Promise.resolve(undefined),
    apiKeys,
    ...(found.repo
      ? {
          dev: liveDir
            ? { repo: liveDir, prompt: liveSystemPrompt(found.repo, liveDir) }
            : {
                repo: found.repo,
                prompt: devSystemPrompt(found.repo, liveStep(found.repo, packageRoot(), io.env)),
              },
        }
      : {}),
  });
  const staticDir = path.join(packageRoot(), 'ui');
  // Open pages reload on a change of their files, whatever the papers' chats are doing.
  const page = child
    ? new PageWatcher(
        staticDir,
        () =>
          (holder.reloader?.pending ?? false) ||
          ['starting', 'working', 'waiting'].includes(chats.status(DEV_CHAT)),
      )
    : undefined;
  let build: BuildState | undefined;
  if (child) {
    process.on('message', (msg: unknown) => {
      const m = msg as { build?: BuildState } | null;
      if (m?.build) build = m.build;
    });
  }
  const dev: UiDevState | undefined = child
    ? {
        ...(found.repo ? { repo: found.repo } : {}),
        ...(found.problem ? { problem: found.problem } : {}),
        ...(io.env[ERROR_ENV] ? { error: io.env[ERROR_ENV] } : {}),
        pending: () => holder.reloader?.pending ?? false,
        ...(page ? { page: () => page.rev } : {}),
        build: () => build,
        ...(liveDir ? { live: cachedLiveStatus(liveDir) } : {}),
      }
    : undefined;
  // Loaded only when asked for: no other command needs the QR code library or the certificate.
  const remote =
    parsed.remote !== undefined
      ? new (await import('./remoteAccess.js')).RemoteAccess({
          workspaceRoot,
          ...(parsed.remote ? { address: parsed.remote } : {}),
          ...(parsed.remotePort ? { port: parsed.remotePort } : {}),
        })
      : undefined;
  const sources = new SourceFiles({
    backend: (paper) =>
      new DaemonClient({
        workspaceRoot,
        env: io.env,
        cwd: io.cwd,
        companionOf: uiSessionId(paper),
      }),
    dir: async (paper) => holder.server?.paperDir(paper),
  });
  const server = new UiServer({
    token,
    staticDir,
    backend: daemon,
    papers: new PaperMetaStore(workspaceRoot),
    chats,
    sources,
    workspaceRoot,
    apiKeys,
    voice: new VoiceService({ env: io.env, apiKeys }),
    rev: sourceRev(watch ?? fileURLToPath(new URL('../index.js', import.meta.url))),
    ...(dev ? { dev } : {}),
    ...(remote ? { remote } : {}),
  });
  holder.server = server;
  let port: number;
  try {
    port = await server.start(parsed.port);
  } catch (err) {
    io.err(`web-latex-mcp ui: could not listen: ${(err as Error).message}\n`);
    await daemon.close();
    return 1;
  }
  if (remote) {
    try {
      const { problems } = await remote.start((req, res) => server.handleRemote(req, res));
      for (const p of problems) io.err(`web-latex-mcp ui: no iPhone access on ${p}\n`);
    } catch (err) {
      // Asked for and not there: stopping says so, where a UI that runs without it would not.
      io.err(`web-latex-mcp ui: --remote: ${(err as Error).message}\n`);
      await server.close();
      await sources.close();
      await daemon.close();
      return 1;
    }
  }
  const supervisor = Number(io.env[SUPERVISOR_ENV]);
  // a dev child names its supervisor: stopping that one stops the UI for good
  const infoPid = child && Number.isInteger(supervisor) && supervisor > 0 ? supervisor : process.pid;
  await writeUiInfo(workspaceRoot, {
    pid: infoPid,
    port,
    token,
    startedAt: new Date().toISOString(),
  });
  const url = pageUrl(port, token);
  io.out(`WebLatexMCP UI: ${url}\n(Ctrl+C stops it)\n`);
  if (child) {
    io.out(
      found.repo
        ? `Dev mode: it restarts on each new build; "Improve WebLatexMCP" works in ${found.repo}.\n`
        : `Dev mode: it restarts on each new build. The dev chat is off: ${found.problem}\n`,
    );
    process.send?.({ ready: port });
  }
  if (remote) {
    const { hosts, port: at, devices } = remote.status();
    io.out(`iPhone access is on: ${hosts.join(', ')}, port ${at}. Paired: ${devices.length}.\n`);
    if (devices.length === 0) {
      const { link } = remote.pairing();
      const { qrTerminal } = await import('./remoteAccess.js');
      io.out(
        'Scan this with the WebLatexMCP app (it works once, for 10 minutes; Settings → iPhone in ' +
          `the page shows a new one):\n${qrTerminal(link)}${link}\n`,
      );
    } else io.out('Pair another one from Settings → iPhone in the page.\n');
  }
  if (parsed.open) await openPage(url, parsed.app);
  void chats
    .agentsState()
    .then((agents) => {
      const off = Object.values(agents).filter((a) => !a.ok);
      if (off.length === 1) {
        io.err(`web-latex-mcp ui: ${off[0]!.label} chat is off: ${off[0]!.error}\n`);
      } else if (off.length > 1) {
        const all = off.length === Object.keys(agents).length;
        io.err(
          `web-latex-mcp ui: ${all ? 'every chat agent is' : 'these chat agents are'} off: ` +
            off.map((a) => `${a.label}: ${a.error}`).join('; ') +
            '\n',
        );
      }
    })
    .catch(() => undefined);

  const reason = await new Promise<'stop' | 'reload'>((resolve) => {
    const stop = (): void => resolve('stop');
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    process.once('SIGHUP', stop);
    if (child && watch) {
      holder.reloader = new DevReloader(
        watch,
        () => chats.active(),
        () => resolve('reload'),
      );
      holder.reloader.start();
      page?.start();
    }
  });
  holder.reloader?.stop();
  page?.stop();
  chats.stopAll();
  await remote?.close();
  await server.close();
  await sources.close();
  await daemon.close();
  // On a reload the next child takes the same port and token: ui.json stays as it is.
  if (reason === 'stop') await removeUiInfo(workspaceRoot, infoPid);
  if (child) {
    // The Claude processes may take a while to go: the supervisor waits for this one to end.
    setTimeout(() => process.exit(reason === 'reload' ? RELOAD_EXIT : 0), 1500).unref();
  }
  return reason === 'reload' ? RELOAD_EXIT : 0;
}
