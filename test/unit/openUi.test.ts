import { afterEach, describe, expect, it } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { createContext } from '../../src/context.js';
import { loadConfig } from '../../src/config.js';
import { CredentialResolver } from '../../src/services/auth.js';
import { registerOpenUi, type OpenUiDeps } from '../../src/tools/openUi.js';
import type { UiInfo } from '../../src/ui/uiFiles.js';
import { expectNoUndeclaredKeys } from '../helpers/outputSchema.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function makeClient(deps: OpenUiDeps, defaultProject?: string) {
  const ws = await mkdtemp(path.join(os.tmpdir(), 'wlm-openui-'));
  dirs.push(ws);
  const paperDir = path.join(ws, 'thesis');
  const cfg = loadConfig({ WEB_LATEX_MCP_WORKSPACE: ws }, ws);
  const ctx = createContext(
    {
      ...cfg,
      defaultProject,
      projects: defaultProject ? [{ id: defaultProject, mode: 'local', path: paperDir }] : [],
    },
    new CredentialResolver({}),
    { name: 'Test', email: 'test@example.com' },
  );
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  registerOpenUi(server, ctx, deps);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await client.connect(clientTransport);
  const listed = await client.listTools();
  expect(listed.tools.some((t) => t.name === 'open_ui')).toBe(true);
  return { client, ws };
}

describe('open_ui tool', () => {
  it('reuses a running UI, deep-links to the project, and matches outputSchema', async () => {
    const opened: string[] = [];
    const { client } = await makeClient(
      {
        readInfo: async () => ({ pid: process.pid, port: 7790, token: 'abc123', startedAt: '' }),
        openUrl: async (url) => {
          opened.push(url);
          return true;
        },
      },
      'thesis',
    );

    const res = await client.callTool({ name: 'open_ui', arguments: {} });
    expect(res.isError).toBeFalsy();
    const sc = res.structuredContent as Record<string, unknown>;
    await expectNoUndeclaredKeys(client, 'open_ui', sc);
    expect(sc).toEqual({
      url: 'http://127.0.0.1:7790/?token=abc123#paper/thesis',
      started: false,
      opened: true,
      project: 'thesis',
    });
    expect(opened).toEqual(['http://127.0.0.1:7790/?token=abc123#paper/thesis']);
  });

  it('spawns the UI when none is running and supports open: false', async () => {
    let running: UiInfo | undefined;
    let spawned = 0;
    const { client } = await makeClient({
      readInfo: async () => running,
      spawnUi: () => {
        spawned += 1;
        running = { pid: process.pid, port: 7791, token: 'tok9', startedAt: '' };
      },
      openUrl: async () => true,
      pollIntervalMs: 5,
      startTimeoutMs: 500,
    });

    const res = await client.callTool({ name: 'open_ui', arguments: { open: false } });
    expect(res.isError).toBeFalsy();
    const sc = res.structuredContent as Record<string, unknown>;
    await expectNoUndeclaredKeys(client, 'open_ui', sc);
    expect(spawned).toBe(1);
    expect(sc).toEqual({
      url: 'http://127.0.0.1:7791/?token=tok9',
      started: true,
      opened: false,
    });
  });

  it('refuses an unknown explicit project id', async () => {
    const { client } = await makeClient({
      readInfo: async () => ({ pid: process.pid, port: 7790, token: 't', startedAt: '' }),
      openUrl: async () => true,
    });

    const res = await client.callTool({ name: 'open_ui', arguments: { project: 'missing' } });
    expect(res.isError).toBe(true);
  });
});
