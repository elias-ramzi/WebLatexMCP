import http from 'node:http';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { isIPv4, type AddressInfo } from 'node:net';
import { execCapture } from '../lib/exec.js';
import { qrSvg } from '../lib/qr.js';
import { RemoteDeviceStore, type Device } from '../lib/remoteDevices.js';
import { UiInputError } from '../lib/inputName.js';
import { ensureDaemonRemoteDir } from './daemonFiles.js';
import {
  HEADER_APPROVALS,
  HEADER_CLIENT_ENV,
  HEADER_COMPANION_OF,
  HEADER_CONNECTION,
  HEADER_CREDENTIALS,
  HEADER_DEFAULT_PROJECT,
  HEADER_DEVICE,
  HEADER_NO_OUTPUT_SCHEMA,
  HEADER_REPLACE_WHEN_IDLE,
  HEADER_SESSION,
  HEADER_YIELDS,
} from './sessionHeaders.js';

/**
 * Opt-in direct MCP access over Tailscale's encrypted WireGuard transport.
 *
 * This listener intentionally uses plain HTTP only on a Tailscale IPv4 address: WireGuard
 * supplies encryption, and a stable Tailscale address avoids the self-signed-certificate pinning
 * that the public Swift MCP transport cannot currently accept. It must never be port-forwarded or
 * bound to a LAN/public interface. The loopback daemon remains the only holder of its bearer
 * token; this listener authenticates a separate device token and proxies only `/mcp` plus, unless
 * `readOnly` is set, the authenticated PDF and chat-stream routes.
 */

export const TAILSCALE_REMOTE_PORT = 7798;

export interface TailscaleRemoteOptions {
  workspaceRoot: string;
  /** The loopback daemon this listener proxies to. */
  target: { port: number; token: string };
  /** Absent: ask the local `tailscale` CLI for this machine's Tailscale IPv4. */
  address?: string;
  /** Absent: 7798. Zero is a test seam for an ephemeral port. */
  port?: number;
  computer?: string;
  /** Restrict the listener to the read-only preview (`/mcp` allowlist only). Defaults to `false`. */
  readOnly?: boolean;
  /** Test seams. `allowLoopback` is never set by the CLI. */
  detect?: () => Promise<string>;
  allowLoopback?: boolean;
  now?: () => number;
  log?: (line: string) => void;
}

export interface TailscaleRemoteStatus {
  address: string;
  port: number;
  url: string;
  readOnly?: boolean;
  devices: Device[];
}

export interface TailscalePairing {
  link: string;
  svg: string;
  expiresAt: number;
}

/** A dotted IPv4 address in Tailscale's 100.64.0.0/10 range (RFC 6598). */
export function isTailscaleIPv4(address: string): boolean {
  if (!isIPv4(address)) return false;
  const [a, b] = address.split('.').map(Number) as [number, number, number, number];
  return a === 100 && b >= 64 && b < 128;
}

function isLoopbackIPv4(address: string): boolean {
  return isIPv4(address) && address.startsWith('127.');
}

/** This machine's first Tailscale IPv4, as reported by the local Tailscale CLI. */
export async function detectTailscaleIPv4(): Promise<string> {
  let result: Awaited<ReturnType<typeof execCapture>>;
  try {
    result = await execCapture('tailscale', ['status', '--json'], { timeoutMs: 10_000 });
  } catch (err) {
    const isEnoent = (err as NodeJS.ErrnoException).code === 'ENOENT';
    const message = isEnoent
      ? "The `tailscale` CLI was not found on PATH; pass `--tailscale <ip>` with this computer's 100.64.0.0/10 address instead."
      : `Tailscale could not be queried: ${(err as Error).message}`;
    throw new Error(message, { cause: err });
  }
  if (result.code !== 0) {
    throw new Error(
      `Tailscale could not be queried: ${result.stderr.trim() || `exit status ${result.code}`}`,
    );
  }
  try {
    const status = JSON.parse(result.stdout) as {
      Self?: { TailscaleIPs?: unknown };
    };
    const addresses = Array.isArray(status.Self?.TailscaleIPs) ? status.Self.TailscaleIPs : [];
    const address = addresses.find(
      (value): value is string => typeof value === 'string' && isTailscaleIPv4(value),
    );
    if (address) return address;
  } catch {
    // The refusal below names the useful remedy without echoing arbitrary CLI output.
  }
  throw new Error('Tailscale reports no usable 100.64.0.0/10 IPv4 address for this computer.');
}

/** A version-2 pairing link: `weblatex://pair?v=2&name=…&url=…&code=…`. */
export function tailscalePairingLink(p: { computer: string; url: string; code: string }): string {
  const query = new URLSearchParams({ v: '2', name: p.computer, url: p.url, code: p.code });
  return `weblatex://pair?${query.toString().replaceAll('+', '%20')}`;
}

/** A stable protocol-2026 connection id for one paired device, without storing another secret. */
export function remoteConnectionId(deviceId: string): string {
  const bytes = createHash('sha256').update(`web-latex-mcp-ios:${deviceId}`, 'utf8').digest();
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const STRIPPED_REQUEST_HEADERS = new Set([
  // Credentials and browser/forwarding context never cross the listener boundary.
  'authorization',
  'cookie',
  'cookie2',
  'host',
  'origin',
  'referer',
  'proxy-authorization',
  'x-api-key',
  'x-wlm-token',
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-port',
  'x-forwarded-proto',
  'x-real-ip',
  'via',
  // Hop-by-hop headers describe this hop, not the loopback hop. Connection-nominated headers
  // are removed dynamically below as well.
  'connection',
  'expect',
  'keep-alive',
  'max-forwards',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  // All daemon/session authority is assigned by the listener, never accepted from the phone.
  HEADER_SESSION,
  HEADER_COMPANION_OF,
  HEADER_CONNECTION,
  HEADER_DEVICE,
  HEADER_CREDENTIALS,
  HEADER_DEFAULT_PROJECT,
  HEADER_CLIENT_ENV,
  HEADER_NO_OUTPUT_SCHEMA,
  HEADER_REPLACE_WHEN_IDLE,
  HEADER_APPROVALS,
  HEADER_YIELDS,
]);

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/** Header names named by a Connection header, which are hop-by-hop too (RFC 9110 §7.6.1). */
function connectionHeaders(value: string | string[] | undefined): Set<string> {
  const values = Array.isArray(value) ? value : [value ?? ''];
  return new Set(
    values
      .flatMap((line) => line.split(','))
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean),
  );
}

/** Decode one URL path segment, refusing malformed percent-encoding and traversal characters. */
function safeDecodeSegment(raw: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (!decoded || decoded === '.' || decoded === '..') return null;
  if (decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0')) return null;
  return decoded;
}

/** Match `/pdf/<project>` or `/pdf/<project>/version` with one safely decoded path segment. */
export function matchRemotePdfRoute(
  pathname: string,
): { project: string; kind: 'pdf' | 'version' } | null {
  const version = /^\/pdf\/([^/]+)\/version$/.exec(pathname);
  if (version?.[1]) {
    const project = safeDecodeSegment(version[1]);
    return project ? { project, kind: 'version' } : null;
  }
  const pdf = /^\/pdf\/([^/]+)$/.exec(pathname);
  if (pdf?.[1]) {
    const project = safeDecodeSegment(pdf[1]);
    return project ? { project, kind: 'pdf' } : null;
  }
  return null;
}

const MAX_CONCURRENT_PAIRINGS = 8;
const PAIR_BODY_TIMEOUT_MS = 10_000;
const MAX_ACTIVE_PROXY_PER_DEVICE = 8;
const MAX_ACTIVE_STREAMS_PER_DEVICE = 4;

interface ActiveProxy {
  upstream: http.ClientRequest;
  res: http.ServerResponse;
  stream: boolean;
}

export class TailscaleRemote {
  readonly devices: RemoteDeviceStore;
  private readonly computer: string;
  private readonly log: (line: string) => void;
  private readonly agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
  private readonly active = new Map<string, Set<ActiveProxy>>();
  private activePairings = 0;
  private server: http.Server | undefined;
  private address = '';
  private port = 0;
  private url = '';

  constructor(private readonly opts: TailscaleRemoteOptions) {
    this.computer = opts.computer ?? (os.hostname().replace(/\..*$/, '') || 'This computer');
    this.log = opts.log ?? ((line) => console.error(`[web-latex-mcp] tailscale: ${line}`));
    this.devices = new RemoteDeviceStore({
      directory: () => ensureDaemonRemoteDir(opts.workspaceRoot),
      ...(opts.now ? { now: opts.now } : {}),
      log: (line) => this.log(line),
      strict: true,
    });
  }

  async start(): Promise<TailscaleRemoteStatus> {
    if (this.server) throw new Error('The Tailscale listener is already running.');
    const address = this.opts.address ?? (await (this.opts.detect ?? detectTailscaleIPv4)());
    if (
      !isTailscaleIPv4(address) &&
      !(this.opts.allowLoopback === true && isLoopbackIPv4(address))
    ) {
      throw new Error(
        `${JSON.stringify(address)} is not a Tailscale IPv4 address (100.64.0.0/10). ` +
          'Direct daemon access is Tailscale-only in this version; do not use a LAN or public address.',
      );
    }
    await this.devices.load();
    const server = http.createServer({ maxHeaderSize: 16 * 1024 }, (req, res) => {
      void this.admit(req, res).catch((err: unknown) => {
        this.log(`request failed: ${(err as Error).stack ?? String(err)}`);
        if (!res.headersSent) sendJson(res, 500, { error: 'Internal error' });
        else res.destroy();
      });
    });
    server.maxConnections = 64;
    server.requestTimeout = 0; // compiles and agent turns may take minutes
    server.headersTimeout = 15_000;
    server.keepAliveTimeout = 5_000;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.opts.port ?? TAILSCALE_REMOTE_PORT, address, () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.server = server;
    this.address = address;
    this.port = (server.address() as AddressInfo).port;
    this.url = `http://${address}:${this.port}/mcp`;
    server.on('error', (err) => this.log(err.message));
    return this.status();
  }

  status(): TailscaleRemoteStatus {
    if (!this.server) throw new Error('The Tailscale listener is not running.');
    return {
      address: this.address,
      port: this.port,
      url: this.url,
      readOnly: this.opts.readOnly === true,
      devices: this.devices.list(),
    };
  }

  pairing(): TailscalePairing {
    if (!this.server) throw new Error('The Tailscale listener is not running.');
    const { code, expiresAt } = this.devices.openCode();
    const link = tailscalePairingLink({ computer: this.computer, url: this.url, code });
    return { link, svg: qrSvg(link), expiresAt };
  }

  /** Revoke both future authentication and any proxied streams this device already holds. */
  async removeDevice(id: unknown): Promise<void> {
    // devices.remove revokes in memory before returning its disk-write promise. Destroy streams in
    // this same turn, not after a potentially blocked filesystem queue, and repeat in finally for
    // any stream that raced with the first cleanup.
    const removal = this.devices.remove(id);
    if (typeof id === 'string') this.closeActive(id);
    try {
      await removal;
    } finally {
      if (typeof id === 'string') this.closeActive(id);
    }
  }

  private closeActive(id: string): void {
    const active = this.active.get(id);
    if (!active) return;
    for (const proxy of active) {
      proxy.upstream.destroy();
      proxy.res.destroy();
    }
    this.active.delete(id);
  }

  private hostAllowed(host: string | undefined): boolean {
    const expected = new Set([`${this.address}:${this.port}`]);
    if (this.port === 80) expected.add(this.address);
    return host !== undefined && expected.has(host);
  }

  private async admit(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.headers.origin !== undefined) {
      return refuse(res, 403, 'Requests from a browser (with an Origin header) are refused.');
    }
    if (!this.hostAllowed(req.headers.host)) {
      return refuse(res, 421, 'Unexpected Host header; this listener is Tailscale-only.');
    }
    if (!req.url?.startsWith('/') || req.url.startsWith('//')) {
      return refuse(res, 400, 'Request target must be in origin form.');
    }
    let url: URL;
    try {
      url = new URL(req.url, 'http://tailscale.invalid');
    } catch {
      return refuse(res, 400, 'Request target is not a valid URL.');
    }
    if (req.method === 'POST' && url.pathname === '/pair') {
      return this.pair(req, res);
    }
    const bearer = /^Bearer ([\w-]{20,100})$/.exec(req.headers.authorization ?? '')?.[1];
    const device = this.devices.authenticate(bearer);
    if (!device) {
      return refuse(res, 401, 'This phone is not paired with this daemon (or was removed).');
    }
    if (req.method === 'GET' && url.pathname === '/health') {
      return sendJson(res, 200, { ok: true, device: { id: device.id, name: device.name } });
    }
    const readOnly = this.opts.readOnly === true;
    const isMcp = url.pathname === '/mcp';
    const isChatStream = !readOnly && req.method === 'GET' && url.pathname === '/chat/stream';
    const pdfRoute = !readOnly ? matchRemotePdfRoute(url.pathname) : null;
    const isPdf =
      pdfRoute !== null &&
      ((pdfRoute.kind === 'version' && req.method === 'GET') ||
        (pdfRoute.kind === 'pdf' && (req.method === 'GET' || req.method === 'HEAD')));
    if (!isMcp && !isChatStream && !isPdf) return refuse(res, 404, 'Not found.');
    const isStream = isChatStream || (isMcp && req.method === 'GET');
    return this.proxy(req, res, device, `${url.pathname}${url.search}`, isStream);
  }

  private async pair(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (this.activePairings >= MAX_CONCURRENT_PAIRINGS) {
      return refuse(res, 429, 'Too many pairing requests in progress; try again.');
    }
    this.activePairings++;
    let timer: NodeJS.Timeout | undefined;
    try {
      const readBody = async (): Promise<Buffer | 'too-large'> => {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          size += (chunk as Buffer).length;
          if (size > 4096) return 'too-large';
          chunks.push(chunk as Buffer);
        }
        return Buffer.concat(chunks);
      };
      const raw = await new Promise<Buffer | 'too-large' | 'timeout'>((resolve, reject) => {
        timer = setTimeout(() => {
          resolve('timeout');
          req.destroy();
          res.destroy();
        }, PAIR_BODY_TIMEOUT_MS);
        timer.unref?.();
        readBody().then(resolve, reject);
      }).finally(() => {
        clearTimeout(timer);
        timer = undefined;
      });
      if (raw === 'timeout') return;
      if (raw === 'too-large') return refuse(res, 413, 'The request is too large.');
      let body: { code?: unknown; name?: unknown };
      try {
        body = Object(JSON.parse(raw.toString('utf8'))) as typeof body;
      } catch {
        return refuse(res, 400, 'The body is not JSON.');
      }
      try {
        const paired = await this.devices.pair(body.code, body.name);
        this.log(`paired a phone: ${paired.device.name}`);
        return sendJson(res, 200, { ...paired, computer: this.computer });
      } catch (err) {
        if (err instanceof UiInputError) return refuse(res, 403, err.message);
        this.log(`pairing could not be saved: ${(err as Error).message}`);
        return refuse(res, 500, 'The computer could not save the new phone pairing. Try again.');
      }
    } finally {
      clearTimeout(timer);
      this.activePairings--;
    }
  }

  private proxy(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    device: Device,
    path: string,
    isStream: boolean,
  ): void {
    let entries = this.active.get(device.id);
    let activeCount = 0;
    if (entries) {
      for (const existing of entries) {
        if (existing.stream === isStream) activeCount++;
      }
    }
    const cap = isStream ? MAX_ACTIVE_STREAMS_PER_DEVICE : MAX_ACTIVE_PROXY_PER_DEVICE;
    if (activeCount >= cap) {
      return refuse(
        res,
        429,
        isStream
          ? 'Too many concurrent event streams for this device.'
          : 'Too many concurrent requests for this device.',
      );
    }
    const headers: http.OutgoingHttpHeaders = {};
    const nominated = connectionHeaders(req.headers.connection);
    for (const [name, value] of Object.entries(req.headersDistinct)) {
      const lower = name.toLowerCase();
      if (!STRIPPED_REQUEST_HEADERS.has(lower) && !nominated.has(lower)) headers[name] = value;
    }
    headers.host = `127.0.0.1:${this.opts.target.port}`;
    headers.authorization = `Bearer ${this.opts.target.token}`;
    headers[HEADER_SESSION] = `ios-${device.id}`;
    headers[HEADER_CONNECTION] = remoteConnectionId(device.id);
    headers[HEADER_DEVICE] = device.id;

    const upstream = http.request(
      {
        hostname: '127.0.0.1',
        port: this.opts.target.port,
        method: req.method,
        path,
        headers,
        agent: this.agent,
      },
      (answer) => {
        const nominated = connectionHeaders(answer.headers.connection);
        const answerHeaders = Object.fromEntries(
          Object.entries(answer.headers).filter(
            ([name]) => !HOP_BY_HOP_RESPONSE_HEADERS.has(name) && !nominated.has(name),
          ),
        );
        res.writeHead(answer.statusCode ?? 502, answerHeaders);
        if (answer.headers['content-type']?.includes('text/event-stream')) res.flushHeaders();
        answer.on('error', () => res.destroy());
        answer.on('aborted', () => res.destroy());
        answer.pipe(res);
      },
    );
    const entry: ActiveProxy = { upstream, res, stream: isStream };
    if (!entries) {
      entries = new Set();
      this.active.set(device.id, entries);
    }
    entries.add(entry);
    const cleanup = (): void => {
      const current = this.active.get(device.id);
      current?.delete(entry);
      if (current?.size === 0) this.active.delete(device.id);
    };
    res.on('close', () => {
      if (!res.writableFinished) upstream.destroy();
      cleanup();
    });
    res.on('finish', cleanup);
    res.on('error', cleanup);
    req.on('aborted', () => upstream.destroy());
    upstream.on('error', (err) => {
      cleanup();
      if (res.destroyed) return;
      if (!res.headersSent)
        sendJson(res, 502, { error: `The loopback daemon did not answer: ${err.message}` });
      else res.destroy();
    });
    req.pipe(upstream);
  }

  async close(): Promise<void> {
    for (const entries of this.active.values()) {
      for (const proxy of entries) proxy.upstream.destroy();
    }
    this.active.clear();
    this.agent.destroy();
    const server = this.server;
    this.server = undefined;
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
    await this.devices.settled();
  }
}

function refuse(res: http.ServerResponse, status: number, error: string): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'close',
  });
  res.end(JSON.stringify({ error }));
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}
