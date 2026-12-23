import { afterEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { X509Certificate } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { TLSSocket } from 'node:tls';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import {
  createRemoteIdentity,
  fingerprintOf,
  loadRemoteIdentity,
  parseIdentity,
} from '../../src/ui/remoteIdentity.js';
import { CODE_TTL_MS, DeviceStore, MAX_DEVICES } from '../../src/ui/remoteDevices.js';
import {
  RemoteAccess,
  isPrivateAddress,
  pairingLink,
  qrModules,
  qrSvg,
  qrTerminal,
  remoteAddresses,
} from '../../src/ui/remoteAccess.js';
import { ChatManager } from '../../src/ui/chatEngine.js';
import { ChatStore } from '../../src/ui/chatStore.js';
import { DEV_CHAT } from '../../src/ui/devMode.js';
import { PaperMetaStore } from '../../src/ui/paperMeta.js';
import { UiServer } from '../../src/ui/uiServer.js';
import { parseUiArgs } from '../../src/ui/uiCommand.js';

const uiDirInRepo = fileURLToPath(new URL('../../ui', import.meta.url));
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
async function tmp(): Promise<string> {
  const d = await mkdtemp(path.join(os.tmpdir(), 'wlm-remote-'));
  cleanups.push(() => rm(d, { recursive: true, force: true }));
  return d;
}

describe('the remote listener’s identity', () => {
  it('makes a certificate Node reads, signed by its own key', () => {
    const id = createRemoteIdentity(new Date('2026-12-10T10:00:00Z'));
    const cert = new X509Certificate(id.cert);
    expect(cert.verify(cert.publicKey)).toBe(true);
    expect(cert.subject).toBe('CN=WebLatexMCP');
    expect(cert.issuer).toBe(cert.subject);
    expect(cert.subjectAltName).toBe('DNS:web-latex-mcp.local');
    expect(new Date(cert.validFrom).toISOString()).toBe('2026-12-10T09:00:00.000Z');
    expect(new Date(cert.validTo).toISOString()).toBe('2046-12-10T10:00:00.000Z');
    expect(cert.publicKey.asymmetricKeyDetails?.namedCurve).toBe('prime256v1');
    expect(fingerprintOf(cert.raw)).toBe(id.fingerprint);
    expect(createRemoteIdentity().fingerprint).not.toBe(id.fingerprint);
  });

  it('writes a date past 2049 in the long form', () => {
    const id = createRemoteIdentity(new Date('2031-01-01T00:00:00Z'));
    expect(new Date(new X509Certificate(id.cert).validTo).getUTCFullYear()).toBe(2051);
  });

  it('keeps the same one across restarts, 0600, and refuses a damaged file', async () => {
    const ws = await tmp();
    const first = await loadRemoteIdentity(ws);
    expect((await loadRemoteIdentity(ws)).fingerprint).toBe(first.fingerprint);
    const file = path.join(ws, '.ui', 'remote', 'identity.pem');
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
    // Half of it replaced: a key and a certificate that are not a pair.
    await writeFile(file, createRemoteIdentity().key + first.cert);
    await expect(loadRemoteIdentity(ws)).rejects.toThrow(/cannot be used.*pair each phone again/s);
    await writeFile(file, 'nothing');
    await expect(loadRemoteIdentity(ws)).rejects.toThrow(/cannot be used/);
    expect(await readFile(file, 'utf8')).toBe('nothing');
    expect(() => parseIdentity(first.cert)).toThrow(/no private key/);
  });
});

describe('DeviceStore', () => {
  it('trades a code for a token once, and keeps only the token’s hash', async () => {
    const ws = await tmp();
    const store = new DeviceStore(ws);
    await store.load();
    const { code } = store.openCode();
    const { device, token } = await store.pair(code, ' Elias’s iPhone ');
    expect(device.name).toBe('Elias’s iPhone');
    await expect(store.pair(code, 'another')).rejects.toThrow(/no longer works/);
    expect(store.authenticate(token)?.id).toBe(device.id);
    expect(store.authenticate(`${token}x`)).toBeUndefined();
    expect(store.authenticate(undefined)).toBeUndefined();
    await store.settled();
    const text = await readFile(path.join(ws, '.ui', 'remote', 'devices.json'), 'utf8');
    expect(text).not.toContain(token);
    expect(text).not.toContain(code);
    expect(JSON.stringify(store.list())).not.toContain('hash');
    const again = new DeviceStore(ws);
    await again.load();
    expect(again.authenticate(token)?.id).toBe(device.id);
    await again.remove(device.id);
    expect(again.authenticate(token)).toBeUndefined();
    await expect(again.remove(device.id)).rejects.toThrow(/no such phone/);
    await again.settled();
  });

  it('lets a code expire, and closes it when another is asked for', async () => {
    let now = 1_000_000;
    const store = new DeviceStore(await tmp(), () => now);
    await expect(store.pair('', 'x')).rejects.toThrow(/no longer works/);
    const first = store.openCode();
    const second = store.openCode();
    await expect(store.pair(first.code, 'x')).rejects.toThrow(/no longer works/);
    await expect(store.pair(second.code, 'a\nb')).rejects.toThrow(/control character/);
    now += CODE_TTL_MS;
    await expect(store.pair(second.code, 'x')).rejects.toThrow(/no longer works/);
  });

  it('gives one token for a code sent twice at once, and stops at its limit', async () => {
    const store = new DeviceStore(await tmp());
    const { code } = store.openCode();
    const both = await Promise.allSettled([store.pair(code, 'a'), store.pair(code, 'b')]);
    expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    for (let i = 1; i < MAX_DEVICES; i++) await store.pair(store.openCode().code, `p${i}`);
    await expect(store.pair(store.openCode().code, 'one more')).rejects.toThrow(/remove one/);
  });

  it('pairs nobody from a damaged file', async () => {
    const ws = await tmp();
    const store = new DeviceStore(ws);
    await store.pair(store.openCode().code, 'a');
    const file = path.join(ws, '.ui', 'remote', 'devices.json');
    for (const text of ['{', '{"devices":[{"id":"x","name":"y","hash":"short"},null]}', 'null']) {
      await writeFile(file, text);
      const s = new DeviceStore(ws);
      await s.load();
      expect(s.list()).toEqual([]);
    }
  });

  it('revokes all paired devices and persists the empty list', async () => {
    const ws = await tmp();
    const store = new DeviceStore(ws);
    expect(await store.revokeAll()).toBe(0);
    const a = await store.pair(store.openCode().code, 'Phone A');
    const b = await store.pair(store.openCode().code, 'Phone B');
    expect(await store.revokeAll()).toBe(2);
    expect(store.list()).toEqual([]);
    expect(store.authenticate(a.token)).toBeUndefined();
    expect(store.authenticate(b.token)).toBeUndefined();
    const reloaded = new DeviceStore(ws);
    await reloaded.load();
    expect(reloaded.list()).toEqual([]);
  });
});

describe('where it listens', () => {
  it('takes private addresses only, the local network before Tailscale', () => {
    const v4 = (address: string, internal = false): os.NetworkInterfaceInfo => ({
      address,
      netmask: '255.255.255.0',
      family: 'IPv4',
      mac: '00:00:00:00:00:00',
      internal,
      cidr: `${address}/24`,
    });
    expect(
      remoteAddresses({
        lo0: [v4('127.0.0.1', true)],
        utun4: [v4('100.101.102.103')],
        en0: [v4('192.168.1.20')],
        en5: [v4('81.2.3.4'), v4('169.254.3.4')],
        bridge100: [v4('192.168.64.1')],
        docker0: [v4('172.17.0.1')],
        empty: undefined,
      }),
    ).toEqual(['192.168.1.20', '100.101.102.103']);
    const judged = Object.fromEntries(
      ['10.0.0.1', '172.31.0.1', '172.32.0.1', '100.63.0.1', '100.128.0.1', '0.0.0.0', '10.0.0.999']
        .concat('localhost', '::1', '8.8.8.8')
        .map((a) => [a, isPrivateAddress(a)]),
    );
    expect(Object.keys(judged).filter((a) => judged[a])).toEqual(['10.0.0.1', '172.31.0.1']);
  });

  it('refuses a public address, and says when there is no private one', async () => {
    const workspaceRoot = await tmp();
    const start = (o: object): Promise<unknown> =>
      new RemoteAccess({ workspaceRoot, ...o }).start(async () => undefined);
    await expect(start({ address: '0.0.0.0' })).rejects.toThrow(/not a private IPv4/);
    await expect(start({ address: '8.8.8.8' })).rejects.toThrow(/not a private IPv4/);
    await expect(start({ interfaces: () => ({}) })).rejects.toThrow(/no private network/);
  });

  it('writes the pairing link and its QR code', () => {
    const link = pairingLink({
      computer: 'My Mac + co',
      hosts: ['192.168.1.20', 'my-mac.local'],
      port: 7797,
      fingerprint: 'abc-_',
      code: 'c0de',
    });
    expect(link).toBe(
      'weblatex://pair?v=1&name=My%20Mac%20%2B%20co&port=7797&host=192.168.1.20&host=my-mac.local&key=abc-_&code=c0de',
    );
    const rows = qrModules(link);
    expect(rows.every((r) => r.length === rows.length)).toBe(true);
    // the quiet zone, then the finder pattern's corner
    expect(rows.slice(0, 4).flat().some(Boolean)).toBe(false);
    expect(rows[4]?.slice(4, 12)).toEqual([true, true, true, true, true, true, true, false]);
    expect(qrSvg(link)).toMatch(/^<svg .*<path d="M4 4h1v1h-1z/);
    expect(qrTerminal(link).split('\n').length).toBe(Math.ceil((rows.length - 4) / 2) + 1);
  });

  it('parses its arguments', () => {
    expect(parseUiArgs(['--remote'])).toMatchObject({ remote: '' });
    expect(parseUiArgs(['--remote', '--no-open'])).toMatchObject({ remote: '', open: false });
    expect(parseUiArgs(['--remote', '10.0.0.2', '--remote-port', '8000'])).toMatchObject({
      remote: '10.0.0.2',
      remotePort: 8000,
    });
    expect(parseUiArgs([])).not.toHaveProperty('remote');
    expect(parseUiArgs(['--remote-port', '8000'])).toMatch(/goes with --remote/);
    expect(parseUiArgs(['--remote', '--remote-port', '0'])).toMatch(/--remote-port "0" is not/);
  });
});

describe('a phone’s requests', () => {
  interface Answer {
    status: number;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- JSON of any shape
    body: any;
    fingerprint: string;
  }

  async function setup(): Promise<{
    remote: RemoteAccess;
    srv: UiServer;
    req: (
      path: string,
      o?: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> },
    ) => Promise<Answer>;
    viewed: Array<{ method?: string; url?: string; headers: http.IncomingHttpHeaders }>;
    sent: string[];
    calls: string[];
  }> {
    const ws = await tmp();
    const viewed: Array<{ method?: string; url?: string; headers: http.IncomingHttpHeaders }> = [];
    const viewer = http.createServer((q, s) => {
      viewed.push({ method: q.method, url: q.url, headers: q.headers });
      if (q.url === '/p/p/comments') {
        s.writeHead(200, { 'content-type': 'application/json' });
        s.end(JSON.stringify([{ id: 'c1', number: 1, file: 'main.tex', line: 4, note: 'Why?' }]));
      } else s.end('%PDF');
    });
    await new Promise<void>((r) => viewer.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise((r) => viewer.close(r)));
    const viewerPort = (viewer.address() as AddressInfo).port;

    const sent: string[] = [];
    const calls: string[] = [];
    const chats = new ChatManager({
      workspaceRoot: ws,
      store: new ChatStore(ws),
      endpoint: async () => ({ url: 'u', token: 't' }),
      backends: [
        {
          id: 'claude',
          label: 'Claude',
          models: [],
          unavailable: async () => 'no sdk here',
          start: () => Promise.reject(new Error('no sdk here')),
        },
      ],
      log: () => undefined,
      dev: { repo: ws, prompt: 'p' },
    });
    chats.send = async (_paper, text) => void sent.push(text);
    const remote = new RemoteAccess({
      workspaceRoot: ws,
      address: '127.0.0.1',
      port: 0,
      computer: 'desk',
    });
    const srv = new UiServer({
      token: 'tok',
      staticDir: uiDirInRepo,
      workspaceRoot: ws,
      papers: new PaperMetaStore(ws),
      chats,
      remote,
      dev: { repo: ws, pending: () => false },
      backend: {
        async call(name) {
          calls.push(name);
          if (name === 'list_projects') {
            return {
              structured: { projects: [{ project: 'p', path: ws, mode: 'local', cloned: true }] },
              text: '',
              isError: false,
            };
          }
          return {
            structured: { url: `http://127.0.0.1:${viewerPort}/p/p`, action: 'up-to-date' },
            text: '',
            isError: false,
          };
        },
      },
    });
    await remote.start((q, s) => srv.handleRemote(q, s));
    cleanups.push(() => remote.close());
    const { port } = remote.status();
    const req: Awaited<ReturnType<typeof setup>>['req'] = (p, o = {}) =>
      new Promise((resolve, reject) => {
        let fingerprint = '';
        const r = https.request(
          {
            host: '127.0.0.1',
            port,
            path: p,
            method: o.method ?? (o.body === undefined ? 'GET' : 'POST'),
            rejectUnauthorized: false, // the app judges the fingerprint, as these tests do
            agent: false,
            headers: {
              ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
              ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}),
              ...o.headers,
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => {
              const text = Buffer.concat(chunks).toString('utf8');
              let body: unknown = text;
              try {
                body = JSON.parse(text);
              } catch {
                // the PDF
              }
              resolve({ status: res.statusCode ?? 0, body, fingerprint });
            });
          },
        );
        r.on('socket', (s) =>
          s.on('secureConnect', () => {
            fingerprint = fingerprintOf((s as TLSSocket).getPeerCertificate().raw);
          }),
        );
        r.on('error', reject);
        r.end(o.body === undefined ? undefined : JSON.stringify(o.body));
      });
    return { remote, srv, req, viewed, sent, calls };
  }

  const codeOf = (remote: RemoteAccess): URL => new URL(remote.pairing().link);

  it('pairs over the certificate the link names, then answers that phone alone', async () => {
    const { remote, req } = await setup();
    const link = codeOf(remote);
    const body = { code: link.searchParams.get('code'), name: 'Phone' };
    expect((await req('/api/state')).status).toBe(401);
    expect((await req('/pair', { body: { ...body, code: 'nope' } })).status).toBe(403);
    expect((await req('/pair', { body: { x: 'a'.repeat(5000) } })).status).toBe(413);
    const paired = await req('/pair', { body });
    expect(paired.status).toBe(200);
    expect(paired.fingerprint).toBe(link.searchParams.get('key'));
    expect(paired.body).toMatchObject({ computer: 'desk', device: { name: 'Phone' } });
    expect((await req('/pair', { body })).status).toBe(403);
    const token: string = paired.body.token;
    const state = await req('/api/state', { token });
    expect(state.status).toBe(200);
    expect(state.body.papers).toMatchObject([{ id: 'p' }]);
    // no path of this computer beyond the papers' own, nothing of dev mode
    expect(Object.keys(state.body).sort()).toEqual([
      'agents',
      'computer',
      'groups',
      'papers',
      'sdk',
      'version',
    ]);
    // the phone's older field: the default agent's state under its old name
    expect(state.body.sdk).toEqual({ ok: false, error: 'no sdk here' });
    expect(state.body.agents).toMatchObject({ claude: { ok: false, error: 'no sdk here' } });
    const browser = { origin: 'https://127.0.0.1' };
    expect((await req('/api/state', { token, headers: browser })).status).toBe(403);
    expect((await req('/pair', { body, headers: browser })).status).toBe(403);
    await remote.devices.remove(paired.body.device.id);
    expect((await req('/api/state', { token })).status).toBe(401);
  });

  it('answers the app’s calls and no other', async () => {
    const { remote, req } = await setup();
    const { token } = await remote.devices.pair(remote.devices.openCode().code, 'Phone');
    expect((await req('/api/chat?paper=p', { token })).body).toMatchObject({ status: 'off' });
    expect((await req('/api/sync', { token, body: { paper: 'p' } })).body).toMatchObject({
      action: 'up-to-date',
    });
    const refused: Array<[string, unknown?]> = [
      ['/'],
      ['/static/js/app.js'],
      ['/api/remote'],
      ['/api/rev'],
      ['/p/p'],
      ['/p/p/doc?path=x.md'],
      ['/pdfjs/build/pdf.mjs'],
      ['/p/p/synctex/edit?page=1&x=1&y=1'],
      ['/api/files?paper=p'],
      ['/api/file?paper=p&path=main.tex'],
      ['/api/file', { paper: 'p', path: 'main.tex', text: 'x' }],
      ['/api/compile', { paper: 'p' }],
      ['/api/remote', { op: 'pair' }],
      ['/api/register', { path: '/etc' }],
      ['/api/unregister', { paper: 'p' }],
      ['/api/papers', { op: 'group-add', name: 'x' }],
      [`/api/chat?paper=${DEV_CHAT}`],
      ['/api/chat', { paper: DEV_CHAT, text: 'hello' }],
    ];
    for (const [p, body] of refused) {
      expect((await req(p, { token, body })).status, p).toBe(404);
    }
    const text = await req('/api/chat', {
      token,
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
    });
    expect(text.status).toBe(415);
  });

  it('passes the PDF and its comments through, under the viewer’s own name and without the token', async () => {
    const { remote, req, viewed, sent } = await setup();
    const { token } = await remote.devices.pair(remote.devices.openCode().code, 'Phone');
    expect((await req('/p/p/pdf', { token })).body).toBe('%PDF');
    expect((await req('/p/p/comments', { token, body: { page: 1 } })).status).toBe(200);
    expect((await req('/p/p/comments/c1/delete', { token, body: {} })).status).toBe(200);
    expect((await req('/p/p/pdf')).status).toBe(401);
    expect(viewed.map((v) => `${v.method} ${v.url}`)).toEqual([
      'GET /p/p/pdf',
      'POST /p/p/comments',
      'POST /p/p/comments/c1/delete',
    ]);
    for (const v of viewed) {
      expect(v.headers.host).toMatch(/^127\.0\.0\.1:\d+$/);
      expect(v.headers.authorization).toBeUndefined();
    }
    const ok = await req('/api/comments/send', { token, body: { paper: 'p', ids: ['c1'] } });
    expect(ok.body).toEqual({ ok: true, ids: ['c1'] });
    expect(sent).toEqual([
      'Address my comment on the PDF:\n\n#1 main.tex:4\nWhy?\n\nThen compile with resolveComments ["c1"].',
    ]);
    const gone = await req('/api/comments/send', { token, body: { paper: 'p', ids: ['c9'] } });
    expect(gone.status).toBe(400);
    expect(sent.length).toBe(1);
  });

  it('is paired and unpaired from the page, with the page’s token only', async () => {
    const { remote, srv } = await setup();
    const port = await srv.start(0);
    cleanups.push(() => srv.close());
    const call = async (
      body?: unknown,
    ): Promise<{ status: number; body: Record<string, unknown> }> => {
      const r = await fetch(`http://127.0.0.1:${port}/api/remote`, {
        method: body ? 'POST' : 'GET',
        headers: { 'x-wlm-token': 'tok', 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: r.status, body: (await r.json()) as Record<string, unknown> };
    };
    expect((await call()).body).toMatchObject({
      on: true,
      hosts: ['127.0.0.1'],
      hostDetails: [{ address: '127.0.0.1', kind: 'lan' }],
      devices: [],
      problems: [],
    });
    const made = await call({ op: 'pair' });
    const code = new URL(made.body.link as string).searchParams.get('code');
    const { device } = await remote.devices.pair(code, 'Phone');
    expect((await call()).body.devices).toMatchObject([{ name: 'Phone' }]);
    expect((await call({ op: 'remove', id: device.id })).status).toBe(200);
    expect((await call({ op: 'remove', id: device.id })).status).toBe(400);
    expect((await call({ op: 'other' })).status).toBe(400);
    expect((await fetch(`http://127.0.0.1:${port}/api/remote`)).status).toBe(401);
  });

  it('reports startup problems and classifies hostDetails in status()', async () => {
    const ws = await tmp();
    const v4 = (address: string): os.NetworkInterfaceInfo => ({
      address,
      netmask: '255.255.255.0',
      family: 'IPv4',
      mac: '00:00:00:00:00:00',
      internal: false,
      cidr: `${address}/24`,
    });
    const remote = new RemoteAccess({
      workspaceRoot: ws,
      port: 0,
      interfaces: () => ({
        en0: [v4('127.0.0.1')],
        en1: [v4('10.255.255.254')],
      }),
      localName: async () => 'desk.local',
      computer: 'desk',
    });
    const { problems } = await remote.start(async () => undefined);
    cleanups.push(() => remote.close());
    const status = remote.status();
    expect(status.problems).toEqual(problems);
    expect(status.problems).not.toBe(problems);
    expect(status.problems.length).toBeGreaterThanOrEqual(1);
    expect(status.hosts).toContain('127.0.0.1');
    expect(status.hostDetails).toContainEqual({ address: '127.0.0.1', kind: 'lan' });
  });
});
