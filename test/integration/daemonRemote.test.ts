import { afterEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { startDaemon, type RunningDaemon } from '../../src/daemon/daemon.js';
import { runDaemonCommand } from '../../src/daemon/daemonCommand.js';
import { CredentialResolver } from '../../src/services/auth.js';
import { ProjectRegistry } from '../../src/services/projectRegistry.js';
import { ProjectManager } from '../../src/services/projectManager.js';
import type { TailscalePairing } from '../../src/daemon/tailscaleRemote.js';
import { expectNoUndeclaredKeys } from '../helpers/outputSchema.js';
import { isScopeOpen } from '../../src/lib/openScopes.js';
import { TASKS_EXTENSION } from '../../src/lib/tasks.js';

const IDENTITY = { name: 'Test', email: 'test@example.com' };
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {});
});

async function setup(
  options: { noDefault?: boolean; maxSessions?: number } = {},
): Promise<{ daemon: RunningDaemon; workspace: string; remotePort: number }> {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'wlm-daemon-remote-it-'));
  cleanups.push(() => rm(workspace, { recursive: true, force: true }));
  const projectDir = path.join(workspace, 'demo');
  await mkdir(projectDir, { recursive: true });
  const daemon = await startDaemon({
    config: {
      workspaceRoot: workspace,
      projects: [{ id: 'demo', mode: 'local', path: projectDir }],
      ...(options.noDefault ? {} : { defaultProject: 'demo' }),
      sessionId: 'daemon',
    },
    env: {},
    credentials: new CredentialResolver({}),
    identity: IDENTITY,
    registry: new ProjectRegistry(workspace),
    keepAlive: true,
    ...(options.maxSessions !== undefined ? { maxSessions: options.maxSessions } : {}),
    tailscale: { address: '127.0.0.1', port: 0, allowLoopback: true, computer: 'Test Mac' },
    log: () => {},
  });
  cleanups.push(() => daemon.stop('test over'));
  const remote = daemon.remote!.status();
  return { daemon, workspace, remotePort: remote.port };
}

async function localControl(
  daemon: RunningDaemon,
  method: string,
  pathName: string,
  body?: unknown,
): Promise<unknown> {
  const response = await fetch(`http://127.0.0.1:${daemon.port}${pathName}`, {
    method,
    headers: {
      authorization: `Bearer ${daemon.token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${response.status}: ${text}`);
  return JSON.parse(text) as unknown;
}

async function command(
  workspace: string,
  args: string[],
): Promise<{ status: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const status = await runDaemonCommand(args, {
    env: { WEB_LATEX_MCP_WORKSPACE: workspace },
    cwd: os.tmpdir(),
    out: (text) => (out += text),
    err: (text) => (err += text),
  });
  return { status, out, err };
}

interface RawAnswer {
  status: number;
  body: string;
}

function raw(
  port: number,
  options: {
    method?: string;
    path?: string;
    token?: string;
    headers?: Record<string, string>;
    body?: unknown;
  } = {},
): Promise<RawAnswer> {
  return new Promise((resolve, reject) => {
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path: options.path ?? '/mcp',
        headers: {
          ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
          ...(body !== undefined
            ? {
                'content-type': 'application/json',
                'content-length': String(Buffer.byteLength(body)),
              }
            : {}),
          ...options.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

async function pairPhone(
  daemon: RunningDaemon,
  remotePort: number,
  name: string,
): Promise<{
  token: string;
  id: string;
}> {
  const pairing = (await localControl(daemon, 'POST', '/remote/pairing')) as TailscalePairing;
  const code = new URL(pairing.link).searchParams.get('code')!;
  const answer = await raw(remotePort, {
    method: 'POST',
    path: '/pair',
    body: { code, name },
  });
  expect(answer.status).toBe(200);
  const paired = JSON.parse(answer.body) as { token: string; device: { id: string } };
  return { token: paired.token, id: paired.device.id };
}

async function connectPhone(
  daemon: RunningDaemon,
  token: string,
  modern = false,
): Promise<{
  client: Client;
  transport: StreamableHTTPClientTransport;
}> {
  const transport = new StreamableHTTPClientTransport(new URL(daemon.remote!.status().url), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  const client = new Client(
    { name: 'ios-slice', version: '0.0.0' },
    modern ? { versionNegotiation: { mode: 'auto' } } : undefined,
  );
  try {
    await client.connect(transport);
  } catch (err) {
    await client.close().catch(() => {});
    throw err;
  }
  cleanups.push(() => client.close());
  return { client, transport };
}

describe('direct daemon MCP over the Tailscale listener', () => {
  it('pairs through loopback control and serves only the read-only preview tools', async () => {
    const { daemon, remotePort, workspace } = await setup();
    const phone = await pairPhone(daemon, remotePort, 'Phone');
    const { client } = await connectPhone(daemon, phone.token);

    const info = await client.callTool({ name: 'server_info', arguments: {} });
    expect(info.isError).toBeFalsy();
    expect(info.structuredContent).toMatchObject({
      mode: 'daemon',
      sessionId: `ios-${phone.id}`,
    });
    const projects = await client.callTool({ name: 'list_projects', arguments: {} });
    expect(projects.isError).toBeFalsy();
    expect(projects.structuredContent).toMatchObject({ projects: [{ project: 'demo' }] });
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'chat_snapshot',
      'list_projects',
      'server_info',
    ]);
    expect(client.getInstructions()).toBeUndefined();
    await expect(client.listResources()).resolves.toEqual({ resources: [] });
    await expect(client.listPrompts()).resolves.toEqual({ prompts: [] });
    const snapshot = await client.callTool({ name: 'chat_snapshot', arguments: {} });
    expect(snapshot.isError).toBeFalsy();
    expect(snapshot.structuredContent).toEqual({
      project: 'demo',
      status: 'off',
      agent: 'antigravity',
      mode: 'auto',
      model: 'gemini-4-neon',
      effort: 'medium',
    });
    await expectNoUndeclaredKeys(client, 'chat_snapshot', snapshot.structuredContent);

    const denied = await client
      .callTool({
        name: 'write_file',
        arguments: { project: 'demo', path: 'main.tex', content: 'not allowed' },
      })
      .then((result) => result.isError === true)
      .catch(() => true);
    expect(denied, 'the preview must not expose daemon write tools').toBe(true);
    await expect(access(path.join(workspace, 'demo', 'main.tex'))).rejects.toThrow();

    // The ordinary loopback client remains independent and does not inherit the phone principal.
    const localTransport = new StreamableHTTPClientTransport(new URL(daemon.url), {
      requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
    });
    const local = new Client({ name: 'local', version: '0.0.0' });
    await local.connect(localTransport);
    cleanups.push(() => local.close());
    const localInfo = await local.callTool({ name: 'server_info', arguments: {} });
    expect(localInfo.structuredContent).toMatchObject({ mode: 'daemon' });
    expect((localInfo.structuredContent as { sessionId?: string }).sessionId).not.toBe(
      `ios-${phone.id}`,
    );
    const localTools = await local.listTools();
    expect(localTools.tools.some((tool) => tool.name === 'chat_snapshot')).toBe(false);
    expect(localTools.tools.some((tool) => tool.name === 'write_file')).toBe(true);
    expect(local.getInstructions()).toBeTruthy();
    await expect(local.listResources()).resolves.toBeDefined();
    await expect(local.listPrompts()).resolves.toBeDefined();

    const status = (await localControl(daemon, 'GET', '/remote/status')) as {
      on: boolean;
      devices: Array<{ id: string }>;
    };
    expect(status.on).toBe(true);
    expect(status.devices.map((device) => device.id)).toEqual([phone.id]);
    expect((await raw(remotePort, { path: '/remote/status', token: phone.token })).status).toBe(
      404,
    );
  });

  it('reports a workspace with projects but no default without probing an agent', async () => {
    const { daemon, remotePort } = await setup({ noDefault: true });
    const phone = await pairPhone(daemon, remotePort, 'No default');
    const { client } = await connectPhone(daemon, phone.token);
    const snapshot = await client.callTool({ name: 'chat_snapshot', arguments: {} });
    expect(snapshot.isError).toBeFalsy();
    expect(snapshot.structuredContent).toEqual({
      project: null,
      status: 'unconfigured',
      agent: null,
      mode: null,
    });
    await expectNoUndeclaredKeys(client, 'chat_snapshot', snapshot.structuredContent);
    const explicit = await client.callTool({
      name: 'chat_snapshot',
      arguments: { project: 'demo' },
    });
    expect(explicit.structuredContent).toMatchObject({
      project: 'demo',
      status: 'off',
      agent: 'antigravity',
      mode: 'auto',
      model: 'gemini-4-neon',
      effort: 'medium',
    });
    await expectNoUndeclaredKeys(client, 'chat_snapshot', explicit.structuredContent);
  });

  it('refuses another device’s legacy session id and revokes the owner’s access', async () => {
    const { daemon, remotePort, workspace } = await setup();
    const first = await pairPhone(daemon, remotePort, 'First');
    const second = await pairPhone(daemon, remotePort, 'Second');
    const a = await connectPhone(daemon, first.token);
    const sessionId = a.transport.sessionId;
    expect(sessionId).toBeTruthy();

    const replay = await raw(remotePort, {
      method: 'POST',
      token: second.token,
      headers: {
        accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId!,
      },
      body: { jsonrpc: '2.0', id: 99, method: 'tools/list', params: {} },
    });
    expect(replay.status).toBe(404);
    expect(replay.body).toContain('Session not found');

    await daemon.remote!.removeDevice(first.id);
    expect(daemon.sessionIds()).not.toContain(`ios-${first.id}`);
    await expect.poll(() => isScopeOpen(workspace, `ios-${first.id}`)).toBe(false);
    expect((await raw(remotePort, { token: first.token })).status).toBe(401);
    await expect(a.client.callTool({ name: 'server_info', arguments: {} })).rejects.toThrow();
    // The second device is unaffected by the first device's revocation.
    const b = await connectPhone(daemon, second.token);
    expect((await b.client.callTool({ name: 'server_info', arguments: {} })).isError).toBeFalsy();
  });

  it('reserves loopback capacity when a phone reconnects', async () => {
    const { daemon, remotePort } = await setup({ maxSessions: 2 });
    const phone = await pairPhone(daemon, remotePort, 'Quota phone');
    await connectPhone(daemon, phone.token);
    await expect(connectPhone(daemon, phone.token)).rejects.toThrow();
    expect(daemon.sessionIds()).toEqual([`ios-${phone.id}`]);

    const localTransport = new StreamableHTTPClientTransport(new URL(daemon.url), {
      requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
    });
    const local = new Client({ name: 'local-after-reconnect', version: '0.0.0' });
    await local.connect(localTransport);
    cleanups.push(() => local.close());
    expect((await local.callTool({ name: 'server_info', arguments: {} })).isError).toBeFalsy();
  });

  it('applies the remote session quota to modern discovery probes', async () => {
    const { daemon, remotePort } = await setup({ maxSessions: 2 });
    const first = await pairPhone(daemon, remotePort, 'Occupied slot');
    const second = await pairPhone(daemon, remotePort, 'Discovery probe');
    await connectPhone(daemon, first.token);
    const discover = await raw(remotePort, {
      method: 'POST',
      token: second.token,
      headers: {
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'server/discover',
      },
      body: {
        jsonrpc: '2.0',
        id: 'remote-discover-over-quota',
        method: 'server/discover',
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': { name: 'ios-slice', version: '0.0.0' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      },
    });
    expect(discover.status).toBe(503);
    expect(discover.body).toContain('Direct-MCP session limit reached');
    expect(daemon.sessionIds()).toEqual([`ios-${first.id}`]);
  });

  it('closes streams and scopes even when revocation cannot be persisted', async () => {
    const { daemon, remotePort, workspace } = await setup();
    const phone = await pairPhone(daemon, remotePort, 'Disk failure');
    await connectPhone(daemon, phone.token);
    const remoteDir = path.join(workspace, '.daemon', 'remote');
    await rm(remoteDir, { recursive: true, force: true });
    await writeFile(remoteDir, 'not a directory');

    await expect(daemon.remote!.removeDevice(phone.id)).rejects.toThrow();
    expect(daemon.sessionIds()).toEqual([]);
    await expect.poll(() => isScopeOpen(workspace, `ios-${phone.id}`)).toBe(false);
    expect((await raw(remotePort, { token: phone.token })).status).toBe(401);
  });

  it('awaits a revocation already draining when the daemon stops', async () => {
    const { daemon, remotePort, workspace } = await setup();
    const phone = await pairPhone(daemon, remotePort, 'Drain phone');
    await connectPhone(daemon, phone.token);
    let markDraining!: () => void;
    const draining = new Promise<void>((resolve) => (markDraining = resolve));
    let releaseDrain!: () => void;
    const drain = new Promise<void>((resolve) => (releaseDrain = resolve));
    const whenIdle = vi.spyOn(ProjectManager.prototype, 'whenIdle').mockImplementation(() => {
      markDraining();
      return drain;
    });
    let released = false;
    void daemon.stopped.then(() => {
      released = true;
    });
    try {
      await daemon.remote!.removeDevice(phone.id);
      await draining;
      const stopping = daemon.stop('stop during revocation drain');
      // Give an incorrect stop enough turns to finish and release the lock without the drain.
      await new Promise((resolve) => setTimeout(resolve, 25));
      const releasedBeforeDrain = released;
      const scopeOpenBeforeDrain = isScopeOpen(workspace, `ios-${phone.id}`);
      releaseDrain();
      await stopping;
      await daemon.stopped;
      expect(releasedBeforeDrain).toBe(false);
      expect(scopeOpenBeforeDrain).toBe(true);
      expect(released).toBe(true);
      expect(isScopeOpen(workspace, `ios-${phone.id}`)).toBe(false);
    } finally {
      releaseDrain();
      whenIdle.mockRestore();
    }
  });

  it('keeps pairing administration in the loopback daemon command', async () => {
    const { daemon, remotePort, workspace } = await setup();
    expect((await command(workspace, ['devices'])).out).toContain('No phones are paired');
    const pairing = await command(workspace, ['pair']);
    expect(pairing.status).toBe(0);
    expect(pairing.out).toContain('weblatex://pair?');
    expect(pairing.out).not.toContain(daemon.token);

    const phone = await pairPhone(daemon, remotePort, 'CLI phone');
    const devices = await command(workspace, ['devices']);
    expect(devices.status).toBe(0);
    expect(devices.out).toContain(phone.id);
    expect(devices.out).toContain('CLI phone');
    expect(devices.out).not.toContain(phone.token);

    const restart = await command(workspace, ['restart']);
    expect(restart.status).toBe(1);
    expect(restart.err).toContain('direct MCP enabled');
    expect((await command(workspace, ['unpair', phone.id])).status).toBe(0);
    expect((await command(workspace, ['devices'])).out).toContain('No phones are paired');
    expect((await command(workspace, ['unpair', '--force'])).status).toBe(2);
  });

  it('applies the same preview boundary and revocation to a modern protocol session', async () => {
    const { daemon, remotePort, workspace } = await setup();
    const phone = await pairPhone(daemon, remotePort, 'Modern phone');
    const { client } = await connectPhone(daemon, phone.token, true);
    expect(client.getProtocolEra()).toBe('modern');
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'chat_snapshot',
      'list_projects',
      'server_info',
    ]);
    expect(client.getInstructions()).toBeUndefined();
    await expect(client.listResources()).resolves.toEqual({ resources: [] });
    await expect(client.listPrompts()).resolves.toEqual({ prompts: [] });
    const capabilities = client.getServerCapabilities() as
      | { extensions?: Record<string, unknown> }
      | undefined;
    expect(capabilities?.extensions?.[TASKS_EXTENSION]).toBeUndefined();
    const compile = await raw(remotePort, {
      method: 'POST',
      token: phone.token,
      headers: {
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/call',
        'mcp-name': 'compile',
      },
      body: {
        jsonrpc: '2.0',
        id: 'remote-compile-must-not-run',
        method: 'tools/call',
        params: {
          name: 'compile',
          arguments: {},
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': { name: 'ios-slice', version: '0.0.0' },
            'io.modelcontextprotocol/clientCapabilities': {
              extensions: { [TASKS_EXTENSION]: {} },
            },
          },
        },
      },
    });
    expect(compile.body).not.toContain('"resultType":"task"');
    expect(compile.body).toContain('error');
    const info = await client.callTool({ name: 'server_info', arguments: {} });
    expect(info.structuredContent).toMatchObject({ sessionId: `ios-${phone.id}` });
    expect(daemon.sessionIds()).toEqual([`ios-${phone.id}`]);

    await daemon.remote!.removeDevice(phone.id);
    expect(daemon.sessionIds()).toEqual([]);
    await expect.poll(() => isScopeOpen(workspace, `ios-${phone.id}`)).toBe(false);
    expect((await raw(remotePort, { token: phone.token })).status).toBe(401);
  });
});
