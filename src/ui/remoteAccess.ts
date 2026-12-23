import https from 'node:https';
import os from 'node:os';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import qrcode from 'qrcode-generator';
import { execCapture } from '../lib/exec.js';
import { DeviceStore, type Device } from './remoteDevices.js';
import { loadRemoteIdentity, type RemoteIdentity } from './remoteIdentity.js';

/**
 * `ui --remote`: the iPhone app's way in (docs/iphone.md, `ios/`). Off unless asked for: whoever
 * gets in can have Claude run commands on this computer.
 *
 * A listener of its own, beside the page's loopback one, whose checks (a loopback `Host`, one token
 * in the page's address) are made for a browser on this machine:
 *
 * - **HTTPS only**, with a certificate of our own that the phone pins from the pairing link
 *   (`remoteIdentity.ts`): nobody on the same Wi-Fi can read or alter what passes, nor pose as this
 *   computer.
 * - **Private addresses only** ({@link remoteAddresses}): the local network and Tailscale, never a
 *   public address nor "all of them". They are read once, when the UI starts: joining another
 *   network later does not open the listener there.
 * - **A token per phone**, traded for a one-time code (`remoteDevices.ts`), on every request but the
 *   pairing one. No `Host` check beside it: a rebound web page has neither the token nor the
 *   certificate's approval, and the app may reach this computer under names it cannot know.
 * - **No browser**: a request carrying an `Origin` is refused, as by the daemon.
 * - **What the app uses, nothing more**: `UiServer.handleRemote` holds the list of calls.
 */

export const REMOTE_PORT = 7797;

/** What a listener is given to answer: the phone has been recognized. */
export type RemoteHandler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  device: Device,
) => Promise<void>;

export interface RemoteHostDetail {
  address: string;
  kind: 'lan' | 'tailscale' | 'bonjour';
}

export interface RemoteStatus {
  port: number;
  /** Where the phone can reach this computer, as the pairing link lists them. */
  hosts: string[];
  hostDetails: RemoteHostDetail[];
  devices: Device[];
  problems: string[];
}

export interface Pairing {
  link: string;
  /** The link as a QR code, an SVG document. */
  svg: string;
  expiresAt: number;
}

export interface RemoteOptions {
  workspaceRoot: string;
  port?: number;
  /** The address named on the command line; absent, every private one this computer has. */
  address?: string;
  /** Test seams. */
  interfaces?: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  localName?: () => Promise<string | undefined>;
  computer?: string;
}

/** A dotted IPv4 address as four numbers, or `undefined`. */
function ipv4(address: string): [number, number, number, number] | undefined {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  const n = m?.slice(1).map(Number);
  return n && n.every((x) => x <= 255) ? (n as [number, number, number, number]) : undefined;
}

/** Tailscale's range (100.64.0.0/10, RFC 6598): the phone reaches it from any network. */
export function isTailnetAddress(address: string): boolean {
  const n = ipv4(address);
  return n !== undefined && n[0] === 100 && n[1] >= 64 && n[1] < 128;
}

/** An address only its own network routes to: RFC 1918, Tailscale's, or this machine's loopback. */
export function isPrivateAddress(address: string): boolean {
  const n = ipv4(address);
  if (!n) return false;
  const [a, b] = n;
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b < 32) ||
    (a === 192 && b === 168) ||
    isTailnetAddress(address)
  );
}

/** Networks of this machine's own virtual machines and containers: no phone is on them. */
const VIRTUAL = /^(?:bridge|br-|docker|veth|virbr|vmnet|vEthernet|lxc|podman)/i;

/** The addresses to listen on: the private IPv4 ones of real networks, the local network first. */
export function remoteAddresses(interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]>): string[] {
  const found: string[] = [];
  for (const [name, infos] of Object.entries(interfaces)) {
    if (VIRTUAL.test(name)) continue;
    for (const i of infos ?? []) {
      if (i.internal || i.family !== 'IPv4' || !isPrivateAddress(i.address)) continue;
      if (!found.includes(i.address)) found.push(i.address);
    }
  }
  return found.sort((a, b) => Number(isTailnetAddress(a)) - Number(isTailnetAddress(b)));
}

/** This Mac's Bonjour name (`my-mac.local`), which follows it when its address changes. */
async function bonjourName(): Promise<string | undefined> {
  if (process.platform !== 'darwin') return undefined;
  try {
    const r = await execCapture('/usr/sbin/scutil', ['--get', 'LocalHostName']);
    const name = r.stdout.trim();
    return r.code === 0 && /^[A-Za-z0-9-]{1,63}$/.test(name) ? `${name}.local` : undefined;
  } catch {
    return undefined;
  }
}

/** A computer's name as the phone shows it: the host name without its domain. */
function computerName(): string {
  return os.hostname().replace(/\..*$/, '') || 'This computer';
}

export function pairingLink(p: {
  computer: string;
  hosts: readonly string[];
  port: number;
  fingerprint: string;
  code: string;
}): string {
  const q = new URLSearchParams({ v: '1', name: p.computer, port: String(p.port) });
  for (const h of p.hosts) q.append('host', h);
  q.set('key', p.fingerprint);
  q.set('code', p.code);
  // `%20`, never `+`: Foundation's URLComponents reads a plus sign as one.
  return `weblatex://pair?${q.toString().replaceAll('+', '%20')}`;
}

/** The QR code of a text, as rows of dark (true) and light modules, its quiet zone included. */
export function qrModules(text: string, quiet = 4): boolean[][] {
  const qr = qrcode(0, 'M');
  qr.addData(text, 'Byte');
  qr.make();
  const n = qr.getModuleCount();
  const inside = (i: number): boolean => i >= 0 && i < n;
  return Array.from({ length: n + 2 * quiet }, (_, r) =>
    Array.from({ length: n + 2 * quiet }, (_, c) => {
      const [row, col] = [r - quiet, c - quiet];
      return inside(row) && inside(col) && qr.isDark(row, col);
    }),
  );
}

export function qrSvg(text: string): string {
  const rows = qrModules(text);
  const path = rows
    .flatMap((row, y) => row.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : '')))
    .join('');
  const n = rows.length;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges">` +
    `<rect width="${n}" height="${n}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`
  );
}

/** The QR code for a terminal, two rows of modules a line, black on white whatever its theme. */
export function qrTerminal(text: string): string {
  const rows = qrModules(text, 2);
  const lines: string[] = [];
  for (let y = 0; y < rows.length; y += 2) {
    const line = (rows[y] as boolean[])
      .map((top, x) => {
        const bottom = rows[y + 1]?.[x] ?? false;
        return top ? (bottom ? '█' : '▀') : bottom ? '▄' : ' ';
      })
      .join('');
    lines.push(`\x1b[38;5;16;48;5;231m${line}\x1b[0m`);
  }
  return `${lines.join('\n')}\n`;
}

/** A request refused before it reaches the handler, with its status. */
function refuse(res: http.ServerResponse, status: number, error: string): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    // The body of a refused request is not read: the connection cannot be used again.
    connection: 'close',
  });
  res.end(JSON.stringify({ error }));
}

export class RemoteAccess {
  readonly devices: DeviceStore;
  readonly computer: string;
  private readonly servers: https.Server[] = [];
  private identity: RemoteIdentity | undefined;
  private hosts: string[] = [];
  private problems: string[] = [];
  private port = 0;

  constructor(private readonly opts: RemoteOptions) {
    this.devices = new DeviceStore(opts.workspaceRoot);
    this.computer = opts.computer ?? computerName();
  }

  /** The addresses to bind, or why there is none. */
  private addresses(): string[] {
    const named = this.opts.address;
    const interfaces = (this.opts.interfaces ?? os.networkInterfaces)();
    if (named === undefined) {
      const found = remoteAddresses(interfaces);
      if (found.length === 0) {
        throw new Error('this computer is on no private network (Wi-Fi, Ethernet or Tailscale)');
      }
      return found;
    }
    if (!isPrivateAddress(named)) {
      throw new Error(
        `${JSON.stringify(named)} is not a private IPv4 address (a local network's, or Tailscale's 100.x)`,
      );
    }
    return [named];
  }

  /**
   * Listen. An address that cannot be bound is named in `problems` and the others are kept; with
   * none left it throws, and nothing listens.
   */
  async start(handler: RemoteHandler): Promise<{ problems: string[] }> {
    const addresses = this.addresses();
    const identity = await loadRemoteIdentity(this.opts.workspaceRoot);
    await this.devices.load();
    const problems: string[] = [];
    const bound: string[] = [];
    let port = this.opts.port ?? REMOTE_PORT;
    for (const address of addresses) {
      const server = https.createServer(
        { key: identity.key, cert: identity.cert, minVersion: 'TLSv1.3', maxHeaderSize: 16 * 1024 },
        (req, res) => void this.admit(req, res, handler),
      );
      server.maxConnections = 64;
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(port, address, () => {
            server.off('error', reject);
            resolve();
          });
        });
      } catch (err) {
        problems.push(`${address}:${port}: ${(err as Error).message}`);
        continue;
      }
      server.on('error', (err) => console.error(`[web-latex-mcp ui] remote: ${err.message}`));
      port = (server.address() as AddressInfo).port; // port 0 (tests): the same for the next one
      this.servers.push(server);
      bound.push(address);
    }
    if (bound.length === 0) throw new Error(`it could not listen on ${problems.join('; ')}`);
    this.identity = identity;
    this.port = port;
    this.problems = problems;
    // The Bonjour name goes last: an address answers sooner, and it is there for when that changes.
    const lan = bound.some((a) => !isTailnetAddress(a) && !a.startsWith('127.'));
    const name = lan ? await (this.opts.localName ?? bonjourName)() : undefined;
    this.hosts = name ? [...bound, name] : bound;
    return { problems };
  }

  status(): RemoteStatus {
    return {
      port: this.port,
      hosts: [...this.hosts],
      hostDetails: this.hosts.map((address): RemoteHostDetail => {
        if (address.endsWith('.local')) return { address, kind: 'bonjour' };
        if (isTailnetAddress(address)) return { address, kind: 'tailscale' };
        return { address, kind: 'lan' };
      }),
      devices: this.devices.list(),
      problems: [...this.problems],
    };
  }

  /** A new pairing code, as the link the phone opens and its QR code. */
  pairing(): Pairing {
    if (!this.identity) throw new Error('The remote listener is not running.');
    const { code, expiresAt } = this.devices.openCode();
    const link = pairingLink({
      computer: this.computer,
      hosts: this.hosts,
      port: this.port,
      fingerprint: this.identity.fingerprint,
      code,
    });
    return { link, svg: qrSvg(link), expiresAt };
  }

  private async admit(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    handler: RemoteHandler,
  ): Promise<void> {
    try {
      if (req.headers.origin !== undefined) {
        refuse(res, 403, 'This address answers the WebLatexMCP app, not a browser.');
        return;
      }
      if (req.method === 'POST' && req.url === '/pair') {
        await this.pair(req, res);
        return;
      }
      const bearer = /^Bearer ([\w-]{20,100})$/.exec(req.headers.authorization ?? '')?.[1];
      const device = this.devices.authenticate(bearer);
      if (!device) {
        refuse(res, 401, 'This phone is not paired with this computer (or was removed).');
        return;
      }
      await handler(req, res, device);
    } catch (err) {
      console.error(`[web-latex-mcp ui] remote: ${(err as Error).stack ?? String(err)}`);
      if (res.headersSent) res.destroy();
      else refuse(res, 500, 'The computer could not answer: its terminal says why.');
    }
  }

  private async pair(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > 4096) return refuse(res, 413, 'The request is too large.');
      chunks.push(chunk as Buffer);
    }
    let body: { code?: unknown; name?: unknown };
    try {
      body = Object(JSON.parse(Buffer.concat(chunks).toString('utf8'))) as typeof body;
    } catch {
      return refuse(res, 400, 'The body is not JSON.');
    }
    let paired;
    try {
      paired = await this.devices.pair(body.code, body.name);
    } catch (err) {
      return refuse(res, 403, (err as Error).message);
    }
    console.error(`[web-latex-mcp ui] paired a phone: ${paired.device.name}`);
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(JSON.stringify({ ...paired, computer: this.computer }));
  }

  async close(): Promise<void> {
    await Promise.all(
      this.servers.splice(0).map(
        (s) =>
          new Promise<void>((resolve) => {
            s.close(() => resolve());
            s.closeAllConnections();
          }),
      ),
    );
    await this.devices.settled();
  }
}
