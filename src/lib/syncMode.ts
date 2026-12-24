import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { syncModePath } from './sessionPaths.js';

/**
 * Per-paper settings for Interactive Sync Mode (background Git auto-sync against Overleaf / any
 * Git remote). Stored in `<workspace>/.sessions/<projectId>/sync-mode.json`, beside the clones so
 * it can never be committed or mistaken for project content.
 */
export type SyncConflictMode = 'pause' | 'ask' | 'propose' | 'auto';

export const SYNC_CONFLICT_MODES: readonly SyncConflictMode[] = ['pause', 'ask', 'propose', 'auto'];

/** Conflict modes actively implemented in Phase 1 (`propose` and `auto` are reserved for Phase 2). */
export const PHASE1_CONFLICT_MODES: readonly SyncConflictMode[] = ['pause', 'ask'];

export interface SyncSettings {
  enabled: boolean;
  intervalSec: number;
  conflictMode: SyncConflictMode;
  autoCompile: boolean;
}

export const MIN_SYNC_INTERVAL_SEC = 15;
export const MAX_SYNC_INTERVAL_SEC = 300;
export const DEFAULT_SYNC_INTERVAL_SEC = 30;

export const DEFAULT_SYNC_SETTINGS: Readonly<SyncSettings> = Object.freeze({
  enabled: false,
  intervalSec: DEFAULT_SYNC_INTERVAL_SEC,
  conflictMode: 'pause',
  autoCompile: false,
});

export function normalizeSyncInterval(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_SYNC_INTERVAL_SEC;
  return Math.max(MIN_SYNC_INTERVAL_SEC, Math.min(MAX_SYNC_INTERVAL_SEC, Math.round(n)));
}

export function isSyncConflictMode(raw: unknown): raw is SyncConflictMode {
  return typeof raw === 'string' && SYNC_CONFLICT_MODES.includes(raw as SyncConflictMode);
}

/** Validate and normalize a raw settings object (missing/invalid fields fall back to defaults). */
export function parseSyncSettings(raw: unknown): SyncSettings {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ...DEFAULT_SYNC_SETTINGS };
  }
  const obj = raw as Record<string, unknown>;
  const conflictMode = isSyncConflictMode(obj.conflictMode)
    ? obj.conflictMode
    : DEFAULT_SYNC_SETTINGS.conflictMode;
  return {
    enabled: obj.enabled === true,
    intervalSec: normalizeSyncInterval(obj.intervalSec),
    conflictMode,
    autoCompile: obj.autoCompile === true,
  };
}

/** Read a project's stored sync settings. Returns defaults when absent or unreadable. */
export async function readSyncSettings(
  workspaceRoot: string,
  projectId: string,
): Promise<SyncSettings> {
  try {
    const text = await readFile(syncModePath(workspaceRoot, projectId), 'utf8');
    return parseSyncSettings(JSON.parse(text));
  } catch {
    return { ...DEFAULT_SYNC_SETTINGS };
  }
}

/** Merge and atomically write a project's sync settings. */
export async function writeSyncSettings(
  workspaceRoot: string,
  projectId: string,
  patch: Partial<SyncSettings>,
): Promise<SyncSettings> {
  const current = await readSyncSettings(workspaceRoot, projectId);
  const next: SyncSettings = {
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled,
    intervalSec:
      patch.intervalSec !== undefined
        ? normalizeSyncInterval(patch.intervalSec)
        : current.intervalSec,
    conflictMode:
      patch.conflictMode !== undefined && isSyncConflictMode(patch.conflictMode)
        ? patch.conflictMode
        : current.conflictMode,
    autoCompile: patch.autoCompile !== undefined ? Boolean(patch.autoCompile) : current.autoCompile,
  };
  const file = syncModePath(workspaceRoot, projectId);
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  await rename(tmp, file);
  return next;
}
