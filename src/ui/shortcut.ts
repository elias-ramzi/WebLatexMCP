import path from 'node:path';
import os from 'node:os';
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { execCapture } from '../lib/exec.js';
import { encodePowerShell, powerShellString } from '../lib/desktopAlert.js';
import { isWsl } from '../lib/wsl.js';
import { quoteEnvValue, resolveWorkspace } from '../config.js';
import { packageRoot } from './uiFiles.js';

/**
 * `web-latex-mcp shortcut [--remove] [--to <workspace>]`: a desktop button for the web UI. It runs
 * `ui --detach --app`: the running UI opens at once in an app window, or one is started in the
 * background first (`runDetached` in `uiCommand.ts`).
 *
 * - **macOS**: `~/Applications/WebLatexMCP.app`, a bundle around a shell script (Launchpad,
 *   Spotlight, drag it to the Dock). An app opened from the Finder gets a bare `PATH`, so the
 *   script takes the login shell's first: the shared server it may start needs `git` and TeX.
 * - **Windows**: `WebLatexMCP.lnk` on the Desktop and in the Start menu, running a `.vbs` through
 *   `wscript.exe`, so no console window opens.
 * - **WSL**: the same `.lnk`, whose `.vbs` runs `wsl.exe -d <distro> --exec …`.
 * - **Linux**: `web-latex-mcp.desktop` in the applications menu, and on the Desktop when there is
 *   one.
 *
 * The button names this node and this CLI by absolute path, so it starts without a shell and
 * without npx's network check. Run from npx's cache, it says so: npm may clear that.
 */

export const SHORTCUT_USAGE =
  '  npx web-latex-mcp shortcut [--remove] [--to <workspace>]\n' +
  '      add a WebLatexMCP button to the Desktop and the applications menu: it opens the\n' +
  '      web UI in an app window, starting it in the background when none runs\n';

export const APP_NAME = 'WebLatexMCP';

export interface ShortcutIo {
  env: NodeJS.ProcessEnv;
  cwd: string;
  out: (text: string) => void;
  err: (text: string) => void;
  entry?: string;
}

export interface ShortcutTarget {
  platform: NodeJS.Platform;
  wsl: boolean;
  home: string;
  env: NodeJS.ProcessEnv;
  node: string;
  entry: string;
  /** Baked in only when named (`--to`, or `WEB_LATEX_MCP_WORKSPACE` set): else the default. */
  workspace?: string;
  /** Where the package's icons are (`ui/icons/`). */
  icons: string;
}

/** A file to write, with its mode. */
export interface PlannedFile {
  path: string;
  content: string | { copyFrom: string };
  mode?: number;
}

export interface ShortcutPlan {
  files: PlannedFile[];
  /** A PowerShell script to run once the files are written (Windows, WSL: the `.lnk` files). */
  powershell?: string;
  /** What to remove for `--remove`. */
  remove: string[];
  /** What the user is told was made, one line each. */
  made: string[];
}

/** The command the button runs, as an argument list. */
export function launchArgs(t: ShortcutTarget): string[] {
  return [t.node, t.entry, 'ui', '--detach', '--app', ...(t.workspace ? ['--to', t.workspace] : [])];
}

/** One argument for a POSIX shell: single-quoted. */
export function shQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * One argument of a `.desktop` file's `Exec` key (Desktop Entry spec): quoted when it holds a
 * reserved character, with `"`, `` ` ``, `$` and `\` escaped; `%` doubled either way (field codes).
 */
export function desktopExecArg(arg: string): string {
  const escaped = arg.replace(/%/g, '%%');
  if (!/[\s"'\\><~|&;$*?#()`]/.test(escaped) && escaped !== '') return escaped;
  return `"${escaped.replace(/(["`$\\])/g, '\\$1')}"`;
}

/** A Windows command line from arguments; none may hold a quote (no Windows path can). */
export function windowsCommandLine(args: string[]): string {
  for (const a of args) {
    if (a.includes('"')) throw new Error(`Cannot put ${quoteEnvValue(a)} in a Windows command line.`);
  }
  return args.map((a) => (/[\s&^%|<>()]/.test(a) || a === '' ? `"${a}"` : a)).join(' ');
}

/** VBScript that runs `commandLine` hidden (window style 0) and does not wait for it. */
export function vbsLauncher(commandLine: string): string {
  return (
    "' Written by `web-latex-mcp shortcut`: opens the WebLatexMCP UI, with no console window.\r\n" +
    `CreateObject("WScript.Shell").Run "${commandLine.replace(/"/g, '""')}", 0, False\r\n`
  );
}

function infoPlist(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>${APP_NAME}</string>
  <key>CFBundleDisplayName</key><string>${APP_NAME}</string>
  <key>CFBundleIdentifier</key><string>io.github.elias-ramzi.weblatexmcp.launcher</string>
  <key>CFBundleExecutable</key><string>${APP_NAME}</string>
  <key>CFBundleIconFile</key><string>icon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
`;
}

/**
 * The `.lnk` files, made by Windows' own shell object. Every value is a PowerShell literal; the
 * folders are asked of Windows (a Desktop moved to OneDrive is found there).
 */
function lnkScript(opts: {
  dir: string;
  vbs: string;
  vbsContent: string;
  icon: string;
  iconFrom?: string;
  remove?: boolean;
}): string {
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    `$dir = ${opts.dir}`,
    `$vbs = Join-Path $dir ${powerShellString(path.win32.basename(opts.vbs))}`,
    `$icon = Join-Path $dir ${powerShellString(path.win32.basename(opts.icon))}`,
    "$links = @((Join-Path ([Environment]::GetFolderPath('Desktop')) 'WebLatexMCP.lnk'), " +
      "(Join-Path ([Environment]::GetFolderPath('Programs')) 'WebLatexMCP.lnk'))",
  ];
  if (opts.remove) {
    lines.push(
      'foreach ($l in $links) { if (Test-Path -LiteralPath $l) { Remove-Item -LiteralPath $l } }',
      'if (Test-Path -LiteralPath $dir) { Remove-Item -LiteralPath $dir -Recurse }',
      'Write-Output ($links -join "`n")',
    );
    return lines.join('\r\n');
  }
  lines.push(
    'New-Item -ItemType Directory -Force -Path $dir | Out-Null',
    `Set-Content -LiteralPath $vbs -Encoding ASCII -Value ${powerShellString(opts.vbsContent)}`,
  );
  if (opts.iconFrom) {
    lines.push(`Copy-Item -LiteralPath ${powerShellString(opts.iconFrom)} -Destination $icon -Force`);
  }
  lines.push(
    '$shell = New-Object -ComObject WScript.Shell',
    'foreach ($l in $links) {',
    '  $s = $shell.CreateShortcut($l)',
    "  $s.TargetPath = Join-Path $env:SystemRoot 'System32\\wscript.exe'",
    '  $s.Arguments = \'"\' + $vbs + \'"\'',
    '  $s.IconLocation = $icon',
    "  $s.Description = 'Your LaTeX papers, a chat and the live PDF'",
    '  $s.Save()',
    '}',
    'Write-Output ($links -join "`n")',
  );
  return lines.join('\r\n');
}

/** The Desktop folder on Linux: `XDG_DESKTOP_DIR` from the environment or `user-dirs.dirs`. */
export function linuxDesktopDir(home: string, env: NodeJS.ProcessEnv, userDirs?: string): string {
  const fromFile = userDirs
    ?.split('\n')
    .map((l) => /^\s*XDG_DESKTOP_DIR\s*=\s*"(.*)"\s*$/.exec(l)?.[1])
    .find((v) => v !== undefined);
  const raw = env.XDG_DESKTOP_DIR || fromFile || '$HOME/Desktop';
  return raw.replace(/^\$HOME(?=\/|$)/, home);
}

export function shortcutPlan(t: ShortcutTarget, desktopDir?: string): ShortcutPlan {
  const args = launchArgs(t);
  if (t.platform === 'darwin') {
    const app = path.posix.join(t.home, 'Applications', `${APP_NAME}.app`);
    const script =
      '#!/bin/sh\n' +
      '# Written by `web-latex-mcp shortcut`. Opened from the Finder, an app gets a bare PATH:\n' +
      '# take the login shell\'s, for the git and TeX the shared server runs.\n' +
      'P="$("${SHELL:-/bin/zsh}" -lc \'printf %s "$PATH"\' 2>/dev/null)"\n' +
      '[ -n "$P" ] && PATH="$P" && export PATH\n' +
      `exec ${args.map(shQuote).join(' ')}\n`;
    return {
      files: [
        { path: path.posix.join(app, 'Contents', 'Info.plist'), content: infoPlist() },
        { path: path.posix.join(app, 'Contents', 'MacOS', APP_NAME), content: script, mode: 0o755 },
        {
          path: path.posix.join(app, 'Contents', 'Resources', 'icon.icns'),
          content: { copyFrom: path.posix.join(t.icons, 'icon.icns') },
        },
      ],
      remove: [app],
      made: [`${app} (in Launchpad and Spotlight; drag it to the Dock to keep it there)`],
    };
  }
  if (t.platform === 'win32' || t.wsl) {
    let commandLine: string;
    let dir: string;
    let iconFrom: string | undefined;
    if (t.platform === 'win32') {
      commandLine = windowsCommandLine(args);
      dir = powerShellString(path.win32.join(t.env.LOCALAPPDATA ?? path.win32.join(t.home, 'AppData', 'Local'), 'web-latex-mcp'));
      iconFrom = path.win32.join(t.icons, 'icon.ico');
    } else {
      const distro = t.env.WSL_DISTRO_NAME;
      commandLine = windowsCommandLine([
        'wsl.exe',
        ...(distro ? ['-d', distro] : []),
        '--exec',
        ...args,
      ]);
      dir = "Join-Path $env:LOCALAPPDATA 'web-latex-mcp'";
      // The icon on WSL's side of the filesystem, as Windows names it (`\\wsl$\<distro>\…`).
      iconFrom = distro
        ? `\\\\wsl$\\${distro}${path.posix.join(t.icons, 'icon.ico').replace(/\//g, '\\')}`
        : undefined;
    }
    const common = { dir, vbs: 'launch.vbs', icon: 'icon.ico' };
    return {
      files: [],
      powershell: lnkScript({
        ...common,
        vbsContent: vbsLauncher(commandLine),
        ...(iconFrom ? { iconFrom } : {}),
      }),
      remove: [lnkScript({ ...common, vbsContent: '', remove: true })],
      made: ['WebLatexMCP on the Desktop and in the Start menu'],
    };
  }
  const data = t.env.XDG_DATA_HOME || path.posix.join(t.home, '.local', 'share');
  const icon = path.posix.join(data, 'web-latex-mcp', 'icon.png');
  const entry =
    '[Desktop Entry]\n' +
    'Type=Application\n' +
    `Name=${APP_NAME}\n` +
    'Comment=Your LaTeX papers, a chat and the live PDF\n' +
    `Exec=${args.map(desktopExecArg).join(' ')}\n` +
    `Icon=${icon}\n` +
    'Terminal=false\n' +
    'Categories=Office;Publishing;\n';
  const menu = path.posix.join(data, 'applications', 'web-latex-mcp.desktop');
  const files: PlannedFile[] = [
    { path: icon, content: { copyFrom: path.posix.join(t.icons, 'icon-256.png') } },
    { path: menu, content: entry, mode: 0o755 },
  ];
  const made = [`${menu} (the applications menu)`];
  const remove = [menu, path.posix.dirname(icon)];
  if (desktopDir) {
    const onDesktop = path.posix.join(desktopDir, 'web-latex-mcp.desktop');
    files.push({ path: onDesktop, content: entry, mode: 0o755 });
    made.push(`${onDesktop} (some desktops ask you to allow launching it once: right-click it)`);
    remove.push(onDesktop);
  }
  return { files, remove, made };
}

function argsOf(args: string[]): { remove: boolean; to?: string } | string {
  const out: { remove: boolean; to?: string } = { remove: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--remove') out.remove = true;
    else if (a === '--to') {
      const v = args[++i];
      if (v === undefined) return '--to needs a value.';
      out.to = v;
    } else return `Unknown argument to shortcut: ${quoteEnvValue(a ?? '')}.`;
  }
  return out;
}

async function runPowerShell(t: ShortcutTarget, script: string): Promise<string> {
  const res = await execCapture(
    t.platform === 'win32' ? 'powershell' : 'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePowerShell(script)],
    { timeoutMs: 60_000 },
  );
  if (res.code !== 0) {
    throw new Error(`PowerShell failed: ${(res.stderr || res.stdout).trim().split('\n')[0] ?? ''}`);
  }
  return res.stdout;
}

export async function runShortcut(args: string[], io: ShortcutIo): Promise<number> {
  const parsed = argsOf(args);
  if (typeof parsed === 'string') {
    io.err(`web-latex-mcp shortcut: ${parsed}\n`);
    return 2;
  }
  const entry = io.entry ?? process.argv[1];
  if (!entry) {
    io.err('web-latex-mcp shortcut: cannot tell which file started it.\n');
    return 1;
  }
  let workspace: string | undefined;
  try {
    workspace = parsed.to
      ? path.resolve(io.cwd, parsed.to)
      : io.env.WEB_LATEX_MCP_WORKSPACE
        ? resolveWorkspace(io.env.WEB_LATEX_MCP_WORKSPACE, io.cwd)
        : undefined;
  } catch (err) {
    io.err(`web-latex-mcp shortcut: ${(err as Error).message}\n`);
    return 1;
  }
  const home = os.homedir();
  const t: ShortcutTarget = {
    platform: process.platform,
    wsl: isWsl(io.env),
    home,
    env: io.env,
    node: process.execPath,
    entry: path.resolve(io.cwd, entry),
    ...(workspace ? { workspace } : {}),
    icons: path.join(packageRoot(), 'ui', 'icons'),
  };
  let desktop: string | undefined;
  if (t.platform === 'linux' && !t.wsl) {
    const userDirs = await readFile(path.join(home, '.config', 'user-dirs.dirs'), 'utf8').catch(
      () => undefined,
    );
    const dir = linuxDesktopDir(home, io.env, userDirs);
    const exists = await readFile(dir).then(
      () => false,
      (e: NodeJS.ErrnoException) => e.code === 'EISDIR',
    );
    desktop = exists ? dir : undefined;
  }
  let plan: ShortcutPlan;
  try {
    plan = shortcutPlan(t, desktop);
  } catch (err) {
    io.err(`web-latex-mcp shortcut: ${(err as Error).message}\n`);
    return 1;
  }
  try {
    if (parsed.remove) {
      if (plan.powershell) for (const script of plan.remove) await runPowerShell(t, script);
      else for (const p of plan.remove) await rm(p, { recursive: true, force: true });
      io.out('Removed the WebLatexMCP button.\n');
      return 0;
    }
    for (const f of plan.files) {
      await mkdir(path.dirname(f.path), { recursive: true });
      if (typeof f.content === 'string') await writeFile(f.path, f.content);
      else await copyFile(f.content.copyFrom, f.path);
      if (f.mode !== undefined) await chmod(f.path, f.mode);
    }
    if (plan.powershell) await runPowerShell(t, plan.powershell);
    if (t.platform === 'linux' && !t.wsl && desktop) {
      // GNOME runs a Desktop launcher only once it is trusted; best effort elsewhere.
      await execCapture('gio', ['set', path.join(desktop, 'web-latex-mcp.desktop'), 'metadata::trusted', 'true'], {
        timeoutMs: 5000,
      }).catch(() => undefined);
    }
  } catch (err) {
    io.err(`web-latex-mcp shortcut: ${(err as Error).message}\n`);
    return 1;
  }
  io.out(`Added the ${APP_NAME} button:\n${plan.made.map((m) => `  ${m}\n`).join('')}`);
  io.out(
    'It opens the web UI in an app window, and starts it in the background when none runs ' +
      `(its log: <workspace>/.ui/ui.log).${workspace ? ` Workspace: ${workspace}.` : ''}\n`,
  );
  if (/[\\/]_npx[\\/]/.test(t.entry)) {
    io.err(
      "Note: the button starts the copy in npx's cache, which npm may clear. For a lasting one: " +
        '`npm install -g web-latex-mcp`, then `web-latex-mcp shortcut` again.\n',
    );
  }
  return 0;
}
