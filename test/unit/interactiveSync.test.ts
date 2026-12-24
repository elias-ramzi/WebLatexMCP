import { afterEach, describe, expect, it, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import {
  DEFAULT_SYNC_SETTINGS,
  MAX_SYNC_INTERVAL_SEC,
  MIN_SYNC_INTERVAL_SEC,
  normalizeSyncInterval,
  parseSyncSettings,
  readSyncSettings,
  writeSyncSettings,
} from '../../src/lib/syncMode.js';
import { syncModePath } from '../../src/lib/sessionPaths.js';
import { InteractiveSyncService } from '../../src/ui/interactiveSync.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function tmp(): Promise<string> {
  const d = await mkdtemp(path.join(os.tmpdir(), 'wlm-sync-'));
  dirs.push(d);
  return d;
}

describe('syncMode storage', () => {
  it('returns defaults when absent or malformed and clamps interval bounds', async () => {
    const ws = await tmp();
    expect(await readSyncSettings(ws, 'paper')).toEqual(DEFAULT_SYNC_SETTINGS);
    expect(normalizeSyncInterval(1)).toBe(MIN_SYNC_INTERVAL_SEC);
    expect(normalizeSyncInterval(9999)).toBe(MAX_SYNC_INTERVAL_SEC);
    expect(normalizeSyncInterval('abc')).toBe(30);
    expect(parseSyncSettings({ enabled: true, intervalSec: 5, conflictMode: 'bogus' })).toEqual({
      enabled: true,
      intervalSec: MIN_SYNC_INTERVAL_SEC,
      conflictMode: 'pause',
      autoCompile: false,
    });

    const p = syncModePath(ws, 'paper');
    await mkdir(path.dirname(p), { recursive: true });
    await writeFile(p, '{broken json');
    expect(await readSyncSettings(ws, 'paper')).toEqual(DEFAULT_SYNC_SETTINGS);
  });

  it('persists partial patches atomically', async () => {
    const ws = await tmp();
    const first = await writeSyncSettings(ws, 'paper', {
      enabled: true,
      intervalSec: 45,
      conflictMode: 'ask',
      autoCompile: true,
    });
    expect(first).toEqual({
      enabled: true,
      intervalSec: 45,
      conflictMode: 'ask',
      autoCompile: true,
    });
    const second = await writeSyncSettings(ws, 'paper', { intervalSec: 60 });
    expect(second).toEqual({
      enabled: true,
      intervalSec: 60,
      conflictMode: 'ask',
      autoCompile: true,
    });
    expect(await readSyncSettings(ws, 'paper')).toEqual(second);
  });
});

describe('InteractiveSyncService', () => {
  it('pulls cleanly and triggers rebase on diverged clones', async () => {
    const ws = await tmp();
    let t = 1_000_000;
    const calls: Array<Record<string, unknown>> = [];
    const onUpdated = vi.fn();
    const svc = new InteractiveSyncService({
      workspaceRoot: ws,
      now: () => t,
      isGitPaper: async () => true,
      isLocalWorkRefusal: (text) => text.startsWith('The pull was refused'),
      onUpdated,
      callTool: async (_tool, args) => {
        calls.push(args);
        if (args.mode === 'rebase') {
          return { isError: false, text: 'Rebased cleanly', structured: { action: 'rebased' } };
        }
        return { isError: false, text: 'Diverged', structured: { action: 'diverged' } };
      },
    });

    await svc.setSettings('paper', { enabled: true, intervalSec: 30, autoCompile: true });
    // Flush initial background check kicked off on enable.
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toEqual([{ project: 'paper' }, { project: 'paper', mode: 'rebase' }]);
    expect(onUpdated).toHaveBeenCalledWith('paper', 'rebased', true);
    expect((await svc.get('paper')).state.status).toBe('idle');

    // Not due yet until interval elapses.
    calls.length = 0;
    t += 10_000;
    await svc.tick();
    expect(calls).toHaveLength(0);

    // Due after interval elapses while recently touched.
    t += 25_000;
    await svc.tick();
    expect(calls.length).toBeGreaterThan(0);
  });

  it('pauses on conflict in pause mode and asks once per conflict in ask mode', async () => {
    const ws = await tmp();
    const t = 1_000_000;
    const onConflictAsk = vi.fn();
    const conflictText = 'CONFLICT in main.tex lines 12-14';
    const svc = new InteractiveSyncService({
      workspaceRoot: ws,
      now: () => t,
      isGitPaper: async () => true,
      isLocalWorkRefusal: () => false,
      onConflictAsk,
      callTool: async () => ({
        isError: false,
        text: conflictText,
        structured: { action: 'conflict' },
      }),
    });

    await writeSyncSettings(ws, 'paper', { enabled: true, intervalSec: 15, conflictMode: 'pause' });
    const paused = await svc.syncOne('paper', { manual: true });
    expect(paused.state.status).toBe('conflict');
    expect(paused.state.pausedByConflict).toBe(true);
    expect(onConflictAsk).not.toHaveBeenCalled();

    // Switching to ask mode clears the pause and notifies chat once per unique conflict.
    await svc.setSettings('paper', { conflictMode: 'ask' });
    const asked = await svc.syncOne('paper', { manual: true });
    expect(asked.state.status).toBe('conflict');
    expect(onConflictAsk).toHaveBeenCalledTimes(1);
    expect(onConflictAsk).toHaveBeenCalledWith('paper', conflictText);

    // Repeating the same conflict does not spam chat.
    await svc.syncOne('paper', { manual: true });
    expect(onConflictAsk).toHaveBeenCalledTimes(1);

    // Dismiss resets pause and error state.
    const dismissed = svc.dismiss('paper');
    expect(dismissed?.state.status).toBe('idle');
    expect(dismissed?.state.pausedByConflict).toBe(false);
    expect(dismissed?.state.conflictText).toBeUndefined();
  });

  it('backs off on rate-limits and skips idle papers not recently touched', async () => {
    const ws = await tmp();
    let t = 1_000_000;
    const callTool = vi.fn(async () => ({
      isError: true,
      text: 'HTTP 429 Too Many Requests from git.overleaf.com',
      structured: {},
    }));
    const svc = new InteractiveSyncService({
      workspaceRoot: ws,
      now: () => t,
      activeWindowMs: 60_000,
      isGitPaper: async () => true,
      isLocalWorkRefusal: () => false,
      callTool,
    });

    await writeSyncSettings(ws, 'paper', { enabled: true, intervalSec: 15 });
    const res = await svc.syncOne('paper', { manual: true });
    expect(res.state.status).toBe('rate-limited');
    expect(res.state.failures).toBe(1);

    // Within 60s minimum rate-limit backoff: skipped.
    callTool.mockClear();
    t += 30_000;
    await svc.tick();
    expect(callTool).not.toHaveBeenCalled();

    // Past active window without touch: skipped to save Overleaf rate limits.
    t += 60_000;
    await svc.tick();
    expect(callTool).not.toHaveBeenCalled();
  });

  it('supports propose and auto modes and re-triggers when switching strategy', async () => {
    const ws = await tmp();
    const onConflictAsk = vi.fn();
    const onConflictPropose = vi.fn();
    const onConflictAuto = vi.fn();
    const conflictText = 'CONFLICT in sections/intro.tex lines 4-6';
    const svc = new InteractiveSyncService({
      workspaceRoot: ws,
      isGitPaper: async () => true,
      isLocalWorkRefusal: () => false,
      onConflictAsk,
      onConflictPropose,
      onConflictAuto,
      callTool: async () => ({
        isError: false,
        text: conflictText,
        structured: { action: 'conflict' },
      }),
    });

    await writeSyncSettings(ws, 'paper', {
      enabled: true,
      intervalSec: 15,
      conflictMode: 'propose',
    });
    const proposed = await svc.syncOne('paper', { manual: true });
    expect(proposed.state.status).toBe('conflict');
    expect(onConflictPropose).toHaveBeenCalledTimes(1);
    expect(onConflictPropose).toHaveBeenCalledWith('paper', conflictText);
    expect(onConflictAsk).not.toHaveBeenCalled();
    expect(onConflictAuto).not.toHaveBeenCalled();

    // Switching to auto mode resets dedupe key and invokes auto handler once.
    await svc.setSettings('paper', { conflictMode: 'auto' });
    await svc.syncOne('paper', { manual: true });
    expect(onConflictAuto).toHaveBeenCalledTimes(1);
    expect(onConflictAuto).toHaveBeenCalledWith('paper', conflictText);

    // Repeating same conflict in same mode stays deduped.
    await svc.syncOne('paper', { manual: true });
    expect(onConflictAuto).toHaveBeenCalledTimes(1);
  });

  it('skips local projects', async () => {
    const ws = await tmp();
    const callTool = vi.fn();
    const svc = new InteractiveSyncService({
      workspaceRoot: ws,
      isGitPaper: async () => false,
      isLocalWorkRefusal: () => false,
      callTool,
    });
    const res = await svc.syncOne('local-paper', { manual: true });
    expect(res.state.status).toBe('off');
    expect(callTool).not.toHaveBeenCalled();
  });
});
