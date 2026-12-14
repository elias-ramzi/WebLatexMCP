import { describe, it, expect, afterEach } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

/**
 * The Gemini / Antigravity path (docs/install/gemini.md): Antigravity (`mcp_config.json`,
 * `agy mcp add`) and Gemini CLI / Code Assist (`settings.json`) launch WebLatexMCP over stdio.
 * This test spawns the server the way those registrations do and exercises the MCP handshake,
 * tool/resource/skill discovery, env-based project registration, and a local project edit/read
 * round trip. No network, no TeX, no model turn.
 */

const ENTRY = fileURLToPath(new URL('../../src/index.ts', import.meta.url));

describe('registered the way Gemini / Antigravity registers it', { timeout: 90_000 }, () => {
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

  async function geminiClient(
    workspace: string,
    extraEnv: Record<string, string> = {},
  ): Promise<{
    c: Client;
    transport: StdioClientTransport;
    stderrLines: string[];
  }> {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', ENTRY],
      env: {
        ...hermeticEnv(),
        WEB_LATEX_MCP_WORKSPACE: workspace,
        WEB_LATEX_MCP_STANDALONE: '1',
        ...extraEnv,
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
    const c = new Client({ name: 'antigravity', version: '0.0.0' });
    await c.connect(transport);
    cleanups.push(() => c.close());
    return { c, transport, stderrLines };
  }

  function textOf(result: Awaited<ReturnType<Client['callTool']>>): string {
    return (result.content as Array<{ type: string; text?: string }>)
      .map((b) => b.text ?? '')
      .join('\n');
  }

  it('completes the stdio handshake and logs the ready line the guide promises', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'wlm-gemini-'));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));

    const { c, stderrLines } = await geminiClient(workspace);

    expect(c.getServerVersion()?.name).toBe('web-latex-mcp');
    expect(c.getServerVersion()?.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(stderrLines.some((l) => l.includes('server ready on stdio'))).toBe(true);

    await c.close();
  });

  it('lists every tool the Gemini guide names with dialect-free schemas', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'wlm-gemini-'));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));

    const { c } = await geminiClient(workspace);
    const { tools } = await c.listTools();
    const names = tools.map((t) => t.name);

    for (const name of [
      'server_info',
      'register_project',
      'project_sync',
      'list_files',
      'read_file',
      'edit_file',
      'compile',
      'status',
      'push',
      'credential_portal',
      'set_credential',
      'doctor',
      'viewer',
      'list_skills',
    ]) {
      expect(names).toContain(name);
    }

    // No advertised inputSchema or outputSchema carries a root `$schema` dialect stamp.
    for (const tool of tools) {
      expect('$schema' in tool.inputSchema).toBe(false);
      if (tool.outputSchema) {
        expect('$schema' in tool.outputSchema).toBe(false);
      }
    }

    await c.close();
  });

  it('serves the guide resources, MCP instructions, and bundled skills', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'wlm-gemini-'));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));

    const { c } = await geminiClient(workspace);

    expect(c.getInstructions() ?? '').toBeTruthy();
    const { resources } = await c.listResources();
    const uris = resources.map((r) => r.uri);
    expect(uris).toContain('guide://latex/writing-guide');
    expect(uris).toContain('guide://latex/concurrency');

    const skillsResult = await c.callTool({ name: 'list_skills', arguments: {} });
    expect(skillsResult.isError).not.toBe(true);
    expect(textOf(skillsResult)).toContain('proofread-document');

    await c.close();
  });

  it('registers a local project, edits main.tex, and reads it back', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'wlm-gemini-local-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const workspace = path.join(root, 'workspace');
    const projectDir = path.join(root, 'paper');
    await mkdir(workspace, { recursive: true });
    await mkdir(projectDir, { recursive: true });
    await writeFile(
      path.join(projectDir, 'main.tex'),
      '\\documentclass{article}\n\\begin{document}\nHello world.\n\\end{document}\n',
    );

    const { c } = await geminiClient(workspace);

    const info = await c.callTool({ name: 'server_info', arguments: {} });
    expect((info.structuredContent as Record<string, unknown>).mode).toBe('stdio');

    const reg = await c.callTool({
      name: 'register_project',
      arguments: { project: 'paper', path: projectDir },
    });
    expect(reg.isError).not.toBe(true);

    const edit = await c.callTool({
      name: 'edit_file',
      arguments: {
        project: 'paper',
        path: 'main.tex',
        edits: [{ oldString: 'Hello world.', newString: 'Hello Gemini Antigravity.' }],
      },
    });
    expect(edit.isError).not.toBe(true);

    const read = await c.callTool({
      name: 'read_file',
      arguments: { project: 'paper', path: 'main.tex' },
    });
    expect(read.isError).not.toBe(true);
    expect(textOf(read)).toContain('Hello Gemini Antigravity.');

    await c.close();
  });

  it('registers projects passed via WEB_LATEX_MCP_PROJECTS in mcp_config.json / settings.json', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'wlm-gemini-env-'));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));

    const { c } = await geminiClient(workspace, {
      WEB_LATEX_MCP_PROJECTS: '{"paper":{"gitUrl":"https://github.com/me/paper","branch":"main"}}',
      WEB_LATEX_MCP_DEFAULT_PROJECT: 'paper',
    });

    const listed = await c.callTool({ name: 'list_projects', arguments: {} });
    expect(listed.isError).not.toBe(true);
    expect(textOf(listed)).toContain('paper');

    await c.close();
  });
});
