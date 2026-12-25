import { afterEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { startDaemon, type RunningDaemon } from '../../src/daemon/daemon.js';
import { runDaemonCommand } from '../../src/daemon/daemonCommand.js';
import { CredentialResolver } from '../../src/services/auth.js';
import { ProjectRegistry } from '../../src/services/projectRegistry.js';
import { ProjectManager } from '../../src/services/projectManager.js';
import type { TailscalePairing } from '../../src/daemon/tailscaleRemote.js';
import { HEADER_CONNECTION, HEADER_DEVICE } from '../../src/daemon/sessionHeaders.js';
import { expectNoUndeclaredKeys } from '../helpers/outputSchema.js';
import { isScopeOpen } from '../../src/lib/openScopes.js';
import { TASKS_EXTENSION } from '../../src/lib/tasks.js';
import { buildPdfPath } from '../../src/services/compiler.js';
import { DIRECT_MCP_PREVIEW_TOOLS, DIRECT_MCP_V2_TOOLS } from '../../src/lib/toolAllowlist.js';
import { createServer } from '../../src/server.js';
import type { AppContext } from '../../src/context.js';
import { createAgentBackends } from '../../src/ui/agents/registry.js';

const RM_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 } as const;
const IDENTITY = { name: 'Test', email: 'test@example.com' };
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {});
});

async function setup(
  options: { noDefault?: boolean; maxSessions?: number; readOnly?: boolean } = {},
): Promise<{ daemon: RunningDaemon; workspace: string; remotePort: number }> {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'wlm-daemon-remote-it-'));
  cleanups.push(() => rm(workspace, RM_OPTS));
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
    tailscale: {
      address: '127.0.0.1',
      port: 0,
      allowLoopback: true,
      computer: 'Test Mac',
      ...(options.readOnly ? { readOnly: true } : {}),
    },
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
  headers: http.IncomingHttpHeaders;
}

function parseRpcBody(body: string, contentType: string | undefined): Record<string, unknown> {
  if (contentType?.includes('text/event-stream')) {
    const dataLines = body
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    const last = dataLines[dataLines.length - 1];
    if (!last) throw new Error(`Expected SSE JSON-RPC data line, got: ${body}`);
    return JSON.parse(last) as Record<string, unknown>;
  }
  return JSON.parse(body) as Record<string, unknown>;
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
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
            headers: res.headers,
          }),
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

async function connectLocal(
  daemon: RunningDaemon,
  name: string,
  options: { modern?: boolean; connectionId?: string } = {},
): Promise<{
  client: Client;
  transport: StreamableHTTPClientTransport;
}> {
  const transport = new StreamableHTTPClientTransport(new URL(daemon.url), {
    requestInit: {
      headers: {
        authorization: `Bearer ${daemon.token}`,
        ...(options.connectionId ? { [HEADER_CONNECTION]: options.connectionId } : {}),
      },
    },
  });
  const client = new Client(
    { name, version: '0.0.0' },
    options.modern ? { versionNegotiation: { mode: 'auto' } } : undefined,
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

function discoverRequest(id: string): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id,
    method: 'server/discover',
    params: {
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'ios-slice', version: '0.0.0' },
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    },
  };
}

function assertDefaultSnapshot(structuredContent: unknown, project: string): void {
  const defaultAgent = createAgentBackends()[0]!;
  expect(structuredContent).toMatchObject({
    project,
    status: 'off',
    agent: defaultAgent.id,
    mode: 'auto',
  });
  const snap = structuredContent as { model?: unknown; effort?: unknown };
  if (snap.model !== undefined) expect(typeof snap.model).toBe('string');
  if (snap.effort !== undefined) expect(typeof snap.effort).toBe('string');
}

describe('direct daemon MCP over the Tailscale listener', () => {
  it('pairs through loopback control and serves only the read-only preview tools', async () => {
    const { daemon, remotePort, workspace } = await setup({ readOnly: true });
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
    assertDefaultSnapshot(snapshot.structuredContent, 'demo');
    await expectNoUndeclaredKeys(client, 'chat_snapshot', snapshot.structuredContent);

    const unknownProject = await client.callTool({
      name: 'chat_snapshot',
      arguments: { project: 'unknown-project' },
    });
    expect(unknownProject.isError).toBe(true);
    const devChat = await client.callTool({
      name: 'chat_snapshot',
      arguments: { project: '.dev' },
    });
    expect(devChat.isError).toBe(true);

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
    const { client: local } = await connectLocal(daemon, 'local');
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
    assertDefaultSnapshot(explicit.structuredContent, 'demo');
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
    await expect(connectPhone(daemon, phone.token)).rejects.toThrow(
      /503|Direct-MCP session limit reached/,
    );
    expect(daemon.sessionIds()).toEqual([`ios-${phone.id}`]);

    const { client: local } = await connectLocal(daemon, 'local-after-reconnect');
    expect((await local.callTool({ name: 'server_info', arguments: {} })).isError).toBeFalsy();
  });

  it('gives remote phones zero capacity when maxSessions is 1', async () => {
    const { daemon, remotePort } = await setup({ maxSessions: 1 });
    const phone = await pairPhone(daemon, remotePort, 'Blocked phone');
    const discover = await raw(remotePort, {
      method: 'POST',
      token: phone.token,
      headers: {
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'server/discover',
      },
      body: discoverRequest('remote-discover-max-1'),
    });
    expect(discover.status).toBe(503);
    expect(discover.body).toContain('Direct-MCP session limit reached');
    await expect(connectPhone(daemon, phone.token)).rejects.toThrow(
      /503|Direct-MCP session limit reached/,
    );
    expect(daemon.sessionIds()).toEqual([]);

    const { client: local } = await connectLocal(daemon, 'reserved-loopback');
    expect((await local.callTool({ name: 'server_info', arguments: {} })).isError).toBeFalsy();
  });

  it('caps each phone at two sessions while allowing another phone under maxSessions 4', async () => {
    const { daemon, remotePort } = await setup({ maxSessions: 4 });
    const first = await pairPhone(daemon, remotePort, 'First phone');
    const second = await pairPhone(daemon, remotePort, 'Second phone');
    await connectPhone(daemon, first.token);
    await connectPhone(daemon, first.token);
    const thirdProbe = await raw(remotePort, {
      method: 'POST',
      token: first.token,
      headers: {
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'server/discover',
      },
      body: discoverRequest('remote-discover-per-device-cap'),
    });
    expect(thirdProbe.status).toBe(503);
    expect(thirdProbe.body).toContain('Direct-MCP session limit reached');
    await expect(connectPhone(daemon, first.token)).rejects.toThrow(
      /503|Direct-MCP session limit reached/,
    );

    const { client: otherClient } = await connectPhone(daemon, second.token);
    expect(
      (await otherClient.callTool({ name: 'server_info', arguments: {} })).isError,
    ).toBeFalsy();
  });

  it('answers under-quota server/discover without instructions, resources, prompts, tasks, or remoteChat', async () => {
    const { daemon, remotePort } = await setup();
    const phone = await pairPhone(daemon, remotePort, 'Discovery phone');
    const discover = await raw(remotePort, {
      method: 'POST',
      token: phone.token,
      headers: {
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'server/discover',
      },
      body: discoverRequest('remote-discover-under-quota'),
    });
    expect(discover.status).toBe(200);
    const rpc = parseRpcBody(discover.body, discover.headers['content-type']);
    const result = rpc.result as {
      instructions?: unknown;
      capabilities?: {
        tools?: unknown;
        resources?: unknown;
        prompts?: unknown;
        extensions?: Record<string, unknown>;
      };
    };
    expect(result.instructions).toBeUndefined();
    expect(result.capabilities?.tools).toBeDefined();
    expect(result.capabilities?.resources).toBeUndefined();
    expect(result.capabilities?.prompts).toBeUndefined();
    expect(result.capabilities?.extensions?.[TASKS_EXTENSION]).toBeUndefined();
    expect(daemon.sessionIds()).toEqual([]);

    // `server/discover` advertises capabilities rather than a tools array; confirm the exact tool
    // surface of a discovery scope (allowlisted, with `remoteChat` intentionally omitted).
    const discoveryServer = createServer(
      {} as unknown as AppContext,
      'guide',
      'concurrency',
      [],
      false,
      undefined,
      { toolAllowlist: DIRECT_MCP_PREVIEW_TOOLS },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const discoveryClient = new Client({ name: 'discover-shape', version: '0.0.0' });
    await Promise.all([
      discoveryServer.connect(serverTransport),
      discoveryClient.connect(clientTransport),
    ]);
    try {
      const { tools } = await discoveryClient.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual(['list_projects', 'server_info']);
      expect(discoveryClient.getInstructions()).toBeUndefined();
    } finally {
      await discoveryClient.close();
    }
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
      body: discoverRequest('remote-discover-over-quota'),
    });
    expect(discover.status).toBe(503);
    expect(discover.body).toContain('Direct-MCP session limit reached');
    expect(daemon.sessionIds()).toEqual([`ios-${first.id}`]);
  });

  it('closes streams and scopes even when revocation cannot be persisted', async () => {
    const { daemon, remotePort, workspace } = await setup();
    const phone = await pairPhone(daemon, remotePort, 'Disk failure');
    const { transport } = await connectPhone(daemon, phone.token);
    const sessionId = transport.sessionId;
    expect(sessionId).toBeTruthy();

    let markOpen!: () => void;
    const streamOpen = new Promise<void>((resolve) => (markOpen = resolve));
    let markClosed!: () => void;
    const streamClosed = new Promise<void>((resolve) => (markClosed = resolve));
    const sseReq = http.request(
      {
        host: '127.0.0.1',
        port: remotePort,
        method: 'GET',
        path: '/mcp',
        headers: {
          authorization: `Bearer ${phone.token}`,
          accept: 'text/event-stream',
          'mcp-session-id': sessionId!,
        },
      },
      (res) => {
        if (res.statusCode === 200) markOpen();
        res.on('close', () => markClosed());
        res.on('end', () => markClosed());
        res.on('error', () => markClosed());
        res.resume();
      },
    );
    sseReq.on('error', () => markClosed());
    sseReq.end();
    try {
      await streamOpen;
      const remoteDir = path.join(workspace, '.daemon', 'remote');
      await rm(remoteDir, RM_OPTS);
      await writeFile(remoteDir, 'not a directory');

      await expect(daemon.remote!.removeDevice(phone.id)).rejects.toThrow();
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        streamClosed,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('proxied SSE stream stayed open')), 2000);
        }),
      ]).finally(() => clearTimeout(timer));
      expect(daemon.sessionIds()).toEqual([]);
      await expect.poll(() => isScopeOpen(workspace, `ios-${phone.id}`)).toBe(false);
      expect((await raw(remotePort, { token: phone.token })).status).toBe(401);
    } finally {
      sseReq.destroy();
    }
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
      // Best-effort barrier check alongside the post-release drain assertions below.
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
    const linkMatch = /weblatex:\/\/pair\?[^\s]+/.exec(pairing.out);
    expect(linkMatch).not.toBeNull();
    const parsedLink = new URL(linkMatch![0]);
    expect(parsedLink.protocol).toBe('weblatex:');
    expect(parsedLink.host).toBe('pair');
    expect(parsedLink.searchParams.get('v')).toBe('2');
    expect(parsedLink.searchParams.get('url')).toBe(daemon.remote!.status().url);
    expect(parsedLink.searchParams.get('code')).toBeTruthy();
    expect(pairing.out).not.toContain(daemon.token);

    const phone = await pairPhone(daemon, remotePort, 'CLI phone');
    const status = await command(workspace, ['status']);
    expect(status.status).toBe(0);
    expect(status.out).toContain(`direct MCP ${daemon.remote!.status().url}`);
    expect(status.out).toContain('1 paired phone');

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
    expect((await command(workspace, ['pair', 'extra'])).status).toBe(2);
    expect((await command(workspace, ['devices', 'extra'])).status).toBe(2);
    expect((await command(workspace, ['unpair'])).status).toBe(2);
    expect((await command(workspace, ['unpair', 'a', 'b'])).status).toBe(2);
  });

  it('applies the same preview boundary and revocation to a modern protocol session', async () => {
    const { daemon, remotePort, workspace } = await setup({ readOnly: true });
    const phone = await pairPhone(daemon, remotePort, 'Modern phone');
    const { client } = await connectPhone(daemon, phone.token, true);
    expect(client.getProtocolEra()).toBe('modern');
    const { client: localModern } = await connectLocal(daemon, 'local-modern', {
      modern: true,
      connectionId: randomUUID(),
    });
    const localBefore = await localModern.callTool({ name: 'server_info', arguments: {} });
    const localSessionId = (localBefore.structuredContent as { sessionId?: string }).sessionId;
    expect(localSessionId).toBeTruthy();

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
    expect(compile.status).toBe(200);
    const compileRpc = parseRpcBody(compile.body, compile.headers['content-type']);
    const compileResult = compileRpc.result as
      | { resultType?: string; isError?: boolean }
      | undefined;
    expect(compileResult?.resultType).not.toBe('task');
    expect(Boolean(compileRpc.error) || compileResult?.isError === true).toBe(true);
    const info = await client.callTool({ name: 'server_info', arguments: {} });
    expect(info.structuredContent).toMatchObject({ sessionId: `ios-${phone.id}` });
    expect(daemon.sessionIds()).toContain(`ios-${phone.id}`);

    // Passing "local" must not touch local modern connectionSessionIds.
    await expect(daemon.remote!.removeDevice('local')).rejects.toThrow(/no such phone/);
    const localAfter = await localModern.callTool({ name: 'server_info', arguments: {} });
    expect((localAfter.structuredContent as { sessionId?: string }).sessionId).toBe(localSessionId);

    await daemon.remote!.removeDevice(phone.id);
    expect(daemon.sessionIds()).not.toContain(`ios-${phone.id}`);
    await expect.poll(() => isScopeOpen(workspace, `ios-${phone.id}`)).toBe(false);
    expect((await raw(remotePort, { token: phone.token })).status).toBe(401);
    // Exercise the daemon's own device-principal guard directly, bypassing the proxy's 401.
    const directRevoked = await raw(daemon.port, {
      method: 'POST',
      path: '/mcp',
      token: daemon.token,
      headers: {
        accept: 'application/json, text/event-stream',
        [HEADER_DEVICE]: phone.id,
        [HEADER_CONNECTION]: randomUUID(),
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'server/discover',
      },
      body: discoverRequest('direct-after-revoke'),
    });
    expect(directRevoked.status).toBe(401);
  });

  it('serves the full v2 app tools, PDF routes, and chat SSE stream while keeping write/admin tools closed', async () => {
    const { daemon, remotePort, workspace } = await setup();
    const phone = await pairPhone(daemon, remotePort, 'Full v2 phone');
    const { client } = await connectPhone(daemon, phone.token);

    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...DIRECT_MCP_V2_TOOLS].sort());
    expect(tools.some((t) => t.name === 'write_file')).toBe(false);
    expect(tools.some((t) => t.name === 'register_project')).toBe(false);
    expect(tools.some((t) => t.name === 'push')).toBe(false);
    expect(client.getInstructions()).toBeUndefined();

    const state = await client.callTool({ name: 'app_state', arguments: {} });
    expect(state.isError).toBeFalsy();
    const stateJson = state.structuredContent as { papers: Array<{ id: string; path?: string }> };
    expect(stateJson.papers.map((p) => p.id)).toEqual(['demo']);
    expect(stateJson.papers[0]?.path).toBeUndefined();

    const chatRead = await client.callTool({ name: 'chat_read', arguments: { project: 'demo' } });
    expect(chatRead.isError).toBeFalsy();
    expect(chatRead.structuredContent).toMatchObject({ items: [], next: 0, restart: false });

    const devRead = await client.callTool({ name: 'chat_read', arguments: { project: '.dev' } });
    expect(devRead.isError).toBe(true);

    // Comment CRUD on PDF surface.
    const added = await client.callTool({
      name: 'comment_add',
      arguments: { project: 'demo', page: 1, x: 10, y: 20, note: 'Tighten wording', quote: 'foo' },
    });
    expect(added.isError).toBeFalsy();
    const commentId = (added.structuredContent as { id: string }).id;
    expect(commentId).toBeTruthy();
    const listed = await client.callTool({ name: 'comment_list', arguments: { project: 'demo' } });
    expect((listed.structuredContent as { comments: Array<{ id: string }> }).comments).toHaveLength(
      1,
    );
    const updated = await client.callTool({
      name: 'comment_update',
      arguments: { project: 'demo', id: commentId, note: 'Updated note' },
    });
    expect((updated.structuredContent as { note: string }).note).toBe('Updated note');
    const deleted = await client.callTool({
      name: 'comment_delete',
      arguments: { project: 'demo', id: commentId },
    });
    expect((deleted.structuredContent as { deleted: boolean }).deleted).toBe(true);
    const undone = await client.callTool({ name: 'comment_undo', arguments: { project: 'demo' } });
    expect((undone.structuredContent as { restored: { id: string } | null }).restored?.id).toBe(
      commentId,
    );

    // PDF version & traversal checks (uncompiled project returns 404).
    const missingPdf = await raw(remotePort, {
      method: 'GET',
      path: '/pdf/demo/version',
      token: phone.token,
    });
    expect(missingPdf.status).toBe(404);
    const traversal = await raw(remotePort, {
      method: 'GET',
      path: '/pdf/%2e%2e/version',
      token: phone.token,
    });
    expect(traversal.status).toBe(404);
    const devPdf = await raw(remotePort, {
      method: 'GET',
      path: '/pdf/.dev/version',
      token: phone.token,
    });
    expect(devPdf.status).toBe(404);

    // Write a build-dir PDF and verify version, GET, and Range 206.
    const projectDir = path.join(workspace, 'demo');
    await writeFile(
      path.join(projectDir, 'main.tex'),
      '\\documentclass{article}\\begin{document}hi\\end{document}',
    );
    const pdfPath = buildPdfPath(projectDir, 'main.tex');
    await mkdir(path.dirname(pdfPath), { recursive: true });
    await writeFile(pdfPath, '%PDF-1.4\nhello world');
    cleanups.push(() => rm(path.dirname(pdfPath), RM_OPTS));
    const ver = await raw(remotePort, {
      method: 'GET',
      path: '/pdf/demo/version',
      token: phone.token,
    });
    expect(ver.status).toBe(200);
    const fullPdf = await raw(remotePort, {
      method: 'GET',
      path: '/pdf/demo',
      token: phone.token,
    });
    expect(fullPdf.status).toBe(200);
    expect(fullPdf.body).toBe('%PDF-1.4\nhello world');
    const partialPdf = await raw(remotePort, {
      method: 'GET',
      path: '/pdf/demo',
      token: phone.token,
      headers: { range: 'bytes=0-7' },
    });
    expect(partialPdf.status).toBe(206);
    expect(partialPdf.body).toBe('%PDF-1.4');

    // SSE chat stream delivers initial snapshot event.
    const sseFirstChunk = await new Promise<string>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: remotePort,
          method: 'GET',
          path: '/chat/stream?project=demo&offset=0',
          headers: { authorization: `Bearer ${phone.token}`, accept: 'text/event-stream' },
        },
        (res) => {
          expect(res.statusCode).toBe(200);
          res.once('data', (chunk: Buffer) => {
            req.destroy();
            resolve(chunk.toString('utf8'));
          });
          res.once('error', reject);
        },
      );
      req.once('error', reject);
      req.end();
    });
    expect(sseFirstChunk).toContain('event: snapshot');
  });
});
