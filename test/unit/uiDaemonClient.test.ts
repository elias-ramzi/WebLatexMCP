import { describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { DaemonClient } from '../../src/ui/daemonClient.js';
import type { FoundDaemon } from '../../src/proxy/discovery.js';

/** A shared server as the client sees it: MCP over HTTP, counting the sessions it holds. */
async function fakeDaemon(nonce: string): Promise<{
  found: FoundDaemon;
  opened: string[];
  open: Set<string>;
  stop: () => Promise<void>;
}> {
  const opened: string[] = [];
  const open = new Set<string>();
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.method === 'DELETE') {
        open.delete(String(req.headers['mcp-session-id']));
        res.writeHead(200).end();
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405).end();
        return;
      }
      const m = JSON.parse(body) as {
        id?: number;
        method: string;
        params?: { protocolVersion?: string };
      };
      if (m.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      let result: unknown = { content: [{ type: 'text', text: nonce }] };
      if (m.method === 'initialize') {
        const id = `${nonce}-${opened.length}`;
        opened.push(id);
        open.add(id);
        headers['mcp-session-id'] = id;
        result = {
          protocolVersion: m.params?.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'fake', version: '1' },
        };
      }
      res.writeHead(200, headers).end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const port = (server.address() as AddressInfo).port;
  return {
    found: { info: { port, token: 't', processNonce: nonce } } as unknown as FoundDaemon,
    opened,
    open,
    stop: () =>
      new Promise<void>((ok) => {
        server.closeAllConnections();
        server.close(() => ok());
      }),
  };
}

describe('DaemonClient', () => {
  it('makes one new session when several calls find the shared server replaced, and ends it', async () => {
    const a = await fakeDaemon('a');
    const b = await fakeDaemon('b');
    let now = a.found;
    const client = new DaemonClient({
      workspaceRoot: '/ws',
      env: {},
      cwd: '/',
      find: async () => now,
    });
    try {
      expect((await client.call('list_projects')).text).toBe('a');
      await a.stop();
      now = b.found;
      const answers = await Promise.all(
        ['list_projects', 'viewer', 'viewer', 'list_projects'].map((t) => client.call(t)),
      );
      expect(answers.map((r) => r.text)).toEqual(['b', 'b', 'b', 'b']);
      // A second one would stay open with nothing to close it, and keep the UI from exiting.
      expect(b.opened).toHaveLength(1);
      await client.close();
      expect(b.open.size).toBe(0);
    } finally {
      await client.close();
      await b.stop();
    }
  });
});
