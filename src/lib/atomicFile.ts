import { randomBytes } from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';
import { renameWithRetry } from './fileLock.js';

let seq = 0;

/** Write `target` atomically (temp file + rename), with `mode` from its first byte. */
export async function writeFileAtomic(
  target: string,
  content: string,
  mode = 0o600,
): Promise<void> {
  const tmp = `${target}.${process.pid}.${seq++}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, content, { mode, flag: 'wx' });
  try {
    await renameWithRetry(tmp, target, rename);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}
