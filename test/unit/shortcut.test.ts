import path from 'node:path';
import os from 'node:os';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import {
  desktopExecArg,
  launchArgs,
  linuxDesktopDir,
  shQuote,
  shortcutPlan,
  vbsLauncher,
  windowsCommandLine,
  type ShortcutTarget,
} from '../../src/ui/shortcut.js';
import { appWindowLaunches } from '../../src/lib/appWindow.js';
import { alertCommands, appleScriptString, powerShellString } from '../../src/lib/desktopAlert.js';
import { runUi } from '../../src/ui/uiCommand.js';
import { readUiInfo, writeUiInfo } from '../../src/ui/uiFiles.js';

const base: ShortcutTarget = {
  platform: 'linux',
  wsl: false,
  home: '/home/ada',
  env: {},
  node: '/usr/bin/node',
  entry: '/usr/lib/node_modules/web-latex-mcp/dist/index.js',
  icons: '/usr/lib/node_modules/web-latex-mcp/ui/icons',
};

describe('shortcut quoting', () => {
  it('quotes for a POSIX shell', () => {
    expect(shQuote("it's")).toBe(`'it'\\''s'`);
    expect(shQuote('/a b/$x')).toBe(`'/a b/$x'`);
  });

  it('quotes a .desktop Exec argument, doubling % always', () => {
    expect(desktopExecArg('/usr/bin/node')).toBe('/usr/bin/node');
    expect(desktopExecArg('/My Papers/$x`y"z\\')).toBe('"/My Papers/\\$x\\`y\\"z\\\\"');
    expect(desktopExecArg('/a%b')).toBe('/a%%b');
  });

  it('builds a Windows command line, refusing a quote', () => {
    expect(windowsCommandLine(['C:\\Program Files\\nodejs\\node.exe', 'ui', '--app'])).toBe(
      '"C:\\Program Files\\nodejs\\node.exe" ui --app',
    );
    expect(() => windowsCommandLine(['a"b'])).toThrow(/Windows command line/);
    expect(vbsLauncher('"C:\\x y\\node.exe" ui')).toContain(
      'CreateObject("WScript.Shell").Run """C:\\x y\\node.exe"" ui", 0, False',
    );
  });

  it('escapes AppleScript and PowerShell literals', () => {
    expect(appleScriptString('a "b" \\c')).toBe('"a \\"b\\" \\\\c"');
    expect(powerShellString("it's")).toBe("'it''s'");
  });
});

describe('shortcutPlan', () => {
  it('runs ui --detach --app by absolute paths, naming the workspace only when given', () => {
    expect(launchArgs(base)).toEqual([base.node, base.entry, 'ui', '--detach', '--app']);
    expect(launchArgs({ ...base, workspace: '/w s' }).slice(-2)).toEqual(['--to', '/w s']);
  });

  it('Linux: a menu entry, a Desktop copy when there is a Desktop, and the icon', () => {
    const plan = shortcutPlan({ ...base, workspace: '/home/ada/My Papers' }, '/home/ada/Desktop');
    const menu = plan.files.find((f) => f.path.endsWith('applications/web-latex-mcp.desktop'));
    expect(menu?.mode).toBe(0o755);
    const text = menu?.content as string;
    expect(text).toContain('Terminal=false\n');
    expect(text).toContain(
      `Exec=/usr/bin/node ${base.entry} ui --detach --app --to "/home/ada/My Papers"\n`,
    );
    expect(text).toContain('Icon=/home/ada/.local/share/web-latex-mcp/icon.png\n');
    expect(plan.files.map((f) => f.path)).toContain('/home/ada/Desktop/web-latex-mcp.desktop');
    expect(plan.remove).toContain('/home/ada/Desktop/web-latex-mcp.desktop');
    expect(shortcutPlan(base).files.some((f) => f.path.includes('Desktop'))).toBe(false);
  });

  it('finds the Desktop from user-dirs.dirs', () => {
    expect(linuxDesktopDir('/h', {}, 'XDG_DESKTOP_DIR="$HOME/Bureau"\n')).toBe('/h/Bureau');
    expect(linuxDesktopDir('/h', { XDG_DESKTOP_DIR: '/d' })).toBe('/d');
    expect(linuxDesktopDir('/h', {})).toBe('/h/Desktop');
  });

  it("macOS: an app bundle whose script takes the login shell's PATH", () => {
    const plan = shortcutPlan({ ...base, platform: 'darwin', home: '/Users/ada' });
    const script = plan.files.find((f) => f.path.endsWith('/MacOS/WebLatexMCP'));
    expect(script?.path).toBe('/Users/ada/Applications/WebLatexMCP.app/Contents/MacOS/WebLatexMCP');
    expect(script?.mode).toBe(0o755);
    expect(script?.content).toContain(`-lc 'printf %s "$PATH"'`);
    expect(script?.content).toContain(
      `exec '/usr/bin/node' '${base.entry}' 'ui' '--detach' '--app'\n`,
    );
    const plist = plan.files.find((f) => f.path.endsWith('Info.plist'))?.content as string;
    expect(plist).toContain('<key>CFBundleExecutable</key><string>WebLatexMCP</string>');
    expect(plist).toContain('<key>LSUIElement</key><true/>');
    expect(plan.files.find((f) => f.path.endsWith('icon.icns'))?.content).toEqual({
      copyFrom: `${base.icons}/icon.icns`,
    });
  });

  it('Windows: .lnk files through PowerShell, running a hidden .vbs', () => {
    const plan = shortcutPlan({
      ...base,
      platform: 'win32',
      home: 'C:\\Users\\ada',
      env: { LOCALAPPDATA: 'C:\\Users\\ada\\AppData\\Local' },
      node: 'C:\\Program Files\\nodejs\\node.exe',
      entry: 'C:\\npm\\node_modules\\web-latex-mcp\\dist\\index.js',
      icons: 'C:\\npm\\node_modules\\web-latex-mcp\\ui\\icons',
    });
    expect(plan.files).toEqual([]);
    const ps = plan.powershell ?? '';
    expect(ps).toContain("$dir = 'C:\\Users\\ada\\AppData\\Local\\web-latex-mcp'");
    expect(ps).toContain('""C:\\Program Files\\nodejs\\node.exe"" C:\\npm\\');
    expect(ps).toContain("GetFolderPath('Desktop')");
    expect(ps).toContain("GetFolderPath('Programs')");
    expect(ps).toContain('wscript.exe');
    expect(ps).toContain(
      "Copy-Item -LiteralPath 'C:\\npm\\node_modules\\web-latex-mcp\\ui\\icons\\icon.ico'",
    );
    expect(plan.remove[0]).toContain('Remove-Item');
  });

  it('WSL: the .lnk runs wsl.exe in this distro, with the icon from \\\\wsl$', () => {
    const plan = shortcutPlan({ ...base, wsl: true, env: { WSL_DISTRO_NAME: 'Ubuntu-24.04' } });
    const ps = plan.powershell ?? '';
    expect(ps).toContain(
      `wsl.exe -d Ubuntu-24.04 --exec /usr/bin/node ${base.entry} ui --detach --app`,
    );
    expect(ps).toContain(
      "'\\\\wsl$\\Ubuntu-24.04\\usr\\lib\\node_modules\\web-latex-mcp\\ui\\icons\\icon.ico'",
    );
  });
});

describe('app window', () => {
  const url = 'http://127.0.0.1:7790/?token=abc_-1';

  it('macOS: open -na with the first browser installed', () => {
    const l = appWindowLaunches(url, {
      platform: 'darwin',
      home: '/Users/ada',
      exists: (f) => f === '/Applications/Microsoft Edge.app',
    });
    expect(l).toEqual([
      { kind: 'exec', cmd: 'open', args: ['-na', 'Microsoft Edge', '--args', `--app=${url}`] },
    ]);
  });

  it('Windows: Chrome or Edge by path, started directly', () => {
    const edge = 'C:\\PF86\\Microsoft\\Edge\\Application\\msedge.exe';
    const l = appWindowLaunches(url, {
      platform: 'win32',
      env: { ProgramFiles: 'C:\\PF', 'ProgramFiles(x86)': 'C:\\PF86' },
      exists: (f) => f === edge,
    });
    expect(l).toEqual([{ kind: 'spawn', cmd: edge, args: [`--app=${url}`] }]);
  });

  it('WSL: Start-Process through Windows, only for a URL safe in a PowerShell literal', () => {
    const l = appWindowLaunches(url, { platform: 'linux', wsl: true });
    expect(l[0]?.args.at(-1)).toBe(
      `Start-Process chrome -ArgumentList '--new-window','--app=${url}'`,
    );
    expect(appWindowLaunches("http://127.0.0.1:1/?t='x", { platform: 'linux', wsl: true })).toEqual(
      [],
    );
  });

  it('Linux: a Chromium-family browser on PATH, else none (the default browser then)', () => {
    const l = appWindowLaunches(url, {
      platform: 'linux',
      wsl: false,
      env: { PATH: '/usr/local/bin:/usr/bin' },
      exists: (f) => f === '/usr/bin/chromium',
    });
    expect(l).toEqual([{ kind: 'spawn', cmd: '/usr/bin/chromium', args: [`--app=${url}`] }]);
    expect(
      appWindowLaunches(url, { platform: 'linux', wsl: false, env: {}, exists: () => false }),
    ).toEqual([]);
  });

  it('alerts with a dialog per system, the text as an argument or an escaped literal', () => {
    expect(alertCommands('T', 'a "b"', 'darwin')[0]?.args[1]).toBe(
      'display alert "T" message "a \\"b\\"" as critical',
    );
    expect(alertCommands('T', 'x', 'linux', false).map((c) => c.cmd)).toEqual([
      'zenity',
      'kdialog',
      'notify-send',
    ]);
    const win = alertCommands('T', "it's", 'win32')[0];
    expect(win?.args).toContain('-EncodedCommand');
    const script = Buffer.from(win?.args.at(-1) ?? '', 'base64').toString('utf16le');
    expect(script).toContain("MessageBox]::Show('it''s', 'T')");
  });
});

describe('ui --detach', () => {
  const dirs: string[] = [];
  const pids: number[] = [];
  afterEach(async () => {
    for (const pid of pids.splice(0)) {
      try {
        process.kill(pid);
      } catch {
        // gone
      }
    }
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  /** A stand-in for the CLI: listens, writes ui.json as the UI does, or fails when told to. */
  async function fakeCli(): Promise<{ ws: string; entry: string }> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'wlm-detach-'));
    dirs.push(dir);
    const entry = path.join(dir, 'fake-cli.mjs');
    await writeFile(
      entry,
      `import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
const ws = process.argv[process.argv.indexOf('--to') + 1];
if (!process.argv.includes('--no-open') || process.argv.includes('--detach')) process.exit(9);
if (process.env.FAKE_UI_FAIL) { console.error('boom: no shared server'); process.exit(3); }
const srv = http.createServer((q, r) => r.end('ok')).listen(0, '127.0.0.1', () => {
  fs.mkdirSync(path.join(ws, '.ui'), { recursive: true });
  fs.writeFileSync(path.join(ws, '.ui', 'ui.json'), JSON.stringify({
    pid: process.pid, port: srv.address().port, token: 'tok', startedAt: '' }));
});
setTimeout(() => process.exit(0), 60000);
`,
    );
    return { ws: path.join(dir, 'ws'), entry };
  }

  function io(entry: string, env: NodeJS.ProcessEnv = {}) {
    const out: string[] = [];
    const alerts: string[] = [];
    return {
      out,
      alerts,
      io: {
        env: { ...process.env, ...env },
        cwd: process.cwd(),
        entry,
        out: (t: string) => out.push(t),
        err: (t: string) => out.push(t),
        alert: async (t: string) => alerts.push(t),
      },
    };
  }

  it('starts the UI in the background, returns once it answers, then reuses it', async () => {
    const { ws, entry } = await fakeCli();
    const a = io(entry);
    expect(await runUi(['--detach', '--no-open', '--to', ws], a.io)).toBe(0);
    const info = await readUiInfo(ws);
    expect(info).toBeDefined();
    pids.push(info!.pid);
    expect(a.out.join('')).toContain(`http://127.0.0.1:${info!.port}/?token=tok`);
    expect(await readFile(path.join(ws, '.ui', 'ui.log'), 'utf8')).toContain('ui --detach');
    const b = io(entry);
    expect(await runUi(['--detach', '--no-open', '--to', ws], b.io)).toBe(0);
    expect((await readUiInfo(ws))?.pid).toBe(info!.pid);
  }, 30000);

  it('replaces a ui.json whose process lives but whose port does not answer', async () => {
    const { ws, entry } = await fakeCli();
    await writeUiInfo(ws, { pid: process.pid, port: 1, token: 'stale', startedAt: '' });
    const a = io(entry);
    expect(await runUi(['--detach', '--no-open', '--to', ws], a.io)).toBe(0);
    const info = await readUiInfo(ws);
    pids.push(info!.pid);
    expect(info?.token).toBe('tok');
    expect(info?.pid).not.toBe(process.pid);
  }, 30000);

  it('says why when the UI stops as it starts, quoting its log', async () => {
    const { ws, entry } = await fakeCli();
    const a = io(entry, { FAKE_UI_FAIL: '1' });
    expect(await runUi(['--detach', '--no-open', '--to', ws], a.io)).toBe(1);
    expect(a.alerts).toHaveLength(1);
    expect(a.alerts[0]).toMatch(/stopped as it started \(status 3\)/);
    expect(a.alerts[0]).toContain('boom: no shared server');
  }, 30000);
});
