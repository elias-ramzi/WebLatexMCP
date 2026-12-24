import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { writeFileAtomic } from './atomicFile.js';
import { cleanName, UiInputError } from './inputName.js';

/**
 * Phones paired with one remote listener. The caller supplies the listener's own secure
 * directory: the web UI and the daemon deliberately do not share pairing credentials.
 *
 * - Each phone has its own token, so one can be removed without affecting the others. Only its
 *   SHA-256 is stored; the tokens have 256 random bits and cannot be searched from the hash.
 * - A phone trades a one-time, 128-bit pairing code for its token. A code works for ten minutes,
 *   and asking for another closes the previous one.
 * - A file that cannot be read pairs nobody: existing phones are refused and must pair again.
 *
 * **Single-writer ownership:** one `RemoteDeviceStore` instance owns each directory at a time
 * (the daemon owns `.daemon/remote` and serves CLI requests over loopback HTTP IPC — the CLI never
 * writes these files directly; the web UI owns `.ui/remote`). The in-process queue serializes all
 * state transitions and reloads within that owner. Cross-process file locking (`withFileLock`) is
 * intentionally not used here because `devices.json` / `revocations.json` are held in memory with
 * synchronous revocation and authentication, and callers may inject custom FS writers.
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
const DEVICE_ID = /^[0-9a-f]{12}$/;
/** How often a phone in use has its `lastSeenAt` written. */
const SEEN_EVERY_MS = 60_000;

const hashOf = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex');

function parseDevices(text: string, strict: boolean): StoredDevice[] {
  const damaged = (): never => {
    throw new UiInputError(
      'The paired-device file is damaged; no phone is trusted until it is repaired.',
    );
  };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    if (strict) damaged();
    return [];
  }
  const list = (raw as { devices?: unknown } | null)?.devices;
  if (!Array.isArray(list)) {
    if (strict) damaged();
    return [];
  }
  const out: StoredDevice[] = [];
  for (const d of list as Array<Partial<Record<keyof StoredDevice, unknown>> | null>) {
    if (!d || typeof d.id !== 'string' || typeof d.name !== 'string') {
      if (strict) damaged();
      continue;
    }
    if (typeof d.hash !== 'string' || !/^[0-9a-f]{64}$/.test(d.hash)) {
      if (strict) damaged();
      continue;
    }
    // The daemon fails closed on a hand-edited or damaged principal file. The UI retains its
    // historical lenient reading of old files; both formats still use the generated 12-hex ids.
    if (strict && (!DEVICE_ID.test(d.id) || out.some((existing) => existing.id === d.id))) {
      damaged();
    }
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

export interface RemoteDeviceStoreOptions {
  /** The listener's private directory, created and checked by the caller. */
  directory: () => Promise<string>;
  now?: () => number;
  /** Logging sink for a failed last-seen write. */
  log?: (line: string) => void;
  /** Refuse a malformed file rather than treating it as an empty store (the daemon uses this). */
  strict?: boolean;
  /** Test seam for the atomic writer; production uses writeFileAtomic for both state files. */
  write?: (target: string, content: string) => Promise<void>;
}

export class RemoteDeviceStore {
  private devices: StoredDevice[] = [];
  /** Revocations whose devices.json update or journal cleanup is not yet durable. */
  private pending = new Set<string>();
  /** Ids known to be present in the last successfully written journal. */
  private journaled = new Set<string>();
  /** A journal read/write failed; a devices.json write alone must never clear this latch. */
  private journalFailed = false;
  /** A read failed, so the old journal's concealed revocations are unknown, not merely unwritten. */
  private journalUnknown = false;
  private code: { value: string; until: number } | undefined;
  /** One queue covers state transitions and writes, so a rollback cannot overtake a newer write. */
  private queue: Promise<void> = Promise.resolve();
  /** Strict listeners fail closed after an authorization-state write error. */
  private writeFailed = false;
  /** `devices.json` failed to read or parse during `load()`; refuse `pair()` until reloaded/reset. */
  private devicesLoadFailed = false;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly strict: boolean;
  private readonly write: (target: string, content: string) => Promise<void>;

  constructor(private readonly opts: RemoteDeviceStoreOptions) {
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? ((line) => console.error(line));
    this.strict = opts.strict === true;
    this.write = opts.write ?? writeFileAtomic;
  }

  private async file(): Promise<string> {
    return path.join(await this.opts.directory(), 'devices.json');
  }

  private async journalFile(): Promise<string> {
    return path.join(await this.opts.directory(), 'revocations.json');
  }

  /** Read the write-ahead revocation journal, its uncertainty marker, and whether it exists. */
  private async readPending(): Promise<{ ids: Set<string>; present: boolean; unknown: boolean }> {
    let text: string;
    try {
      text = await readFile(await this.journalFile(), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { ids: new Set(), present: false, unknown: false };
      }
      throw err;
    }
    const raw = JSON.parse(text) as { revocations?: unknown; unknown?: unknown } | null;
    const list = raw?.revocations;
    const unknown = raw?.unknown;
    if (
      !Array.isArray(list) ||
      list.some((id) => typeof id !== 'string' || (this.strict && !DEVICE_ID.test(id))) ||
      new Set(list).size !== list.length ||
      (unknown !== undefined && typeof unknown !== 'boolean')
    ) {
      throw new UiInputError('The pending-revocation file is damaged; no phone is trusted.');
    }
    return { ids: new Set(list as string[]), present: true, unknown: unknown === true };
  }

  /**
   * Load state from disk inside the transition queue. Not a retry mechanism after a dual-file
   * revocation failure: retry `remove()`/`revokeAll()` directly so pending in-memory revocations
   * remain authoritative.
   */
  async load(): Promise<void> {
    return this.enqueue(async () => {
      // Do not clear latches before a reload succeeds. The old state remains authoritative after a
      // failed read, and a missing journal cannot erase an earlier revocation uncertainty.
      const previousFailed = this.journalFailed || this.journalUnknown;
      const previousPending = new Set(this.pending);
      let devices: StoredDevice[];
      try {
        devices = parseDevices(await readFile(await this.file(), 'utf8'), this.strict);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') devices = [];
        else {
          this.devicesLoadFailed = true;
          this.writeFailed = true;
          throw err;
        }
      }
      let journal: { ids: Set<string>; present: boolean; unknown: boolean };
      let readFailed = false;
      try {
        journal = await this.readPending();
      } catch (err) {
        readFailed = true;
        this.writeFailed = true;
        this.journalFailed = true;
        this.journalUnknown = true;
        this.log(`could not read revocations.json: ${(err as Error).message}`);
        if (this.strict) throw err;
        journal = { ids: new Set(), present: false, unknown: true };
      }

      this.devices = devices;
      this.devicesLoadFailed = false;
      this.pending = journal.ids;
      this.journaled = new Set(journal.ids);
      if (readFailed) {
        this.writeFailed = true;
        this.journalFailed = true;
        this.journalUnknown = true;
      } else if (journal.present && journal.unknown) {
        // The durable marker preserves uncertainty across restart; it is not an explicit repair.
        this.writeFailed = true;
        this.journalFailed = true;
        this.journalUnknown = true;
      } else if (journal.present) {
        // A complete, valid devices+journal pair without the marker is an explicit repair, including
        // for a lenient UI store whose earlier journal was damaged.
        this.writeFailed = journal.ids.size > 0;
        this.journalFailed = false;
        this.journalUnknown = false;
      } else if ((previousFailed || previousPending.size > 0) && devices.length > 0) {
        // Absence is not proof that an earlier damaged/missing journal held no revocations.
        this.writeFailed = true;
        this.journalFailed = true;
        this.journalUnknown = true;
      } else {
        this.writeFailed = false;
        this.journalFailed = false;
        this.journalUnknown = false;
      }
    });
  }

  /** Run one state transition or write after the previous one, including after a failure. */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** Write `devices` inside the queue; callers already holding the queue use this directly. */
  private async writeDevices(
    devices: readonly StoredDevice[],
    authorizationWrite = true,
    latchOnError = authorizationWrite,
  ): Promise<void> {
    const text = `${JSON.stringify({ devices }, null, 2)}\n`;
    try {
      await this.write(await this.file(), text);
      // A devices write alone cannot clear a pending revocation or an unrepaired journal.
      if (authorizationWrite && this.pending.size === 0 && !this.journalFailed) {
        this.writeFailed = false;
      }
    } catch (err) {
      // Last-seen metadata is not an authorization transition. Its failure is logged by save() and
      // retried on a later seen interval; it must not lock out otherwise valid phones.
      if (latchOnError) this.writeFailed = true;
      throw err;
    }
  }

  /** Write the current list inside the queue; callers already holding the queue use this directly. */
  private writeCurrent(authorizationWrite = true): Promise<void> {
    return this.writeDevices(this.devices, authorizationWrite);
  }

  /** Durably record the next pending set before/after the corresponding devices.json write. */
  private async writeJournal(
    next: ReadonlySet<string>,
    unknown = this.journalUnknown,
  ): Promise<void> {
    const text = `${JSON.stringify(
      { revocations: [...next].sort(), ...(unknown ? { unknown: true } : {}) },
      null,
      2,
    )}\n`;
    try {
      await this.write(await this.journalFile(), text);
      this.journaled = new Set(next);
      // Do not clear journalFailed here. Only a successful devices write followed by the final
      // journal cleanup proves that an earlier damaged/unwritten journal cannot revive a token.
    } catch (err) {
      this.writeFailed = true;
      this.journalFailed = true;
      throw err;
    }
  }

  /** Queue a last-seen write without blocking authentication on the filesystem. */
  private save(): Promise<void> {
    return this.enqueue(() => this.writeCurrent(false));
  }

  list(): Device[] {
    return this.devices.map(({ hash: _hash, ...d }) => d);
  }

  /** Whether this listener currently trusts the device id (revocation is visible immediately). */
  has(id: string): boolean {
    if (this.journalFailed || (this.strict && (this.writeFailed || this.pending.size > 0))) {
      return false;
    }
    return !this.pending.has(id) && this.devices.some((device) => device.id === id);
  }

  /** Open a pairing code; the one before it, if any, stops working. */
  openCode(): { code: string; expiresAt: number } {
    const until = this.now() + CODE_TTL_MS;
    this.code = { value: randomBytes(16).toString('base64url'), until };
    return { code: this.code.value, expiresAt: until };
  }

  /** Trade the open code for a new phone's token, serializing the whole state transition. */
  async pair(code: unknown, name: unknown): Promise<{ device: Device; token: string }> {
    // Capture the code at invocation, then verify it again in the queue. A newer openCode or a
    // concurrent redemption therefore cannot turn two callers into two successful pairings.
    const open = this.code;
    return this.enqueue(async () => {
      if (
        !open ||
        this.code !== open ||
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
      if (this.devicesLoadFailed) {
        throw new UiInputError(
          'The paired-device file could not be read or is damaged; repair and reload it before ' +
            'pairing another phone.',
        );
      }
      if (this.pending.size > 0) {
        throw new UiInputError(
          'A phone revocation is still being saved; retry the removal before pairing another phone.',
        );
      }
      if (this.journalFailed) {
        throw new UiInputError(
          'The pending-revocation journal is damaged or could not be written; repair it and retry ' +
            'the removal before pairing another phone.',
        );
      }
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
      // Write the candidate list before mutating `this.devices`, so an unpersisted device is never
      // exposed to list(), has(), authenticate(), or revokeAll(). Strict listeners still latch
      // `writeFailed` on a failed pairing write (preserving fail-closed behavior tested in
      // remoteDevices.test.ts); lenient listeners leave unrelated valid devices unaffected when no
      // revocation or load failure is active.
      const latchOnError =
        this.strict || this.devicesLoadFailed || this.pending.size > 0 || this.journalFailed;
      await this.writeDevices([...this.devices, device], true, latchOnError);
      // Use push (not assigning the pre-await snapshot) so a synchronous remove() or revokeAll()
      // that ran while the write was in flight is preserved and subsequently persisted.
      this.devices.push(device);
      const { hash: _hash, ...shown } = device;
      return { device: shown, token };
    });
  }

  /** The phone a token belongs to. Every stored hash is compared, each in constant time. */
  authenticate(token: string | undefined): Device | undefined {
    // The daemon fails closed on any uncertainty. The lenient UI keeps unrelated phones working
    // during an ordinary pending removal, but never authenticates a pending id or ignores a bad
    // journal; last-seen write failures do not set either latch.
    if (
      !token ||
      this.journalFailed ||
      (this.strict && (this.writeFailed || this.pending.size > 0))
    ) {
      return undefined;
    }
    const given = Buffer.from(hashOf(token));
    let found: StoredDevice | undefined;
    for (const d of this.devices) if (timingSafeEqual(given, Buffer.from(d.hash))) found = d;
    if (!found || this.pending.has(found.id)) return undefined;
    const seen = found.lastSeenAt ? Date.parse(found.lastSeenAt) : NaN;
    if (!(this.now() - seen < SEEN_EVERY_MS)) {
      found.lastSeenAt = new Date(this.now()).toISOString();
      this.save().catch((err: unknown) => {
        this.log(`could not save devices.json: ${(err as Error).message}`);
      });
    }
    const { hash: _hash, ...shown } = found;
    return shown;
  }

  /**
   * Unpair a phone using a write-ahead journal. The in-memory revocation happens synchronously,
   * before any queued disk write; the id stays retryable until devices.json and the journal settle.
   */
  async remove(id: unknown): Promise<void> {
    if (typeof id !== 'string') throw new UiInputError('There is no such phone.');
    // An async function runs this body synchronously until its first await/return. Authentication
    // therefore refuses the id even when an earlier pair or last-seen write is still blocked.
    if (this.devices.some((device) => device.id === id)) {
      this.devices = this.devices.filter((device) => device.id !== id);
      this.pending = new Set(this.pending).add(id);
    }
    return this.enqueue(async () => {
      const known = this.pending.has(id) || this.devices.some((device) => device.id === id);
      if (!known) throw new UiInputError('There is no such phone.');
      this.devices = this.devices.filter((device) => device.id !== id);
      if (!this.pending.has(id)) this.pending = new Set(this.pending).add(id);

      // Write the intent first, but still attempt the principal-file removal if that write fails.
      // A journal-only failure can thus become durable instead of being reversed by a restart.
      let journalError: unknown;
      let hasJournalError = false;
      if (!this.journaled.has(id)) {
        try {
          await this.writeJournal(this.pending);
        } catch (err) {
          journalError = err;
          hasJournalError = true;
        }
      }
      let devicesError: unknown;
      let hasDevicesError = false;
      try {
        await this.writeCurrent();
      } catch (err) {
        devicesError = err;
        hasDevicesError = true;
      }
      if (hasDevicesError) {
        if (hasJournalError) {
          throw new AggregateError(
            [journalError, devicesError],
            'The phone revocation could not be saved to either state file; retry the removal before restarting.',
          );
        }
        throw devicesError;
      }

      const next = new Set(this.pending);
      next.delete(id);
      const clearsUnknown = next.size === 0 && this.devices.length === 0;
      try {
        await this.writeJournal(next, this.journalUnknown && !clearsUnknown);
      } catch (err) {
        // The devices removal is durable already. Keep the id pending so the caller can retry the
        // journal cleanup; a reload sees either the removed principal or the write-ahead entry.
        if (hasJournalError) {
          throw new AggregateError(
            [journalError, err],
            'The phone was removed, but its revocation journal could not be cleaned up; retry the removal.',
            { cause: err },
          );
        }
        throw err;
      }
      // Another remove() may have added a new pending id while this journal write was awaited.
      // Delete only this id from the latest set; assigning the older `next` snapshot would lose it.
      const remaining = new Set(this.pending);
      remaining.delete(id);
      this.pending = remaining;
      if (remaining.size === 0 && (!this.journalUnknown || this.devices.length === 0)) {
        // Known write failures are settled by this devices+journal pair. After an unreadable
        // journal, only revoking every stored phone proves that no concealed token can revive.
        this.journalFailed = false;
        this.journalUnknown = false;
        this.writeFailed = false;
      }
      // An earlier journal error is harmless when both subsequent writes succeeded: the complete
      // removal is durable now, so report success rather than asking for an impossible extra retry.
    });
  }

  /** Unpair every current or pending phone, including retrying an earlier partial revoke-all. */
  async revokeAll(): Promise<number> {
    const requested = new Set(this.pending);
    let count = this.devices.length;
    for (const device of this.devices) requested.add(device.id);

    // Revoke synchronously, before any filesystem wait. Including pending ids is essential:
    // list() is already empty after a failed attempt, but those ids must remain retryable.
    this.devices = [];
    this.pending = new Set([...this.pending, ...requested]);

    return this.enqueue(async () => {
      // A transition queued before this call may have added another device.
      count += this.devices.length;
      for (const device of this.devices) requested.add(device.id);
      this.devices = [];
      this.pending = new Set([...this.pending, ...requested]);

      let journalError: unknown;
      let hasJournalError = false;
      try {
        // Always write, including for an empty store: revoke-all must persist an empty reset.
        await this.writeJournal(this.pending);
      } catch (err) {
        journalError = err;
        hasJournalError = true;
      }

      let devicesError: unknown;
      let hasDevicesError = false;
      try {
        // Attempt the principal-file removal even if the journal write failed.
        await this.writeCurrent();
      } catch (err) {
        devicesError = err;
        hasDevicesError = true;
      }
      if (hasDevicesError) {
        if (hasJournalError) {
          throw new AggregateError(
            [journalError, devicesError],
            'The phone revocations could not be saved; retry revoke all before restarting.',
          );
        }
        throw devicesError;
      }

      const next = new Set(this.pending);
      for (const id of requested) next.delete(id);
      const clearsUnknown = next.size === 0 && this.devices.length === 0;
      try {
        await this.writeJournal(next, this.journalUnknown && !clearsUnknown);
      } catch (err) {
        // The principal removal is durable, but keep every requested id pending for retry.
        if (hasJournalError) {
          throw new AggregateError(
            [journalError, err],
            'The phones were removed, but the revocation journal could not be cleaned up; retry revoke all.',
            { cause: err },
          );
        }
        throw err;
      }

      // Preserve any revocation added while the journal cleanup was awaited.
      const remaining = new Set(this.pending);
      for (const id of requested) remaining.delete(id);
      this.pending = remaining;

      if (remaining.size === 0 && this.devices.length === 0) {
        // A durable empty devices.json plus empty journal proves a complete reset.
        this.journalFailed = false;
        this.journalUnknown = false;
        this.writeFailed = false;
        this.devicesLoadFailed = false;
      }
      return count;
    });
  }

  /** Every transition/write asked for so far has finished (or has failed). */
  settled(): Promise<void> {
    return this.queue;
  }
}
