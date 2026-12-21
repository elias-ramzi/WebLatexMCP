import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { gunzipSync } from 'node:zlib';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fileTag, matchesTag, sendStaticFile, takesGzip } from '../../src/lib/staticFiles.js';

describe('static file headers', () => {
  it('matches If-None-Match weakly, in a list, or as *', () => {
    const tag = fileTag(10, 1000);
    expect(matchesTag(tag, tag)).toBe(true);
    expect(matchesTag(tag.replace('W/', ''), tag)).toBe(true);
    expect(matchesTag(`"x", ${tag}`, tag)).toBe(true);
    expect(matchesTag('*', tag)).toBe(true);
    expect(matchesTag('"other"', tag)).toBe(false);
    expect(matchesTag(undefined, tag)).toBe(false);
  });

  it('takes gzip unless refused with q=0', () => {
    expect(takesGzip('gzip, deflate, br')).toBe(true);
    expect(takesGzip('br;q=1.0, gzip;q=0.8')).toBe(true);
    expect(takesGzip('*')).toBe(true);
    expect(takesGzip('gzip;q=0')).toBe(false);
    expect(takesGzip('br')).toBe(false);
    expect(takesGzip(undefined)).toBe(false);
  });
});

describe('sendStaticFile', () => {
  let dir: string;
  let srv: http.Server;
  let port: number;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'wlm-static-'));
    await writeFile(path.join(dir, 'a.js'), 'console.log(1);\n'.repeat(500));
    await writeFile(path.join(dir, 'b.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
    srv = http.createServer((req, res) => {
      const file = path.join(dir, (req.url ?? '/').slice(1));
      void sendStaticFile(req, res, file, { 'content-type': 'x/test' }).then((sent) => {
        if (!sent) res.writeHead(404).end('missing');
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    port = (srv.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise((r) => srv.close(r));
    await rm(dir, { recursive: true, force: true });
  });

  function get(
    p: string,
    headers: Record<string, string> = {},
    method = 'GET',
  ): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
    return new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
      });
      r.on('error', reject);
      r.end();
    });
  }

  it('gzips a script for a browser that takes it, and tags it for revalidation', async () => {
    const r = await get('/a.js', { 'accept-encoding': 'gzip' });
    expect(r.status).toBe(200);
    expect(r.headers['content-encoding']).toBe('gzip');
    expect(r.headers['cache-control']).toBe('no-cache');
    expect(r.headers.vary).toBe('Accept-Encoding');
    expect(r.headers['content-type']).toBe('x/test');
    expect(Number(r.headers['content-length'])).toBe(r.body.length);
    expect(gunzipSync(r.body).toString()).toBe('console.log(1);\n'.repeat(500));
    expect(r.body.length).toBeLessThan(500);
  });

  it('sends it plain to a browser that does not take gzip', async () => {
    const r = await get('/a.js');
    expect(r.headers['content-encoding']).toBeUndefined();
    expect(r.body.toString()).toBe('console.log(1);\n'.repeat(500));
  });

  it('answers 304 while unchanged, and a new tag once the file is rewritten', async () => {
    const first = await get('/a.js', { 'accept-encoding': 'gzip' });
    const tag = first.headers.etag as string;
    const again = await get('/a.js', { 'if-none-match': tag, 'accept-encoding': 'gzip' });
    expect(again.status).toBe(304);
    expect(again.body.length).toBe(0);
    await writeFile(path.join(dir, 'a.js'), 'console.log(2);\n');
    await utimes(path.join(dir, 'a.js'), new Date(), new Date(Date.now() + 5000));
    const changed = await get('/a.js', { 'if-none-match': tag, 'accept-encoding': 'gzip' });
    expect(changed.status).toBe(200);
    expect(changed.headers.etag).not.toBe(tag);
    // the compressed copy kept for the old tag is not served for the new one
    expect(gunzipSync(changed.body).toString()).toBe('console.log(2);\n');
  });

  it('never compresses an image, and answers HEAD without a body', async () => {
    const r = await get('/b.png', { 'accept-encoding': 'gzip' });
    expect(r.headers['content-encoding']).toBeUndefined();
    expect(r.headers.vary).toBeUndefined();
    expect(r.body.length).toBe(7);
    const head = await get('/b.png', {}, 'HEAD');
    expect(head.status).toBe(200);
    expect(head.headers['content-length']).toBe('7');
    expect(head.body.length).toBe(0);
  });

  it('leaves a missing file or a directory to the caller', async () => {
    expect((await get('/nope.js')).status).toBe(404);
    expect((await get('/')).status).toBe(404);
  });
});
