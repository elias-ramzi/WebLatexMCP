import { afterEach, describe, expect, it } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { RemoteDeviceStore } from '../../src/lib/remoteDevices.js';
import { writeFileAtomic } from '../../src/lib/atomicFile.js';
import { daemonRemoteDir, ensureDaemonRemoteDir } from '../../src/daemon/daemonFiles.js';
import { DeviceStore } from '../../src/ui/remoteDevices.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function workspace(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wlm-remote-devices-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe('remote device stores', () => {
  it('fails closed when the daemon principal file is damaged', async () => {
    const ws = await workspace();
    const directory = await ensureDaemonRemoteDir(ws);
    const file = path.join(directory, 'devices.json');
    await writeFile(file, '{not json');
    const malformed = new RemoteDeviceStore({ directory: async () => directory, strict: true });
    await expect(malformed.load()).rejects.toThrow(/damaged/);

    await writeFile(
      file,
      JSON.stringify({
        devices: [{ id: 'not-a-device', name: 'Phone', hash: '0'.repeat(64) }],
      }),
    );
    const wrongId = new RemoteDeviceStore({ directory: async () => directory, strict: true });
    await expect(wrongId.load()).rejects.toThrow(/damaged/);
  });

  it('keeps daemon and UI pairings separate, with only hashes on disk', async () => {
    const ws = await workspace();
    const daemon = new RemoteDeviceStore({
      directory: () => ensureDaemonRemoteDir(ws),
      strict: true,
    });
    const ui = new DeviceStore(ws);
    await Promise.all([daemon.load(), ui.load()]);

    const daemonPair = await daemon.pair(daemon.openCode().code, 'Same phone');
    const uiPair = await ui.pair(ui.openCode().code, 'Same phone');
    expect(daemonPair.token).not.toBe(uiPair.token);
    expect(daemon.authenticate(uiPair.token)).toBeUndefined();
    expect(ui.authenticate(daemonPair.token)).toBeUndefined();
    expect(daemon.authenticate(daemonPair.token)?.id).toBe(daemonPair.device.id);
    expect(ui.authenticate(uiPair.token)?.id).toBe(uiPair.device.id);

    const daemonFile = path.join(daemonRemoteDir(ws), 'devices.json');
    const uiFile = path.join(ws, '.ui', 'remote', 'devices.json');
    expect(await readFile(daemonFile, 'utf8')).not.toContain(daemonPair.token);
    expect(await readFile(uiFile, 'utf8')).not.toContain(uiPair.token);
    expect(await readFile(daemonFile, 'utf8')).not.toContain(uiPair.token);
    expect(await readFile(uiFile, 'utf8')).not.toContain(daemonPair.token);

    const reloaded = new RemoteDeviceStore({
      directory: () => ensureDaemonRemoteDir(ws),
      strict: true,
    });
    await reloaded.load();
    expect(reloaded.authenticate(daemonPair.token)?.id).toBe(daemonPair.device.id);
    expect(reloaded.authenticate(uiPair.token)).toBeUndefined();
    await Promise.all([daemon.settled(), ui.settled(), reloaded.settled()]);
  });

  it('keeps revocation durable and retryable when the devices write fails', async () => {
    const ws = await workspace();
    const directory = await ensureDaemonRemoteDir(ws);
    let failDevices = false;
    const write = async (target: string, content: string): Promise<void> => {
      if (failDevices && target.endsWith('devices.json')) throw new Error('injected write failure');
      await writeFileAtomic(target, content);
    };
    const store = new RemoteDeviceStore({ directory: async () => directory, strict: true, write });
    await store.load();
    const paired = await store.pair(store.openCode().code, 'Phone');
    failDevices = true;
    await expect(store.remove(paired.device.id)).rejects.toThrow('injected write failure');
    expect(store.authenticate(paired.token)).toBeUndefined();
    expect(store.has(paired.device.id)).toBe(false);

    // The journal, not just this process's latch, makes a fresh store refuse the old token.
    failDevices = false;
    const fresh = new RemoteDeviceStore({ directory: async () => directory, strict: true, write });
    await fresh.load();
    expect(fresh.authenticate(paired.token)).toBeUndefined();
    expect(fresh.has(paired.device.id)).toBe(false);

    // The same id remains retryable, and a successful retry clears the journal without resurrecting it.
    await fresh.remove(paired.device.id);
    expect(fresh.authenticate(paired.token)).toBeUndefined();
    const afterRetry = new RemoteDeviceStore({
      directory: async () => directory,
      strict: true,
      write,
    });
    await afterRetry.load();
    expect(afterRetry.authenticate(paired.token)).toBeUndefined();
    expect(afterRetry.list().map((device) => device.id)).not.toContain(paired.device.id);

    const repair = await fresh.pair(fresh.openCode().code, 'Repair phone');
    expect(fresh.authenticate(repair.token)?.id).toBe(repair.device.id);
    expect(fresh.authenticate(paired.token)).toBeUndefined();
    await Promise.all([store.settled(), fresh.settled(), afterRetry.settled()]);
  });

  it('keeps a journal write failure durable through the devices write and retryable', async () => {
    const ws = await workspace();
    const directory = await ensureDaemonRemoteDir(ws);
    let failJournal = false;
    const store = new RemoteDeviceStore({
      directory: async () => directory,
      strict: true,
      write: async (target, content) => {
        if (failJournal && target.endsWith('revocations.json')) {
          throw new Error('injected journal failure');
        }
        await writeFileAtomic(target, content);
      },
    });
    await store.load();
    const paired = await store.pair(store.openCode().code, 'Phone');
    failJournal = true;
    await expect(store.remove(paired.device.id)).rejects.toThrow(/journal/);
    expect(store.authenticate(paired.token)).toBeUndefined();
    await expect(store.pair(store.openCode().code, 'Too early')).rejects.toThrow(
      'still being saved',
    );

    // Both journal writes failed, but the devices removal still landed. A restart cannot revive it.
    failJournal = false;
    const fresh = new RemoteDeviceStore({ directory: async () => directory, strict: true });
    await fresh.load();
    expect(fresh.authenticate(paired.token)).toBeUndefined();
    expect(fresh.has(paired.device.id)).toBe(false);

    await store.remove(paired.device.id);
    const repair = await store.pair(store.openCode().code, 'After retry');
    expect(store.authenticate(repair.token)?.id).toBe(repair.device.id);
    expect(store.authenticate(paired.token)).toBeUndefined();
    await Promise.all([store.settled(), fresh.settled()]);
  });

  it('revokes all immediately and retries pending ids after a devices write failure', async () => {
    const ws = await workspace();
    const directory = await ensureDaemonRemoteDir(ws);
    let failDevices = false;
    const store = new RemoteDeviceStore({
      directory: async () => directory,
      strict: true,
      write: async (target, content) => {
        if (failDevices && target.endsWith('devices.json')) {
          throw new Error('injected devices failure');
        }
        await writeFileAtomic(target, content);
      },
    });
    await store.load();
    const first = await store.pair(store.openCode().code, 'First');
    const second = await store.pair(store.openCode().code, 'Second');

    failDevices = true;
    const revoking = store.revokeAll();
    expect(store.authenticate(first.token)).toBeUndefined();
    expect(store.authenticate(second.token)).toBeUndefined();
    await expect(revoking).rejects.toThrow('injected devices failure');
    expect(store.list()).toEqual([]);

    // The visible list is empty, but the pending ids must still be retried.
    failDevices = false;
    await expect(store.revokeAll()).resolves.toBe(0);
    const fresh = new RemoteDeviceStore({ directory: async () => directory, strict: true });
    await fresh.load();
    expect(fresh.list()).toEqual([]);
    expect(fresh.authenticate(first.token)).toBeUndefined();
    expect(fresh.authenticate(second.token)).toBeUndefined();
    const repair = await store.pair(store.openCode().code, 'After retry');
    expect(store.authenticate(repair.token)?.id).toBe(repair.device.id);
    await Promise.all([store.settled(), fresh.settled()]);
  });

  it('retries revoke all after a journal write failure', async () => {
    const ws = await workspace();
    const directory = await ensureDaemonRemoteDir(ws);
    let failJournal = false;
    const store = new RemoteDeviceStore({
      directory: async () => directory,
      strict: true,
      write: async (target, content) => {
        if (failJournal && target.endsWith('revocations.json')) {
          throw new Error('injected journal failure');
        }
        await writeFileAtomic(target, content);
      },
    });
    await store.load();
    const paired = await store.pair(store.openCode().code, 'Phone');

    failJournal = true;
    await expect(store.revokeAll()).rejects.toThrow(/journal/);
    expect(store.authenticate(paired.token)).toBeUndefined();
    expect(store.list()).toEqual([]);

    failJournal = false;
    await expect(store.revokeAll()).resolves.toBe(0);
    const fresh = new RemoteDeviceStore({ directory: async () => directory, strict: true });
    await fresh.load();
    expect(fresh.list()).toEqual([]);
    expect(fresh.authenticate(paired.token)).toBeUndefined();
    await Promise.all([store.settled(), fresh.settled()]);
  });

  it('revokes in memory while an earlier pairing write is still blocked', async () => {
    const ws = await workspace();
    const directory = await ensureDaemonRemoteDir(ws);
    let block = false;
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => (markEntered = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const store = new RemoteDeviceStore({
      directory: async () => directory,
      strict: true,
      write: async (target, content) => {
        if (block && target.endsWith('devices.json')) {
          block = false;
          markEntered();
          await gate;
        }
        await writeFileAtomic(target, content);
      },
    });
    await store.load();
    const first = await store.pair(store.openCode().code, 'First');
    block = true;
    const secondPromise = store.pair(store.openCode().code, 'Second');
    await entered;

    const removal = store.remove(first.device.id);
    expect(store.authenticate(first.token)).toBeUndefined();
    expect(store.has(first.device.id)).toBe(false);

    release();
    const second = await secondPromise;
    await removal;
    expect(store.authenticate(first.token)).toBeUndefined();
    expect(store.authenticate(second.token)?.id).toBe(second.device.id);
    await store.settled();
  });

  it('preserves a second revocation that arrives during the first journal cleanup', async () => {
    const ws = await workspace();
    const directory = await ensureDaemonRemoteDir(ws);
    let blockEmptyJournal = false;
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => (markEntered = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const store = new RemoteDeviceStore({
      directory: async () => directory,
      strict: true,
      write: async (target, content) => {
        if (
          blockEmptyJournal &&
          target.endsWith('revocations.json') &&
          (JSON.parse(content) as { revocations: unknown[] }).revocations.length === 0
        ) {
          blockEmptyJournal = false;
          markEntered();
          await gate;
        }
        await writeFileAtomic(target, content);
      },
    });
    await store.load();
    const first = await store.pair(store.openCode().code, 'First');
    const second = await store.pair(store.openCode().code, 'Second');
    blockEmptyJournal = true;
    const firstRemoval = store.remove(first.device.id);
    await entered;
    const secondRemoval = store.remove(second.device.id);
    expect(store.authenticate(first.token)).toBeUndefined();
    expect(store.authenticate(second.token)).toBeUndefined();

    release();
    await Promise.all([firstRemoval, secondRemoval]);
    const repair = await store.pair(store.openCode().code, 'After both');
    expect(store.authenticate(first.token)).toBeUndefined();
    expect(store.authenticate(second.token)).toBeUndefined();
    expect(store.authenticate(repair.token)?.id).toBe(repair.device.id);
    await store.settled();
  });

  it('does not lock out phones after a last-seen write failure', async () => {
    for (const strict of [false, true]) {
      const ws = await workspace();
      const directory = await ensureDaemonRemoteDir(ws);
      let now = 1_000_000;
      let failWrites = false;
      const store = new RemoteDeviceStore({
        directory: async () => directory,
        now: () => now,
        strict,
        log: () => {},
        write: async (target, content) => {
          if (failWrites && target.endsWith('devices.json')) {
            throw new Error('injected last-seen failure');
          }
          await writeFileAtomic(target, content);
        },
      });
      await store.load();
      const paired = await store.pair(store.openCode().code, 'Phone');
      failWrites = true;
      expect(store.authenticate(paired.token)?.id).toBe(paired.device.id);
      await store.settled();
      expect(store.authenticate(paired.token)?.id).toBe(paired.device.id);

      failWrites = false;
      now += 60_000;
      expect(store.authenticate(paired.token)?.id).toBe(paired.device.id);
      await store.settled();
      const reloaded = new RemoteDeviceStore({
        directory: async () => directory,
        now: () => now,
        strict,
      });
      await reloaded.load();
      expect(reloaded.authenticate(paired.token)?.lastSeenAt).toBe(new Date(now).toISOString());
      await reloaded.settled();
    }
  });

  it('does not let lenient pairing or another removal clear a damaged journal latch', async () => {
    const ws = await workspace();
    const directory = await ensureDaemonRemoteDir(ws);
    const store = new RemoteDeviceStore({ directory: async () => directory, strict: false });
    await store.load();
    const paired = await store.pair(store.openCode().code, 'Phone');
    const other = await store.pair(store.openCode().code, 'Other phone');
    await writeFile(path.join(directory, 'revocations.json'), '{damaged');

    const fresh = new RemoteDeviceStore({ directory: async () => directory, strict: false });
    await fresh.load();
    expect(fresh.authenticate(paired.token)).toBeUndefined();
    expect(fresh.authenticate(other.token)).toBeUndefined();
    await expect(fresh.pair(fresh.openCode().code, 'Too early')).rejects.toThrow(/journal/);

    // Removing one phone cannot prove that the damaged journal concealed no revocation of the other.
    await fresh.remove(paired.device.id);
    expect(fresh.authenticate(other.token)).toBeUndefined();
    await expect(fresh.pair(fresh.openCode().code, 'Still too early')).rejects.toThrow(/journal/);

    // The uncertainty marker survives both the same-store reload and a fresh restart.
    await fresh.load();
    expect(fresh.authenticate(other.token)).toBeUndefined();
    const afterOne = new RemoteDeviceStore({ directory: async () => directory, strict: false });
    await afterOne.load();
    expect(afterOne.authenticate(other.token)).toBeUndefined();
    await expect(afterOne.pair(afterOne.openCode().code, 'Not after restart')).rejects.toThrow(
      /journal/,
    );

    // With no stored phones left, the successful devices+journal pair is a complete safe reset.
    await fresh.remove(other.device.id);
    const repair = await fresh.pair(fresh.openCode().code, 'After repair');
    expect(fresh.authenticate(paired.token)).toBeUndefined();
    expect(fresh.authenticate(other.token)).toBeUndefined();
    expect(fresh.authenticate(repair.token)?.id).toBe(repair.device.id);
    const afterRepair = new RemoteDeviceStore({ directory: async () => directory, strict: false });
    await afterRepair.load();
    expect(afterRepair.authenticate(paired.token)).toBeUndefined();
    expect(afterRepair.authenticate(other.token)).toBeUndefined();
    expect(afterRepair.authenticate(repair.token)?.id).toBe(repair.device.id);
    await Promise.all([
      store.settled(),
      fresh.settled(),
      afterOne.settled(),
      afterRepair.settled(),
    ]);
  });

  it('keeps authentication latched after a failed reload', async () => {
    const ws = await workspace();
    const directory = await ensureDaemonRemoteDir(ws);
    const file = path.join(directory, 'devices.json');
    let failWrite = false;
    const store = new RemoteDeviceStore({
      directory: async () => directory,
      strict: true,
      write: async (target, content) => {
        if (failWrite && target.endsWith('devices.json')) throw new Error('injected write failure');
        await writeFileAtomic(target, content);
      },
    });
    await store.load();
    const paired = await store.pair(store.openCode().code, 'Phone');
    const validDevices = await readFile(file, 'utf8');
    failWrite = true;
    await expect(store.pair(store.openCode().code, 'Rejected')).rejects.toThrow(
      'injected write failure',
    );
    expect(store.authenticate(paired.token)).toBeUndefined();

    failWrite = false;
    await writeFile(file, '{damaged');
    await expect(store.load()).rejects.toThrow(/damaged/);
    expect(store.authenticate(paired.token)).toBeUndefined();

    // Only a successful complete reload repairs the latch.
    await writeFile(file, validDevices);
    await store.load();
    expect(store.authenticate(paired.token)?.id).toBe(paired.device.id);
    await store.settled();
  });

  it('refuses pairing while a removal is pending, then retries the removal before pairing', async () => {
    const ws = await workspace();
    const directory = await ensureDaemonRemoteDir(ws);
    let block = false;
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => (markEntered = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const store = new RemoteDeviceStore({
      directory: async () => directory,
      strict: true,
      write: async (target, content) => {
        if (block && target.endsWith('devices.json')) {
          block = false;
          markEntered();
          await gate;
          throw new Error('injected write failure');
        }
        await writeFileAtomic(target, content);
      },
    });
    await store.load();
    const first = await store.pair(store.openCode().code, 'First');

    block = true;
    const removal = store.remove(first.device.id);
    await entered;
    const secondPromise = store.pair(store.openCode().code, 'Second');
    release();
    const [removed, second] = await Promise.allSettled([removal, secondPromise]);
    expect(removed.status).toBe('rejected');
    expect(second.status).toBe('rejected');
    if (second.status === 'fulfilled') throw new Error('pairing repaired a pending revocation');
    expect((second.reason as Error).message).toMatch(/pending revocation|still being saved/);
    expect(store.authenticate(first.token)).toBeUndefined();

    // The durable journal makes a fresh store fail closed too, before the retry.
    const pendingReload = new RemoteDeviceStore({ directory: async () => directory, strict: true });
    await pendingReload.load();
    expect(pendingReload.authenticate(first.token)).toBeUndefined();
    expect(pendingReload.has(first.device.id)).toBe(false);

    await store.remove(first.device.id);
    const repair = await store.pair(store.openCode().code, 'Second');
    expect(store.authenticate(repair.token)?.id).toBe(repair.device.id);
    expect(store.authenticate(first.token)).toBeUndefined();
    const reloaded = new RemoteDeviceStore({ directory: async () => directory, strict: true });
    await reloaded.load();
    expect(reloaded.list().map((device) => device.id)).toEqual([repair.device.id]);
    expect(reloaded.authenticate(first.token)).toBeUndefined();
    expect(reloaded.authenticate(repair.token)?.id).toBe(repair.device.id);
    await Promise.all([store.settled(), pendingReload.settled(), reloaded.settled()]);
  });
});
