import http from 'node:http';
import { pipeline } from 'node:stream';

/**
 * The viewer, served through the UI's own port: `/p/*` and `/pdfjs/*` go to the daemon's viewer as
 * they are. One port is then all a page needs, so forwarding that one port (ssh -L, cc-servers) is
 * enough to use the UI from another machine, and the PDF outlives a restart of the shared server,
 * whose viewer comes back on another port.
 *
 * - The viewer's port is learned from the `viewer` tool, and asked again when nothing answers on it:
 *   once at a time, and at most every {@link RETRY_MS} after a failure (the page polls).
 * - Only the port is taken from the tool's URL: the request always goes to `127.0.0.1`.
 * - `Host` and `Origin` are passed on unchanged, so the viewer's own check (`ViewerService.admits`:
 *   a loopback `Host` on any port, a POST's `Origin` equal to it) judges the browser's request. The
 *   UI's token and cookies are not passed on.
 * - It adds no access: the viewer answers any loopback request on its own port already.
 * - A phone's request (`handleRemote` in `uiServer.ts`, already judged there) is sent under the
 *   viewer's own loopback name, with none of the phone's headers but the body's type.
 *
 * The page frames it under the *other* loopback name (`ui/js/viewer.js`): sharing the page's origin
 * would let a script in the viewer read the page's token.
 */

/** Asks the `viewer` tool where the viewer is; `paper` is the one the request names, if any. */
export type ViewerLookup = (paper: string | undefined) => Promise<string>;

/** Wait after a failed lookup before asking again. */
const RETRY_MS = 3000;
/** The viewer reads at most 256 KB; a body is held whole so it can be sent again. */
const MAX_BODY = 512 * 1024;

/** Of one connection, or the UI's own: not passed on. */
const DROPPED = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'cookie',
  'authorization',
  'x-wlm-token',
]);

function passedOn(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  return Object.fromEntries(
    Object.entries(headers).filter(([k, v]) => v !== undefined && !DROPPED.has(k)),
  );
}

export function isViewerPath(pathname: string): boolean {
  return pathname.startsWith('/p/') || pathname.startsWith('/pdfjs/');
}

/** The paper a viewer path names, `undefined` for an asset (or a name that does not decode). */
function paperOf(pathname: string): string | undefined {
  const m = /^\/p\/([^/]+)/.exec(pathname);
  try {
    return m ? decodeURIComponent(m[1] as string) : undefined;
  } catch {
    return undefined;
  }
}

export class ViewerProxy {
  private port: number | undefined;
  private asking: Promise<number> | undefined;
  private failedAt = -Infinity;

  constructor(private readonly lookup: ViewerLookup) {}

  /** Remember the viewer the tool just named; the path to open on the UI's own port. */
  learn(viewerUrl: string): string {
    const u = new URL(viewerUrl);
    this.port = Number(u.port);
    return u.pathname + u.search;
  }

  private ask(paper: string | undefined): Promise<number> {
    if (this.asking) return this.asking;
    if (performance.now() - this.failedAt < RETRY_MS) {
      return Promise.reject(new Error('The PDF viewer does not answer.'));
    }
    const asking = (async () => {
      try {
        this.learn(await this.lookup(paper));
        return this.port as number;
      } catch (err) {
        this.failedAt = performance.now();
        throw err;
      } finally {
        this.asking = undefined;
      }
    })();
    this.asking = asking;
    return asking;
  }

  /**
   * Send a request to the viewer, finding it (again) when nothing answers where it was. `send` is
   * given the port, and called a second time only when the first reached nothing.
   */
  private async reach(
    paper: string | undefined,
    send: (port: number) => Promise<http.IncomingMessage>,
  ): Promise<http.IncomingMessage> {
    const known = this.port;
    if (known !== undefined) {
      const answer = await send(known).catch((err: NodeJS.ErrnoException) => {
        // Nothing listens there: the request reached no viewer, so it can be sent to the new one.
        if (err.code === 'ECONNREFUSED') return undefined;
        throw err;
      });
      if (answer) return answer;
    }
    // Another request may have found the new port meanwhile.
    const port = this.port !== known ? (this.port as number) : await this.ask(paper);
    return send(port);
  }

  /** Read JSON from the viewer, for this server's own use. */
  async readJson(paper: string, target: string): Promise<unknown> {
    const from = await this.reach(paper, (port) =>
      request(port, 'GET', target, { host: `127.0.0.1:${port}` }, Buffer.alloc(0)),
    );
    const chunks: Buffer[] = [];
    for await (const chunk of from) chunks.push(chunk as Buffer);
    if (from.statusCode !== 200) throw new Error(`The PDF viewer answered ${from.statusCode}.`);
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }

  /**
   * Answer `req` from the viewer. The caller has judged its `Host` and `Origin`, or, for a phone
   * (`remote`), its token and path.
   */
  async handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    remote = false,
  ): Promise<void> {
    let body: Buffer = Buffer.alloc(0);
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > MAX_BODY) {
          fail(res, 413, 'The request is too large.');
          return;
        }
        chunks.push(chunk as Buffer);
      }
      body = Buffer.concat(chunks);
    }
    const paper = paperOf(url.pathname);
    const target = url.pathname + url.search;
    try {
      const type = req.headers['content-type'];
      const from = await this.reach(paper, (port) =>
        request(
          port,
          req.method,
          target,
          remote
            ? { host: `127.0.0.1:${port}`, ...(type ? { 'content-type': type } : {}) }
            : passedOn(req.headers),
          body,
        ),
      );
      res.writeHead(from.statusCode ?? 502, passedOn(from.headers));
      // Ends with the browser's side too: a tab closed part-way stops the transfer.
      pipeline(from, res, () => undefined);
    } catch (err) {
      // A script's request fails as it would with no server there: the viewer page takes an error
      // *answer* to its poll for "no PDF yet", and would lose its place. A page opened says why.
      if (req.headers['sec-fetch-dest'] === 'empty') res.destroy();
      else fail(res, 502, `The PDF viewer could not be reached: ${(err as Error).message}`);
    }
  }
}

const VIEWER_AGENT = new http.Agent({ keepAlive: true, maxSockets: 16 });

function sendOnce(
  port: number,
  method: string | undefined,
  target: string,
  headers: http.OutgoingHttpHeaders,
  body: Buffer,
): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const out = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: target,
        headers,
        agent: VIEWER_AGENT,
      },
      resolve,
    );
    out.on('error', reject);
    out.end(body.length ? body : undefined);
  });
}

async function request(
  port: number,
  method: string | undefined,
  target: string,
  headers: http.OutgoingHttpHeaders,
  body: Buffer,
): Promise<http.IncomingMessage> {
  try {
    return await sendOnce(port, method, target, headers, body);
  } catch (err) {
    // A kept-alive socket the viewer closed right as we reused it: retry once on a fresh socket.
    if ((err as NodeJS.ErrnoException).code === 'ECONNRESET') {
      return sendOnce(port, method, target, headers, body);
    }
    throw err;
  }
}

function fail(res: http.ServerResponse, status: number, message: string): void {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(`${message}\n`);
}
