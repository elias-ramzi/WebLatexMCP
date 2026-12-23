import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { cleanName, UiInputError } from './paperMeta.js';
import { ensureUiDir, writeFileAtomic } from './uiFiles.js';

/**
 * The phones that may use the remote listener, in `<workspace>/.ui/remote/devices.json` (`0600`).
 *
 * - Each phone has a token of its own, so one can be removed without the others noticing. The file
 *   keeps its SHA-256 only: the tokens are 256 random bits, so a plain hash cannot be searched.
 * - A phone gets its token in exchange for a **pairing code**, shown on the computer (a QR code).
 *   A code is 128 random bits, works once, and only for {@link CODE_TTL_MS}. One is open at a time:
 *   asking for another closes the one before.
 * - A file that cannot be read pairs nobody: the phones are refused and pair again.
 */

export interface Device {
  id: string;
  name: string;
  pairedAt: string;
  lastSeenAt?: string;
}

interface StoredDevice extends Device {
  hash: string;
}

export const CODE_TTL_MS = 10 * 60_000;
export const MAX_DEVICES = 20;
const MAX_DEVICE_NAME = 60;
/** How often a phone in use has its `lastSeenAt` written. */
const SEEN_EVERY_MS = 60_000;

const hashOf = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex');

function parseDevices(text: string): StoredDevice[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return [];
  }
  const list = (raw as { devices?: unknown } | null)?.devices;
  if (!Array.isArray(list)) return [];
  const out: StoredDevice[] = [];
  for (const d of list as Array<Partial<Record<keyof StoredDevice, unknown>> | null>) {
    if (!d || typeof d.id !== 'string' || typeof d.name !== 'string') continue;
    if (typeof d.hash !== 'string' || !/^[0-9a-f]{64}$/.test(d.hash)) continue;
    out.push({
      id: d.id,
      name: d.name,
      hash: d.hash,
      pairedAt: typeof d.pairedAt === 'string' ? d.pairedAt : '',
      ...(typeof d.lastSeenAt === 'string' ? { lastSeenAt: d.lastSeenAt } : {}),
    });
  }
  return out;
}

export class DeviceStore {
  private devices: StoredDevice[] = [];
  private code: { value: string; until: number } | undefined;
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly workspaceRoot: string,
    private readonly now: () => number = Date.now,
  ) {}

  private async file(): Promise<string> {
    return path.join(await ensureUiDir(this.workspaceRoot, 'remote'), 'devices.json');
  }

  async load(): Promise<void> {
    try {
      this.devices = parseDevices(await readFile(await this.file(), 'utf8'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      this.devices = [];
    }
  }

  /** Write the list as it is when its turn comes; the writes go one after the other. */
  private save(): Promise<void> {
    const next = this.chain.then(async () => {
      const text = `${JSON.stringify({ devices: this.devices }, null, 2)}\n`;
      await writeFileAtomic(await this.file(), text);
    });
    this.chain = next.catch(() => undefined);
    return next;
  }

  list(): Device[] {
    return this.devices.map(({ hash: _hash, ...d }) => d);
  }

  /** Open a pairing code; the one before it, if any, stops working. */
  openCode(): { code: string; expiresAt: number } {
    const until = this.now() + CODE_TTL_MS;
    this.code = { value: randomBytes(16).toString('base64url'), until };
    return { code: this.code.value, expiresAt: until };
  }

  /** Trade the open code for a new phone's token. The code is spent before anything is awaited. */
  async pair(code: unknown, name: unknown): Promise<{ device: Device; token: string }> {
    const open = this.code;
    if (
      !open ||
      this.now() >= open.until ||
      typeof code !== 'string' ||
      !timingSafeEqual(Buffer.from(hashOf(code)), Buffer.from(hashOf(open.value)))
    ) {
      throw new UiInputError(
        'This pairing code no longer works: it can be used once, for 10 minutes. Show a new one ' +
          'on the computer.',
      );
    }
    const clean = cleanName(name, 'The phone’s name', MAX_DEVICE_NAME);
    if (this.devices.length >= MAX_DEVICES) {
      throw new UiInputError(`${MAX_DEVICES} phones are paired already: remove one first.`);
    }
    this.code = undefined;
    const token = randomBytes(32).toString('base64url');
    const device: StoredDevice = {
      id: randomBytes(6).toString('hex'),
      name: clean,
      pairedAt: new Date(this.now()).toISOString(),
      hash: hashOf(token),
    };
    this.devices.push(device);
    try {
      await this.save();
    } catch (err) {
      this.devices = this.devices.filter((d) => d !== device);
      throw err;
    }
    const { hash: _hash, ...shown } = device;
    return { device: shown, token };
  }

  /** The phone a token belongs to. Every stored hash is compared, each in constant time. */
  authenticate(token: string | undefined): Device | undefined {
    if (!token) return undefined;
    const given = Buffer.from(hashOf(token));
    let found: StoredDevice | undefined;
    for (const d of this.devices) if (timingSafeEqual(given, Buffer.from(d.hash))) found = d;
    if (!found) return undefined;
    const seen = found.lastSeenAt ? Date.parse(found.lastSeenAt) : NaN;
    if (!(this.now() - seen < SEEN_EVERY_MS)) {
      found.lastSeenAt = new Date(this.now()).toISOString();
      this.save().catch((err: unknown) => {
        console.error(`[web-latex-mcp ui] could not save devices.json: ${(err as Error).message}`);
      });
    }
    const { hash: _hash, ...shown } = found;
    return shown;
  }

  /** Unpair a phone: its next request is refused. */
  async remove(id: unknown): Promise<void> {
    const left = this.devices.filter((d) => d.id !== id);
    if (left.length === this.devices.length) throw new UiInputError('There is no such phone.');
    this.devices = left;
    await this.save();
  }

  /** Unpair every phone: all issued tokens stop working. Returns how many were removed. */
  async revokeAll(): Promise<number> {
    const count = this.devices.length;
    this.devices = [];
    await this.save();
    return count;
  }

  /** Every write asked for so far is on disk (or has failed). */
  settled(): Promise<void> {
    return this.chain;
  }
}
