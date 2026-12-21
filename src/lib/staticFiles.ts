import type http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { gzip as gzipCb } from 'node:zlib';

const gzip = promisify(gzipCb);

/**
 * A static file, sent so a browser keeps it: `Cache-Control: no-cache` with an `ETag` (asked again
 * each time, answered `304` while the file is unchanged), and gzip when the browser takes it.
 *
 * Used for the web UI's own files and the viewer's pdf.js (#243 follow-up: opening the UI sent
 * ~4 MB again each time, pdf.js `no-store` and nothing compressed, which an ssh tunnel turned into
 * seconds). `no-cache` rather than a lifetime: the files have no version in their name, and a dev
 * UI changes them in place (`PageWatcher`), so the browser must ask; an unchanged answer is a few
 * bytes.
 *
 * The tag is the file's size and mtime (weak): a rewrite in place changes it. Compressed copies are
 * kept in memory by path and tag, at most {@link MAX_KEPT}, the oldest dropped first.
 */

const COMPRESSIBLE = /\.(?:m?js|css|svg|html|json|map|txt|bcmap|ftl|properties)$/i;
const MAX_KEPT = 64;
const kept = new Map<string, { tag: string; data: Buffer }>();

export function fileTag(size: number, mtimeMs: number): string {
  return `W/"${size.toString(36)}-${Math.floor(mtimeMs).toString(36)}"`;
}

/** Whether `If-None-Match` names `tag` (or `*`), weak or strong alike (RFC 9110 weak comparison). */
export function matchesTag(header: string | string[] | undefined, tag: string): boolean {
  if (header === undefined) return false;
  const bare = (t: string): string => t.trim().replace(/^W\//, '');
  const want = bare(tag);
  return (Array.isArray(header) ? header.join(',') : header)
    .split(',')
    .some((t) => t.trim() === '*' || bare(t) === want);
}

/** Whether `Accept-Encoding` takes gzip (not `gzip;q=0`). */
export function takesGzip(header: string | string[] | undefined): boolean {
  if (header === undefined) return false;
  return (Array.isArray(header) ? header.join(',') : header).split(',').some((part) => {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    if (name !== 'gzip' && name !== '*') return false;
    const q = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
    return q === undefined || Number(q.slice(2)) > 0;
  });
}

async function compressed(file: string, tag: string): Promise<Buffer> {
  const hit = kept.get(file);
  if (hit && hit.tag === tag) return hit.data;
  const data = await gzip(await readFile(file));
  kept.delete(file);
  kept.set(file, { tag, data });
  while (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value as string);
  return data;
}

/**
 * Answer `req` with `file`. Returns `false`, having sent nothing, when it is not a regular file;
 * the caller answers 404 its own way. `headers` are the caller's own (type, `nosniff`…).
 */
export async function sendStaticFile(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  file: string,
  headers: Record<string, string>,
): Promise<boolean> {
  let st;
  try {
    st = await stat(file);
  } catch {
    return false;
  }
  if (!st.isFile()) return false;
  const tag = fileTag(st.size, st.mtimeMs);
  const zip = COMPRESSIBLE.test(file);
  const common: Record<string, string> = {
    ...headers,
    'cache-control': 'no-cache',
    etag: tag,
    ...(zip ? { vary: 'Accept-Encoding' } : {}),
  };
  if (matchesTag(req.headers['if-none-match'], tag)) {
    res.writeHead(304, common).end();
    return true;
  }
  const encoded = zip && takesGzip(req.headers['accept-encoding']);
  let data: Buffer;
  try {
    data = encoded ? await compressed(file, tag) : await readFile(file);
  } catch {
    return false;
  }
  res.writeHead(200, {
    ...common,
    ...(encoded ? { 'content-encoding': 'gzip' } : {}),
    'content-length': String(data.length),
  });
  res.end(req.method === 'HEAD' ? undefined : data);
  return true;
}
