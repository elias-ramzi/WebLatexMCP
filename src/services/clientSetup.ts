import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSkills } from '../lib/skills.js';
import { toPosix } from '../lib/paths.js';
import { quoteId } from '../lib/projectId.js';

/**
 * One-command setup for desktop apps — Antigravity, Mistral Vibe, and Claude Desktop — so users
 * get both the MCP server and every bundled skill without cloning the repo or hand-editing config
 * files.
 */

export type SetupTarget = 'antigravity' | 'mistral-vibe' | 'claude-desktop';

export interface SetupOptions {
  /** Override the target root (Antigravity plugins dir, Vibe home, or Claude Desktop export dir). */
  dir?: string;
  /** Point MCP config at this package's local `dist/index.js` instead of `npx -y web-latex-mcp`. */
  local?: boolean;
  /** Test seam: home directory (defaults to `os.homedir()`). */
  homeDir?: string;
  /** Test seam: process env (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Test seam: bundled skills source directory. */
  skillsDir?: string;
  /** Test seam: path to `dist/index.js` when `local` is true. */
  entryPath?: string;
}

export interface SetupResult {
  target: SetupTarget;
  root: string;
  skills: string[];
  filesWritten: string[];
  notes: string[];
}

/** Resolve a user-facing alias to a canonical setup target. */
export function parseSetupTarget(raw: string | undefined): SetupTarget | undefined {
  switch (raw?.toLowerCase()) {
    case 'antigravity':
    case 'agy':
      return 'antigravity';
    case 'mistral-vibe':
    case 'mistral':
    case 'vibe':
      return 'mistral-vibe';
    case 'claude-desktop':
    case 'claude':
      return 'claude-desktop';
    default:
      return undefined;
  }
}

function defaultSkillsDir(env: NodeJS.ProcessEnv): string {
  const override = env.WEB_LATEX_MCP_SKILLS_DIR?.trim();
  if (override) return path.resolve(override);
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.claude/skills');
}

function defaultEntryPath(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../index.js');
}

function serverCommand(opts: SetupOptions): { command: string; args: string[] } {
  if (opts.local) {
    return { command: 'node', args: [opts.entryPath ?? defaultEntryPath()] };
  }
  return { command: 'npx', args: ['-y', 'web-latex-mcp'] };
}

/** Collect every valid skill folder under `skillsDir`, sorted by skill slug. */
async function collectSkillDirs(
  skillsDir: string,
  env: NodeJS.ProcessEnv,
): Promise<Array<{ name: string; srcDir: string; skillFile: string }>> {
  const skills = await loadSkills({ ...env, WEB_LATEX_MCP_SKILLS_DIR: skillsDir });
  const entries = await readdir(skillsDir, { withFileTypes: true }).catch(() => []);
  const byDir = new Map<string, string>();
  for (const e of entries) {
    if (e.isDirectory()) byDir.set(e.name, path.join(skillsDir, e.name));
  }
  const out: Array<{ name: string; srcDir: string; skillFile: string }> = [];
  for (const s of skills) {
    const dir = byDir.get(s.name);
    if (!dir) continue;
    out.push({ name: s.name, srcDir: dir, skillFile: path.join(dir, 'SKILL.md') });
  }
  return out;
}

/** Copy every bundled skill directory into `<destSkillsDir>/<name>/`, replacing prior copies. */
async function copySkillsInto(
  skillDirs: ReadonlyArray<{ name: string; srcDir: string }>,
  destSkillsDir: string,
): Promise<string[]> {
  await mkdir(destSkillsDir, { recursive: true });
  const written: string[] = [];
  for (const s of skillDirs) {
    const dest = path.join(destSkillsDir, s.name);
    await rm(dest, { recursive: true, force: true });
    await cp(s.srcDir, dest, { recursive: true });
    written.push(dest);
  }
  return written;
}

// ---- Minimal pure-TS Store ZIP writer (CRC32 + local/central headers, zero external deps)

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Build a standard ZIP archive (Store method, UTF-8 names) from `{ name, data }` entries. */
export function buildZip(entries: ReadonlyArray<{ name: string; data: Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf8');
    const crc = crc32(entry.data);
    const size = entry.data.length;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // local file header signature
    local.writeUInt16LE(20, 4); // version needed (2.0)
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(0, 8); // compression: store
    local.writeUInt16LE(0, 10); // mod time
    local.writeUInt16LE(0, 12); // mod date
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(size, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28); // extra len
    locals.push(local, nameBuf, entry.data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); // central dir header signature
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8); // UTF-8 flag
    central.writeUInt16LE(0, 10); // compression: store
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(size, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // extra len
    central.writeUInt16LE(0, 32); // comment len
    central.writeUInt16LE(0, 34); // disk start
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + entry.data.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // end of central dir signature
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, centralBuf, eocd]);
}

// ---- Target installers

async function setupAntigravity(
  opts: SetupOptions,
  skillDirs: ReadonlyArray<{ name: string; srcDir: string }>,
): Promise<SetupResult> {
  const home = opts.homeDir ?? os.homedir();
  const pluginsRoot = opts.dir
    ? path.resolve(opts.dir)
    : path.join(home, '.gemini', 'config', 'plugins');
  const pluginDir = path.join(pluginsRoot, 'web-latex-mcp');
  await mkdir(pluginDir, { recursive: true });

  const pluginJson = path.join(pluginDir, 'plugin.json');
  const mcpConfig = path.join(pluginDir, 'mcp_config.json');
  const srv = serverCommand(opts);

  await writeFile(
    pluginJson,
    `${JSON.stringify(
      {
        name: 'web-latex-mcp',
        author: { name: 'Elias Ramzi', url: 'https://github.com/elias-ramzi' },
        homepage: 'https://github.com/elias-ramzi/WebLatexMCP',
        repository: { type: 'git', url: 'https://github.com/elias-ramzi/WebLatexMCP' },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  await writeFile(
    mcpConfig,
    `${JSON.stringify(
      {
        mcpServers: {
          'web-latex-mcp': {
            command: srv.command,
            args: srv.args,
          },
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  const skillWritten = await copySkillsInto(skillDirs, path.join(pluginDir, 'skills'));
  return {
    target: 'antigravity',
    root: pluginDir,
    skills: skillDirs.map((s) => s.name),
    filesWritten: [pluginJson, mcpConfig, ...skillWritten],
    notes: [
      'Restart Antigravity (or reload plugins) so it picks up the web-latex-mcp plugin and skills.',
      'Your Overleaf/GitHub tokens stay out of this config — ask Antigravity to open `credential_portal`.',
    ],
  };
}

function tomlString(s: string): string {
  return JSON.stringify(s);
}

async function setupMistralVibe(
  opts: SetupOptions,
  skillDirs: ReadonlyArray<{ name: string; srcDir: string }>,
): Promise<SetupResult> {
  const home = opts.homeDir ?? os.homedir();
  const env = opts.env ?? process.env;
  const vibeHome = opts.dir
    ? path.resolve(opts.dir)
    : env.VIBE_HOME?.trim()
      ? path.resolve(env.VIBE_HOME.trim())
      : path.join(home, '.vibe');

  await mkdir(vibeHome, { recursive: true });
  const skillWritten = await copySkillsInto(skillDirs, path.join(vibeHome, 'skills'));

  const configPath = path.join(vibeHome, 'config.toml');
  let existing = '';
  try {
    existing = await readFile(configPath, 'utf8');
  } catch {
    // create fresh config.toml
  }

  const alreadyConfigured = /^\s*name\s*=\s*["']web-latex-mcp["']/m.test(existing);
  const filesWritten = [...skillWritten];
  const notes: string[] = [];

  if (!alreadyConfigured) {
    const srv = serverCommand(opts);
    const block = [
      '[[mcp_servers]]',
      'name = "web-latex-mcp"',
      'transport = "stdio"',
      `command = ${tomlString(srv.command)}`,
      `args = [${srv.args.map(tomlString).join(', ')}]`,
      '',
    ].join('\n');
    const sep =
      existing.length > 0 && !existing.endsWith('\n') ? '\n\n' : existing.length > 0 ? '\n' : '';
    await writeFile(configPath, `${existing}${sep}${block}`, 'utf8');
    filesWritten.push(configPath);
  } else {
    notes.push(`Kept existing web-latex-mcp entry in ${quoteId(toPosix(configPath))}.`);
  }

  notes.push(
    'Start Mistral Vibe and run `/mcp` to verify `web-latex-mcp`, then ask it to open `credential_portal` and `register_project`.',
  );

  return {
    target: 'mistral-vibe',
    root: vibeHome,
    skills: skillDirs.map((s) => s.name),
    filesWritten,
    notes,
  };
}

async function setupClaudeDesktop(
  opts: SetupOptions,
  skillDirs: ReadonlyArray<{ name: string; srcDir: string; skillFile: string }>,
): Promise<SetupResult> {
  const home = opts.homeDir ?? os.homedir();
  const outDir = opts.dir
    ? path.resolve(opts.dir)
    : path.join(home, 'Downloads', 'web-latex-mcp-skills');
  await mkdir(outDir, { recursive: true });

  const filesWritten: string[] = [];
  for (const s of skillDirs) {
    const data = await readFile(s.skillFile);
    const zipBuf = buildZip([{ name: `${s.name}/SKILL.md`, data }]);
    const zipPath = path.join(outDir, `${s.name}.zip`);
    await writeFile(zipPath, zipBuf);
    filesWritten.push(zipPath);
  }

  return {
    target: 'claude-desktop',
    root: outDir,
    skills: skillDirs.map((s) => s.name),
    filesWritten,
    notes: [
      'In Claude Desktop, open Customize → Skills → + → Create skill and upload each .zip file from the folder above.',
      'For the MCP server itself, drag `web-latex-mcp.mcpb` from the latest GitHub Release onto Claude Desktop.',
    ],
  };
}

/** Run one-command setup for `target`. */
export async function runClientSetup(
  target: SetupTarget,
  opts: SetupOptions = {},
): Promise<SetupResult> {
  const env = opts.env ?? process.env;
  const skillsDir = opts.skillsDir ?? defaultSkillsDir(env);
  const skillDirs = await collectSkillDirs(skillsDir, env);
  if (target === 'antigravity') return setupAntigravity(opts, skillDirs);
  if (target === 'mistral-vibe') return setupMistralVibe(opts, skillDirs);
  return setupClaudeDesktop(opts, skillDirs);
}
