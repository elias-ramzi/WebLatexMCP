import { afterEach, describe, expect, it } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { buildZip, parseSetupTarget, runClientSetup } from '../../src/services/clientSetup.js';
import { runCli } from '../../src/cli.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function tmp(): Promise<string> {
  const d = await mkdtemp(path.join(os.tmpdir(), 'wlm-setup-'));
  dirs.push(d);
  return d;
}

describe('clientSetup', () => {
  it('resolves desktop app target aliases', () => {
    expect(parseSetupTarget('antigravity')).toBe('antigravity');
    expect(parseSetupTarget('agy')).toBe('antigravity');
    expect(parseSetupTarget('mistral-vibe')).toBe('mistral-vibe');
    expect(parseSetupTarget('vibe')).toBe('mistral-vibe');
    expect(parseSetupTarget('claude-desktop')).toBe('claude-desktop');
    expect(parseSetupTarget('claude')).toBe('claude-desktop');
    expect(parseSetupTarget('unknown')).toBeUndefined();
    expect(parseSetupTarget(undefined)).toBeUndefined();
  });

  it('installs the Antigravity plugin with manifest, mcp_config, and all bundled skills', async () => {
    const root = await tmp();
    const res = await runClientSetup('antigravity', { dir: root });
    expect(res.target).toBe('antigravity');
    expect(res.root).toBe(path.join(root, 'web-latex-mcp'));
    expect(res.skills).toContain('verify-citations');
    expect(res.skills).toContain('proofread-document');

    const manifest = JSON.parse(await readFile(path.join(res.root, 'plugin.json'), 'utf8'));
    expect(manifest.name).toBe('web-latex-mcp');

    const mcp = JSON.parse(await readFile(path.join(res.root, 'mcp_config.json'), 'utf8'));
    expect(mcp.mcpServers['web-latex-mcp']).toEqual({
      command: 'npx',
      args: ['-y', 'web-latex-mcp'],
    });

    const skillMd = await readFile(
      path.join(res.root, 'skills', 'verify-citations', 'SKILL.md'),
      'utf8',
    );
    expect(skillMd).toContain('name: verify-citations');

    // --local points mcp_config at the local entry path.
    const localRes = await runClientSetup('antigravity', {
      dir: root,
      local: true,
      entryPath: '/abs/dist/index.js',
    });
    const localMcp = JSON.parse(
      await readFile(path.join(localRes.root, 'mcp_config.json'), 'utf8'),
    );
    expect(localMcp.mcpServers['web-latex-mcp']).toEqual({
      command: 'node',
      args: ['/abs/dist/index.js'],
    });
  });

  it('installs Mistral Vibe skills and appends config.toml idempotently', async () => {
    const vibeHome = await tmp();
    const configPath = path.join(vibeHome, 'config.toml');
    await writeFile(configPath, 'model = "devstral"\n', 'utf8');

    const first = await runClientSetup('mistral-vibe', { dir: vibeHome });
    expect(first.skills).toContain('verify-citations');
    const skillMd = await readFile(
      path.join(vibeHome, 'skills', 'verify-citations', 'SKILL.md'),
      'utf8',
    );
    expect(skillMd).toContain('name: verify-citations');

    const toml = await readFile(configPath, 'utf8');
    expect(toml).toContain('model = "devstral"');
    expect(toml).toContain('[[mcp_servers]]');
    expect(toml).toContain('name = "web-latex-mcp"');
    expect(toml).toContain('command = "npx"');

    // Re-running does not duplicate the MCP block.
    const second = await runClientSetup('mistral-vibe', { dir: vibeHome });
    expect(second.notes.some((n) => n.includes('Kept existing'))).toBe(true);
    const tomlAfter = await readFile(configPath, 'utf8');
    expect(tomlAfter).toBe(toml);
  });

  it('exports valid per-skill .zip archives for Claude Desktop', async () => {
    const outDir = await tmp();
    const res = await runClientSetup('claude-desktop', { dir: outDir });
    expect(res.skills).toContain('verify-citations');

    const zipBuf = await readFile(path.join(outDir, 'verify-citations.zip'));
    // Local file header signature PK\x03\x04 and EOCD signature PK\x05\x06.
    expect(zipBuf.readUInt32LE(0)).toBe(0x04034b50);
    expect(zipBuf.readUInt32LE(zipBuf.length - 22)).toBe(0x06054b50);
    expect(zipBuf.toString('utf8')).toContain('verify-citations/SKILL.md');
    expect(zipBuf.toString('utf8')).toContain('name: verify-citations');
  });

  it('buildZip produces valid Store ZIP headers and lengths', () => {
    const data = Buffer.from('hello world\n', 'utf8');
    const zip = buildZip([{ name: 'test/file.txt', data }]);
    expect(zip.readUInt32LE(0)).toBe(0x04034b50);
    expect(zip.readUInt16LE(8)).toBe(0); // store
    expect(zip.readUInt32LE(18)).toBe(data.length);
    expect(zip.readUInt32LE(22)).toBe(data.length);
    expect(zip.readUInt16LE(zip.length - 12)).toBe(1); // total entries
  });

  it('wires `setup` through runCli and rejects unknown targets', async () => {
    const dir = await tmp();
    const out: string[] = [];
    const err: string[] = [];
    const io = {
      env: process.env,
      cwd: dir,
      out: (s: string) => out.push(s),
      err: (s: string) => err.push(s),
    };

    const bad = await runCli(['setup', 'nope'], io);
    expect(bad).toBe(2);
    expect(err.join('')).toContain('Usage:');

    const ok = await runCli(['setup', 'antigravity', '--dir', dir], io);
    expect(ok).toBe(0);
    expect(out.join('')).toContain('Configured antigravity');
    expect(out.join('')).toContain('verify-citations');
  });
});
