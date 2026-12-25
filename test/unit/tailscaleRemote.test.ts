import { afterEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import {
  TailscaleRemote,
  isTailscaleIPv4,
  remoteConnectionId,
  tailscalePairingLink,
} from '../../src/daemon/tailscaleRemote.js';
import { daemonRemoteDir } from '../../src/daemon/daemonFiles.js';
import {
  HEADER_APPROVALS,
  HEADER_CLIENT_ENV,
  HEADER_COMPANION_OF,
  HEADER_CONNECTION,
  HEADER_CREDENTIALS,
  HEADER_DEVICE,
  HEADER_NO_OUTPUT_SCHEMA,
  HEADER_REPLACE_WHEN_IDLE,
  HEADER_SESSION,
  HEADER_YIELDS,
} from '../../src/daemon/sessionHeaders.js';

const RM_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 } as const;

const cleanups: Array<() => Promise<unknown> | void> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function workspace(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wlm-tailscale-'));
  cleanups.push(() => rm(dir, RM_OPTS));
  return dir;
}

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  return (server.address() as AddressInfo).port;
}

interface Answer {
  status: number;
  body: string;
  headers: http.IncomingHttpHeaders;
}

function request(
  port: number,
  options: {
    method?: string;
    path?: string;
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<Answer> {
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

async function setup(): Promise<{
  remote: TailscaleRemote;
  port: number;
  targetPort: number;
  workspaceRoot: string;
  seen: Array<{ headers: http.IncomingHttpHeaders; body: string }>;
  token: string;
  deviceId: string;
}> {
  const seen: Array<{ headers: http.IncomingHttpHeaders; body: string }> = [];
  const target = http.createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks).toString('utf8');
      seen.push({ headers: req.headers, body });
      res.writeHead(200, {
        'content-type': 'application/json',
        'mcp-session-id': 'session-1',
        connection: 'x-hop-by-hop',
        'x-hop-by-hop': 'must not reach the phone',
      });
      res.end(JSON.stringify({ ok: true, body }));
    })().catch(() => res.destroy());
  });
  const targetPort = await listen(target);
  const workspaceRoot = await workspace();
  const remote = new TailscaleRemote({
    workspaceRoot,
    target: { port: targetPort, token: 'loopback-secret' },
    address: '127.0.0.1',
    port: 0,
    allowLoopback: true,
    computer: 'Test Mac',
    log: () => {},
  });
  cleanups.push(() => remote.close());
  const status = await remote.start();
  const pairing = remote.pairing();
  const link = new URL(pairing.link);
  const code = link.searchParams.get('code')!;
  const paired = await request(status.port, {
    method: 'POST',
    path: '/pair',
    body: { code, name: 'Test iPhone' },
  });
  expect(paired.status).toBe(200);
  const pairingAnswer = JSON.parse(paired.body) as {
    token: string;
    device: { id: string };
    computer: string;
  };
  expect(pairingAnswer.computer).toBe('Test Mac');
  return {
    remote,
    port: status.port,
    targetPort,
    workspaceRoot,
    seen,
    token: pairingAnswer.token,
    deviceId: pairingAnswer.device.id,
  };
}

describe('Tailscale addresses and pairing links', () => {
  it('accepts only the Tailscale IPv4 range', () => {
    for (const address of ['100.64.0.1', '100.127.255.254']) {
      expect(isTailscaleIPv4(address), address).toBe(true);
    }
    for (const address of [
      '100.63.255.255',
      '100.128.0.0',
      '100.077.0.1',
      '127.0.0.1',
      '192.168.1.20',
      '10.0.0.1',
      '8.8.8.8',
      '100.64.0.999',
      '::1',
    ]) {
      expect(isTailscaleIPv4(address), address).toBe(false);
    }
  });

  it('writes a version-2 link and a stable connection id per device', () => {
    const link = tailscalePairingLink({
      computer: 'My Mac + co',
      url: 'http://100.64.0.1:7798/mcp',
      code: 'c0de',
    });
    const parsed = new URL(link);
    expect(parsed.protocol).toBe('weblatex:');
    expect(parsed.host).toBe('pair');
    expect(parsed.searchParams.get('v')).toBe('2');
    expect(parsed.searchParams.get('name')).toBe('My Mac + co');
    expect(parsed.searchParams.get('url')).toBe('http://100.64.0.1:7798/mcp');
    expect(parsed.searchParams.get('code')).toBe('c0de');
    expect(link).toContain('My%20Mac%20%2B%20co');
    const id = remoteConnectionId('abc123');
    expect(id).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    expect(remoteConnectionId('abc123')).toBe(id);
    expect(remoteConnectionId('def456')).not.toBe(id);
  });

  it('refuses a non-Tailscale bind unless the explicit test seam allows loopback', async () => {
    const remote = new TailscaleRemote({
      workspaceRoot: await workspace(),
      target: { port: 1, token: 'x' },
      address: '192.168.1.20',
      port: 0,
    });
    await expect(remote.start()).rejects.toThrow(/Tailscale-only|not a Tailscale IPv4/);
    await remote.close();

    const leadingZero = new TailscaleRemote({
      workspaceRoot: await workspace(),
      target: { port: 1, token: 'x' },
      address: '127.00.0.1',
      port: 0,
      allowLoopback: true,
    });
    await expect(leadingZero.start()).rejects.toThrow(/Tailscale-only|not a Tailscale IPv4/);
    await leadingZero.close();
  });
});

describe('the Tailscale remote listener', () => {
  it('pairs once, proxies MCP with daemon-owned headers, and keeps administration local', async () => {
    const { remote, port, targetPort, seen, token, deviceId } = await setup();
    expect(seen).toHaveLength(0);

    const answer = await request(port, {
      method: 'POST',
      token,
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      headers: {
        origin: 'http://evil.example',
        [HEADER_SESSION]: 'someone-else',
        [HEADER_CREDENTIALS]: '{"GITHUB_TOKEN":"stolen"}',
        [HEADER_CONNECTION]: '00000000-0000-0000-0000-000000000000',
      },
    });
    // Origin is refused before any proxying, so retry without it to inspect the header boundary.
    expect(answer.status).toBe(403);
    expect(seen).toHaveLength(0);

    const proxied = await request(port, {
      method: 'POST',
      token,
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      headers: {
        [HEADER_SESSION]: 'someone-else',
        [HEADER_CREDENTIALS]: '{"GITHUB_TOKEN":"stolen"}',
        [HEADER_CONNECTION]: '00000000-0000-0000-0000-000000000000',
        [HEADER_DEVICE]: 'aaaaaaaaaaaa',
        [HEADER_NO_OUTPUT_SCHEMA]: '1',
        [HEADER_APPROVALS]: 'auto',
        [HEADER_REPLACE_WHEN_IDLE]: '1',
        [HEADER_CLIENT_ENV]: '{}',
        [HEADER_COMPANION_OF]: 'paper',
        [HEADER_YIELDS]: '1',
        'x-wlm-token': 'stolen',
        cookie: 'session=stolen',
        'x-api-key': 'stolen',
        'x-forwarded-host': 'evil.example',
        Connection: 'X-Remove-Me',
        'X-Remove-Me': 'stolen',
      },
    });
    expect(proxied.status).toBe(200);
    expect(proxied.headers['mcp-session-id']).toBe('session-1');
    expect(proxied.headers['x-hop-by-hop']).toBeUndefined();
    expect(seen).toHaveLength(1);
    const sent = seen[0]!;
    expect(sent.headers.authorization).toBe('Bearer loopback-secret');
    expect(sent.headers.host).toBe(`127.0.0.1:${targetPort}`);
    expect(sent.headers[HEADER_SESSION]).toBe(`ios-${deviceId}`);
    expect(sent.headers[HEADER_CONNECTION]).toBe(remoteConnectionId(deviceId));
    expect(sent.headers[HEADER_DEVICE]).toBe(deviceId);
    expect(sent.headers[HEADER_CREDENTIALS]).toBeUndefined();
    expect(sent.headers[HEADER_NO_OUTPUT_SCHEMA]).toBeUndefined();
    expect(sent.headers[HEADER_APPROVALS]).toBeUndefined();
    expect(sent.headers[HEADER_REPLACE_WHEN_IDLE]).toBeUndefined();
    expect(sent.headers[HEADER_CLIENT_ENV]).toBeUndefined();
    expect(sent.headers[HEADER_COMPANION_OF]).toBeUndefined();
    expect(sent.headers[HEADER_YIELDS]).toBeUndefined();
    expect(sent.headers['x-wlm-token']).toBeUndefined();
    expect(sent.headers.cookie).toBeUndefined();
    expect(sent.headers['x-api-key']).toBeUndefined();
    expect(sent.headers['x-forwarded-host']).toBeUndefined();
    // Node may add its own keep-alive for the new loopback hop; the client's nominated
    // connection header and its named header must not survive.
    const connectionTokens = String(sent.headers.connection ?? '')
      .split(',')
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean);
    expect(connectionTokens).not.toContain('x-remove-me');
    expect(sent.headers['x-remove-me']).toBeUndefined();
    expect(sent.body).toBe(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));

    expect((await request(port, { path: '/remote/status', token })).status).toBe(404);
    expect((await request(port, { method: 'POST', path: '/shutdown', token })).status).toBe(404);
    expect((await request(port, { path: '/mcp' })).status).toBe(401);
    expect((await request(port, { path: '/health' })).status).toBe(401);
    const health = await request(port, { path: '/health', token });
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body)).toMatchObject({ ok: true, device: { id: deviceId } });
    for (const host of ['evil.example', '127.0.0.1', `127.0.0.1:${port + 1}`]) {
      expect((await request(port, { path: '/mcp', token, headers: { host } })).status, host).toBe(
        421,
      );
    }
    for (const badPath of ['//evil.example/mcp', 'http://evil.example/mcp']) {
      expect((await request(port, { path: badPath, token })).status, badPath).toBe(400);
    }

    const pairing = remote.pairing();
    const code = new URL(pairing.link).searchParams.get('code')!;
    const body = { code, name: 'Second phone' };
    expect((await request(port, { method: 'POST', path: '/pair', body })).status).toBe(200);
    expect((await request(port, { method: 'POST', path: '/pair', body })).status).toBe(403);
  });

  it('enforces POST /pair body size, JSON, timeout, and concurrency limits', async () => {
    const { port } = await setup();
    const oversized = await request(port, {
      method: 'POST',
      path: '/pair',
      body: { code: 'x', name: 'a'.repeat(5000) },
    });
    expect(oversized.status).toBe(413);

    const invalidJson = await new Promise<Answer>((resolve, reject) => {
      const payload = '{not json';
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/pair',
          headers: {
            'content-type': 'application/json',
            'content-length': String(Buffer.byteLength(payload)),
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
      req.end(payload);
    });
    expect(invalidJson.status).toBe(400);

    const openRequests: http.ClientRequest[] = [];
    try {
      for (let i = 0; i < 8; i++) {
        const req = http.request({
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/pair',
          headers: { 'content-type': 'application/json', 'content-length': '100' },
        });
        req.on('error', () => {});
        req.write('{');
        openRequests.push(req);
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
      const ninth = await request(port, {
        method: 'POST',
        path: '/pair',
        body: { code: 'x', name: 'Too many' },
      });
      expect(ninth.status).toBe(429);
    } finally {
      for (const req of openRequests) req.destroy();
    }

    const realSetTimeout = globalThis.setTimeout;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const timedOut = new Promise<string>((resolve) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/pair',
        headers: { 'content-type': 'application/json', 'content-length': '100' },
      });
      req.on('error', (err) => resolve(err.message));
      req.on('close', () => resolve('closed'));
      req.write('{');
    });
    // Wait for the loopback request to reach the server and schedule PAIR_BODY_TIMEOUT_MS.
    await new Promise((resolve) => realSetTimeout(resolve, 30));
    await vi.advanceTimersByTimeAsync(10_001);
    expect(await timedOut).toBeTruthy();
  });

  it('caps concurrent proxied requests per device', async () => {
    const holds: Array<() => void> = [];
    const target = http.createServer((req, res) => {
      if (req.url === '/pdf/demo/version') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('123');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      holds.push(() => res.end());
    });
    const targetPort = await listen(target);
    const workspaceRoot = await workspace();
    const remote = new TailscaleRemote({
      workspaceRoot,
      target: { port: targetPort, token: 'loopback-secret' },
      address: '127.0.0.1',
      port: 0,
      allowLoopback: true,
      computer: 'Test Mac',
      log: () => {},
    });
    cleanups.push(() => remote.close());
    const status = await remote.start();
    const code = new URL(remote.pairing().link).searchParams.get('code')!;
    const paired = await request(status.port, {
      method: 'POST',
      path: '/pair',
      body: { code, name: 'Cap phone' },
    });
    const { token } = JSON.parse(paired.body) as { token: string };

    const active: http.ClientRequest[] = [];
    try {
      const opened: Array<Promise<void>> = [];
      for (let i = 0; i < 4; i++) {
        opened.push(
          new Promise<void>((resolve, reject) => {
            const req = http.request(
              {
                host: '127.0.0.1',
                port: status.port,
                method: 'GET',
                path: '/mcp',
                headers: { authorization: `Bearer ${token}` },
              },
              (res) => {
                res.on('error', () => {});
                if (res.statusCode === 200) resolve();
                else reject(new Error(`unexpected status ${res.statusCode}`));
              },
            );
            req.on('error', () => {});
            req.end();
            active.push(req);
          }),
        );
      }
      await Promise.all(opened);
      const fifthStream = await request(status.port, { token });
      expect(fifthStream.status).toBe(429);
      // Regular RPC / PDF requests have their own cap and are not starved by open streams.
      const pdfCheck = await request(status.port, {
        method: 'GET',
        path: '/pdf/demo/version',
        token,
      });
      expect(pdfCheck.status).toBe(200);
    } finally {
      for (const release of holds) release();
      for (const req of active) req.destroy();
    }
  });

  it('revokes the token without storing it on disk', async () => {
    const { remote, port, workspaceRoot, token, deviceId } = await setup();
    const file = path.join(daemonRemoteDir(workspaceRoot), 'devices.json');
    expect(await readFile(file, 'utf8')).not.toContain(token);
    expect(remote.status().devices.map((device) => device.id)).toEqual([deviceId]);

    await remote.removeDevice(deviceId);
    expect(remote.status().devices).toEqual([]);
    expect((await request(port, { token })).status).toBe(401);
    await expect(remote.removeDevice(deviceId)).rejects.toThrow(/no such phone/);
  });
});
