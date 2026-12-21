import path from 'node:path';
import os from 'node:os';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { execCapture } from './exec.js';
import { openBrowser } from './openBrowser.js';
import { isWsl } from './wsl.js';

/**
 * Open a page of our own in an app window: Chrome's or Edge's `--app` mode, a window with no tabs
 * or address bar, which is what the desktop shortcut opens (`web-latex-mcp shortcut`). Without
 * either browser, the default browser opens it (`openBrowser`).
 *
 * The URL is one this server built (`http://127.0.0.1:<port>/?token=…`), passed as an argument,
 * never through a shell; the one route that parses it, PowerShell from WSL, takes it only when
 * {@link PS_SAFE_URL} admits it, inside a single-quoted literal.
 */

const PS_SAFE_URL = /^http:\/\/[A-Za-z0-9.:[\]/_~?=&%-]+$/;

export type AppLaunch =
  /** Started and left running: the browser itself (it may stay up as the window). */
  | { kind: 'spawn'; cmd: string; args: string[] }
  /** A command that hands over and exits; 0 means it did. */
  | { kind: 'exec'; cmd: string; args: string[] };

export interface AppWindowDeps {
  platform?: NodeJS.Platform;
  wsl?: boolean;
  env?: NodeJS.ProcessEnv;
  exists?: (file: string) => boolean;
  home?: string;
}

/** Each browser's executable, in the order tried: Chrome, then Edge, then Chromium and Brave. */
export function appWindowLaunches(url: string, deps: AppWindowDeps = {}): AppLaunch[] {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const exists = deps.exists ?? existsSync;
  const home = deps.home ?? os.homedir();
  const wsl = deps.wsl ?? isWsl(env, platform);
  const app = [`--app=${url}`];
  if (platform === 'darwin') {
    return ['Google Chrome', 'Microsoft Edge', 'Chromium', 'Brave Browser']
      .filter((name) =>
        [
          path.posix.join('/Applications', `${name}.app`),
          path.posix.join(home, 'Applications', `${name}.app`),
        ].some(exists),
      )
      .map((name) => ({ kind: 'exec', cmd: 'open', args: ['-na', name, '--args', ...app] }));
  }
  if (platform === 'win32') {
    const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(
      (r): r is string => !!r,
    );
    const found = [
      ['Google', 'Chrome', 'Application', 'chrome.exe'],
      ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
    ]
      .flatMap((rel) => roots.map((r) => path.win32.join(r, ...rel)))
      .filter(exists);
    return found.map((cmd) => ({ kind: 'spawn', cmd, args: app }));
  }
  if (wsl) {
    // Started by Windows, not as a child of WSL: a launcher's wsl.exe ends, and its children with it.
    if (!PS_SAFE_URL.test(url)) return [];
    return ['chrome', 'msedge'].map((name) => ({
      kind: 'exec',
      cmd: 'powershell.exe',
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Start-Process ${name} -ArgumentList '--new-window','--app=${url}'`,
      ],
    }));
  }
  const dirs = (env.PATH ?? '').split(path.posix.delimiter).filter(Boolean);
  return [
    'google-chrome',
    'google-chrome-stable',
    'chromium',
    'chromium-browser',
    'microsoft-edge',
    'microsoft-edge-stable',
    'brave-browser',
  ]
    .flatMap((name) => {
      const at = dirs.map((d) => path.posix.join(d, name)).find(exists);
      return at ? [at] : [];
    })
    .map((cmd) => ({ kind: 'spawn', cmd, args: app }));
}

function started(cmd: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: false });
      child.once('error', () => resolve(false));
      child.once('spawn', () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}

/** Open `url` in an app window, else in the default browser. Never throws. */
export async function openAppWindow(url: string, deps: AppWindowDeps = {}): Promise<boolean> {
  for (const launch of appWindowLaunches(url, deps)) {
    if (launch.kind === 'spawn') {
      if (await started(launch.cmd, launch.args)) return true;
      continue;
    }
    try {
      const res = await execCapture(launch.cmd, launch.args, { timeoutMs: 15000 });
      if (res.code === 0) return true;
    } catch {
      // not there: the next one
    }
  }
  return openBrowser(url);
}
