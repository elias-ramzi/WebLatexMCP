import { describe, it, expect, afterEach } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

/**
 * The Mistral path (docs/install/mistral.md): Vibe Code CLI registers this server over stdio
 * with a TOML `[[mcp_servers]]` block, which lands as plain env vars — the projects JSON is a
 * literal string, there is no `$VAR` interpolation. This test spawns the server exactly the way
 * that registration does and drives the MCP handshake a client like Vibe performs. No network,
 * no TeX: standalone mode, an empty workspace, a project URL that is never cloned.
 */

const ENTRY = fileURLToPath(new URL('../../src/index.ts', import.meta.url));

describe('registered the way Vibe (Mistral) registers it', { timeout: 90_000 }, () => {
  const cleanups: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    for (const c of cleanups.splice(0).reverse()) await c().catch(() => {});
  });

  /** The developer's environment without this server's settings or anything secret-looking. */
  function hermeticEnv(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined || k.startsWith('WEB_LATEX_MCP_')) continue;
      if (/(^|_)(TOKEN|SECRET|PASSWORD|CREDENTIALS?|API_?KEY|AUTH)(_|$)/i.test(k)) continue;
      env[k] = v;
    }
    return env;
  }

  async function vibeClient(workspace: string): Promise<{
    c: Client;
    transport: StdioClientTransport;
    stderrLines: string[];
  }> {
    // The env exactly as the `[[mcp_servers]]` block in docs/install/mistral.md sets it: the
    // projects value is one literal string, the single quotes of the TOML literal are not part
    // of it.
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', ENTRY],
      env: {
        ...hermeticEnv(),
        WEB_LATEX_MCP_WORKSPACE: workspace,
        WEB_LATEX_MCP_STANDALONE: '1',
        WEB_LATEX_MCP_PROJECTS:
          '{"paper":{"gitUrl":"https://github.com/me/paper","branch":"main"}}',
        WEB_LATEX_MCP_DEFAULT_PROJECT: 'paper',
      },
      stderr: 'pipe',
    });
    const stderrLines: string[] = [];
    let stderrBuf = '';
    transport.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString();
      let idx;
      while ((idx = stderrBuf.indexOf('\n')) >= 0) {
        stderrLines.push(stderrBuf.slice(0, idx));
        stderrBuf = stderrBuf.slice(idx + 1);
      }
    });
    // A client named the way Mistral's Vibe CLI names itself.
    const c = new Client({ name: 'vibe', version: '0.0.0' });
    await c.connect(transport);
    cleanups.push(() => c.close());
    return { c, transport, stderrLines };
  }

  it('completes the stdio handshake and logs the ready line the guide promises', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'wlm-vibe-'));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));

    const { c, stderrLines } = await vibeClient(workspace);

    // The advertised version is the real package version, not a placeholder.
    expect(c.getServerVersion()?.name).toBe('web-latex-mcp');
    expect(c.getServerVersion()?.version).toMatch(/^\d+\.\d+\.\d+/);
    // docs/install/mistral.md: "It logs `server ready on stdio` to stderr".
    expect(stderrLines.some((l) => l.includes('server ready on stdio'))).toBe(true);

    await c.close();
  });

  it('lists every tool the Mistral guide tells the user to try', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'wlm-vibe-'));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));

    const { c } = await vibeClient(workspace);
    const { tools } = await c.listTools();
    const names = tools.map((t) => t.name);

    // The tools named in docs/install/mistral.md's Verify step and project setup.
    for (const name of [
      'project_sync',
      'list_files',
      'read_file',
      'compile',
      'status',
      'push',
      'register_project',
      'credential_portal',
      'set_credential',
      'doctor',
      'viewer',
      'server_info',
    ]) {
      expect(names).toContain(name);
    }

    await c.close();
  });

  it('serves the guide resources and MCP instructions the guide promises', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'wlm-vibe-'));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));

    const { c } = await vibeClient(workspace);

    // docs/install/mistral.md: guides are surfaced both as MCP instructions and as resources.
    expect(c.getInstructions() ?? '').toBeTruthy();
    const { resources } = await c.listResources();
    const uris = resources.map((r) => r.uri);
    expect(uris).toContain('guide://latex/writing-guide');
    expect(uris).toContain('guide://latex/concurrency');

    await c.close();
  });

  it('reports stdio mode, and the env-registered project shows up in list_projects', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'wlm-vibe-'));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));

    const { c } = await vibeClient(workspace);
    const info = await c.callTool({ name: 'server_info', arguments: {} });
    expect((info.structuredContent as Record<string, unknown>).mode).toBe('stdio');

    // WEB_LATEX_MCP_PROJECTS / WEB_LATEX_MCP_DEFAULT_PROJECT from the TOML block take effect:
    // the project is registered without any register_project call.
    const listed = await c.callTool({ name: 'list_projects', arguments: {} });
    const text = (listed.content as Array<{ type: string; text?: string }>)
      .map((b) => b.text ?? '')
      .join('\n');
    expect(text).toContain('paper');

    await c.close();
  });
});
