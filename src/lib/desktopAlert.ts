import { execCapture } from './exec.js';
import { isWsl } from './wsl.js';

/**
 * Tell the user something went wrong when there is no terminal to say it in: the desktop shortcut
 * runs `ui --detach` with no console. A dialog where the system has one (AppleScript, a Windows
 * message box, zenity/kdialog), else a notification. Best effort; never throws.
 *
 * The text goes in as an argument, or inside a literal escaped for the one language that reads
 * it (AppleScript, PowerShell), never through a shell.
 */

export function appleScriptString(text: string): string {
  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function powerShellString(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

/** UTF-16LE base64, as `powershell -EncodedCommand` takes it: no quoting on the command line. */
export function encodePowerShell(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

export function alertCommands(
  title: string,
  text: string,
  platform: NodeJS.Platform = process.platform,
  wsl = isWsl(process.env, platform),
): Array<{ cmd: string; args: string[] }> {
  if (platform === 'darwin') {
    return [
      {
        cmd: 'osascript',
        args: [
          '-e',
          `display alert ${appleScriptString(title)} message ${appleScriptString(text)} as critical`,
        ],
      },
    ];
  }
  if (platform === 'win32' || wsl) {
    const script =
      'Add-Type -AssemblyName PresentationFramework; ' +
      `[System.Windows.MessageBox]::Show(${powerShellString(text)}, ${powerShellString(title)}) | Out-Null`;
    return [
      {
        cmd: platform === 'win32' ? 'powershell' : 'powershell.exe',
        args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShell(script)],
      },
    ];
  }
  return [
    { cmd: 'zenity', args: ['--error', `--title=${title}`, `--text=${text}`, '--no-markup'] },
    { cmd: 'kdialog', args: ['--title', title, '--error', text] },
    { cmd: 'notify-send', args: [title, text] },
  ];
}

export async function desktopAlert(title: string, text: string): Promise<boolean> {
  for (const { cmd, args } of alertCommands(title, text)) {
    try {
      // A dialog waits for its OK: long enough for someone to read it.
      const res = await execCapture(cmd, args, { timeoutMs: 10 * 60_000 });
      if (res.code === 0) return true;
    } catch {
      // not installed: the next one
    }
  }
  return false;
}
