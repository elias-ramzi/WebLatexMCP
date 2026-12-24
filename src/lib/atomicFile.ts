import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { open, rename, rm } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { renameWithRetry } from './fileLock.js';

let seq = 0;

const IGNORED_DIR_SYNC_CODES = new Set(['EINVAL', 'EBADF', 'EROFS', 'EPERM']);

async function syncDirectory(dir: string): Promise<void> {
  if (process.platform === 'win32') return;
  let handle: FileHandle | undefined;
  try {
    handle = await open(dir, 'r');
    await handle.sync();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (!code || !IGNORED_DIR_SYNC_CODES.has(code)) throw err;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Write `target` atomically (temp file + fsync + rename + directory fsync), with `mode` from its
 * first byte.
 */
export async function writeFileAtomic(
  target: string,
  content: string,
  mode = 0o600,
): Promise<void> {
  const tmp = `${target}.${process.pid}.${seq++}.${randomBytes(4).toString('hex')}.tmp`;
  const handle = await open(tmp, 'wx', mode);
  try {
    let writeErr: unknown;
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
    } catch (err) {
      writeErr = err;
      throw err;
    } finally {
      if (writeErr !== undefined) {
        await handle.close().catch(() => {});
      } else {
        await handle.close();
      }
    }
    await renameWithRetry(tmp, target, rename);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  await syncDirectory(path.dirname(target));
}
