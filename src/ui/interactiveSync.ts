import { createHash } from 'node:crypto';
import {
  DEFAULT_SYNC_SETTINGS,
  readSyncSettings,
  writeSyncSettings,
  type SyncSettings,
} from '../lib/syncMode.js';
import type { ToolAnswer } from './daemonClient.js';

export type InteractiveSyncStatus =
  | 'off'
  | 'idle'
  | 'syncing'
  | 'conflict'
  | 'error'
  | 'rate-limited';

export interface SyncPaperState {
  status: InteractiveSyncStatus;
  lastCheckedAt?: string;
  lastSyncedAt?: string;
  lastAction?: string;
  conflictText?: string;
  conflictAt?: string;
  error?: string;
  pausedByConflict: boolean;
  /** Number of consecutive errors / rate-limit responses (drives backoff). */
  failures: number;
}

export interface SyncSnapshot {
  settings: SyncSettings;
  state: SyncPaperState;
}

export interface InteractiveSyncDeps {
  workspaceRoot: string;
  /** Call a tool on the shared MCP backend (`project_sync`). */
  callTool: (tool: string, args: Record<string, unknown>) => Promise<ToolAnswer>;
  /** Return whether the error text means local work blocked the pull/rebase. */
  isLocalWorkRefusal: (text: string) => boolean;
  /** Called whenever a clean pull/clone/rebase updated the working tree. */
  onUpdated?: (paper: string, action: string, autoCompile: boolean) => void | Promise<void>;
  /** Called when `conflictMode === 'ask'` encounters a new conflict (deduped per mode+conflict). */
  onConflictAsk?: (paper: string, conflictText: string) => void | Promise<void>;
  /** Called when `conflictMode === 'propose'` encounters a new conflict (deduped per mode+conflict). */
  onConflictPropose?: (paper: string, conflictText: string) => void | Promise<void>;
  /** Called when `conflictMode === 'auto'` encounters a new conflict (deduped per mode+conflict). */
  onConflictAuto?: (paper: string, conflictText: string) => void | Promise<void>;
  /** Whether a paper is a git project eligible for remote sync. */
  isGitPaper: (paper: string) => Promise<boolean>;
  /** How often the background scheduler wakes up to check due papers. Defaults to 5 s. */
  tickMs?: number;
  /** How long a touched paper remains eligible for background polling. Defaults to 5 min. */
  activeWindowMs?: number;
  /** Injectable clock for tests. */
  now?: () => number;
}

interface InternalEntry {
  settings?: SyncSettings;
  state: SyncPaperState;
  lastTouchedAt: number;
  nextDueAt: number;
  inflight: boolean;
  askedConflictKey?: string;
}

const DEFAULT_TICK_MS = 5_000;
const DEFAULT_ACTIVE_WINDOW_MS = 5 * 60_000;
const MAX_BACKOFF_MS = 5 * 60_000;
const RATE_LIMIT_MIN_BACKOFF_MS = 60_000;
const MAX_CONFLICT_TEXT = 4_000;

function emptyState(enabled: boolean): SyncPaperState {
  return {
    status: enabled ? 'idle' : 'off',
    pausedByConflict: false,
    failures: 0,
  };
}

function conflictDigest(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/**
 * Background Git auto-sync manager for the UI's Interactive Sync Mode.
 *
 * Only polls papers that have both `enabled: true` AND were recently active (touched by an open
 * browser tab), keeping Overleaf.com rate limits quiet for idle papers. Clean updates merge
 * non-conflicting lines via `project_sync` (`mode: 'rebase'` when diverged); same-line conflicts
 * pause cleanly (`pause` mode) or ask once in chat (`ask` mode).
 */
export class InteractiveSyncService {
  private readonly entries = new Map<string, InternalEntry>();
  private timer: NodeJS.Timeout | undefined;
  private readonly now: () => number;
  private readonly tickMs: number;
  private readonly activeWindowMs: number;

  constructor(private readonly deps: InteractiveSyncDeps) {
    this.now = deps.now ?? Date.now;
    this.tickMs = deps.tickMs ?? DEFAULT_TICK_MS;
    this.activeWindowMs = deps.activeWindowMs ?? DEFAULT_ACTIVE_WINDOW_MS;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.tickMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /** Record that a browser tab currently has `paper` open (keeps background polling alive). */
  touch(paper: string): void {
    const entry = this.ensureEntry(paper);
    entry.lastTouchedAt = this.now();
  }

  /** Fast in-memory summary for `GET /api/state` (never blocks on disk or git). */
  summary(paper: string): { enabled: boolean; status: InteractiveSyncStatus } | undefined {
    const entry = this.entries.get(paper);
    if (!entry?.settings) return undefined;
    return { enabled: entry.settings.enabled, status: entry.state.status };
  }

  async get(paper: string): Promise<SyncSnapshot> {
    this.touch(paper);
    const entry = this.ensureEntry(paper);
    const settings = await readSyncSettings(this.deps.workspaceRoot, paper);
    entry.settings = settings;
    if (entry.state.status !== 'syncing' && entry.state.status !== 'conflict') {
      if (!settings.enabled) entry.state.status = 'off';
      else if (entry.state.status === 'off') entry.state.status = 'idle';
    }
    return { settings: { ...settings }, state: { ...entry.state } };
  }

  async setSettings(paper: string, patch: Partial<SyncSettings>): Promise<SyncSnapshot> {
    this.touch(paper);
    const prev = await readSyncSettings(this.deps.workspaceRoot, paper);
    const next = await writeSyncSettings(this.deps.workspaceRoot, paper, patch);
    const entry = this.ensureEntry(paper);
    entry.settings = next;
    if (!next.enabled) {
      if (entry.state.status !== 'syncing') entry.state.status = 'off';
      entry.state.pausedByConflict = false;
      entry.nextDueAt = 0;
    } else {
      const modeChanged = prev.conflictMode !== next.conflictMode;
      const reEnabled = !prev.enabled && next.enabled;
      if (modeChanged || reEnabled) {
        entry.state.pausedByConflict = false;
        entry.state.failures = 0;
        entry.askedConflictKey = undefined;
      }
      if (entry.state.status === 'off' || modeChanged || reEnabled) {
        entry.state.status = 'idle';
      }
      entry.nextDueAt = this.now() + next.intervalSec * 1000;
      if (reEnabled) {
        void this.syncOne(paper, { manual: false });
      }
    }
    return { settings: { ...next }, state: { ...entry.state } };
  }

  dismiss(paper: string): SyncSnapshot | undefined {
    const entry = this.entries.get(paper);
    if (!entry) return undefined;
    const settings = entry.settings ?? { ...DEFAULT_SYNC_SETTINGS };
    entry.state.pausedByConflict = false;
    entry.state.conflictText = undefined;
    entry.state.conflictAt = undefined;
    entry.state.error = undefined;
    entry.state.failures = 0;
    entry.askedConflictKey = undefined;
    if (entry.state.status !== 'syncing') {
      entry.state.status = settings.enabled ? 'idle' : 'off';
    }
    entry.nextDueAt = this.now() + settings.intervalSec * 1000;
    return { settings: { ...settings }, state: { ...entry.state } };
  }

  /** Run a sync check for every active, enabled paper that is due. */
  async tick(): Promise<void> {
    const t = this.now();
    const due: string[] = [];
    for (const [paper, entry] of this.entries) {
      if (entry.inflight) continue;
      if (t - entry.lastTouchedAt > this.activeWindowMs) continue;
      if (!entry.settings?.enabled) continue;
      if (entry.state.pausedByConflict) continue;
      if (t < entry.nextDueAt) continue;
      due.push(paper);
    }
    await Promise.all(due.map((paper) => this.syncOne(paper, { manual: false })));
  }

  async syncOne(paper: string, opts: { manual: boolean }): Promise<SyncSnapshot> {
    const entry = this.ensureEntry(paper);
    if (opts.manual) this.touch(paper);
    const settings = entry.settings ?? (await readSyncSettings(this.deps.workspaceRoot, paper));
    entry.settings = settings;

    if (entry.inflight) {
      return { settings: { ...settings }, state: { ...entry.state } };
    }
    if (!opts.manual && (!settings.enabled || entry.state.pausedByConflict)) {
      return { settings: { ...settings }, state: { ...entry.state } };
    }

    const isGit = await this.deps.isGitPaper(paper);
    if (!isGit) {
      entry.state.status = 'off';
      return { settings: { ...settings }, state: { ...entry.state } };
    }

    entry.inflight = true;
    entry.state.status = 'syncing';
    entry.state.error = undefined;
    try {
      let r = await this.deps.callTool('project_sync', { project: paper });
      if (!r.isError && r.structured?.action === 'diverged') {
        r = await this.deps.callTool('project_sync', { project: paper, mode: 'rebase' });
      }
      const checkedAt = new Date(this.now()).toISOString();
      entry.state.lastCheckedAt = checkedAt;
      const action = typeof r.structured?.action === 'string' ? r.structured.action : null;

      if (r.isError && !this.deps.isLocalWorkRefusal(r.text)) {
        const msg = r.text || 'Could not sync with Overleaf right now. Please try again.';
        const rateLimited = /429|rate.?limit|too many requests/i.test(msg);
        entry.state.failures += 1;
        entry.state.status = rateLimited ? 'rate-limited' : 'error';
        entry.state.lastAction = 'error';
        entry.state.error = (
          rateLimited
            ? 'Overleaf asked us to slow down temporarily. Auto-sync will retry shortly.'
            : msg
        ).slice(0, MAX_CONFLICT_TEXT);
        const baseBackoff = Math.min(
          MAX_BACKOFF_MS,
          settings.intervalSec * 1000 * 2 ** Math.min(entry.state.failures, 4),
        );
        entry.nextDueAt = this.now() + (rateLimited ? Math.max(RATE_LIMIT_MIN_BACKOFF_MS, baseBackoff) : baseBackoff);
        return { settings: { ...settings }, state: { ...entry.state } };
      }

      if (r.isError || action === 'conflict' || action === 'diverged') {
        const detail = (
          r.text || 'Someone else edited the same lines. Review the changes before continuing.'
        ).slice(0, MAX_CONFLICT_TEXT);
        const modeKey = `${settings.conflictMode}:${conflictDigest(detail)}`;
        entry.state.status = 'conflict';
        entry.state.lastAction = action ?? 'conflict';
        entry.state.conflictText = detail;
        entry.state.conflictAt = checkedAt;
        entry.state.pausedByConflict = true;
        entry.state.failures = 0;
        entry.nextDueAt = this.now() + settings.intervalSec * 1000;
        const handler =
          settings.conflictMode === 'ask'
            ? this.deps.onConflictAsk
            : settings.conflictMode === 'propose'
              ? this.deps.onConflictPropose
              : settings.conflictMode === 'auto'
                ? this.deps.onConflictAuto
                : undefined;
        if (handler && entry.askedConflictKey !== modeKey) {
          entry.askedConflictKey = modeKey;
          try {
            await handler(paper, detail);
          } catch {
            // Keep conflict state visible even if chat dispatch fails.
          }
        }
        return { settings: { ...settings }, state: { ...entry.state } };
      }

      // Clean result: up-to-date, pulled, cloned, or rebased.
      entry.state.status = settings.enabled ? 'idle' : 'off';
      entry.state.lastAction = action ?? 'up-to-date';
      entry.state.pausedByConflict = false;
      entry.state.conflictText = undefined;
      entry.state.conflictAt = undefined;
      entry.state.error = undefined;
      entry.state.failures = 0;
      entry.askedConflictKey = undefined;
      entry.nextDueAt = this.now() + settings.intervalSec * 1000;

      if (action === 'pulled' || action === 'cloned' || action === 'rebased') {
        entry.state.lastSyncedAt = checkedAt;
        if (this.deps.onUpdated) {
          try {
            await this.deps.onUpdated(paper, action, settings.autoCompile);
          } catch {
            // Surface update even if optional post-hook fails.
          }
        }
      }
      return { settings: { ...settings }, state: { ...entry.state } };
    } catch (err) {
      const msg = (err as Error).message || 'Could not sync with Overleaf right now. Please try again.';
      const rateLimited = /429|rate.?limit|too many requests/i.test(msg);
      entry.state.failures += 1;
      entry.state.status = rateLimited ? 'rate-limited' : 'error';
      entry.state.lastAction = 'error';
      entry.state.error = (
        rateLimited
          ? 'Overleaf asked us to slow down temporarily. Auto-sync will retry shortly.'
          : msg
      ).slice(0, MAX_CONFLICT_TEXT);
      const baseBackoff = Math.min(
        MAX_BACKOFF_MS,
        settings.intervalSec * 1000 * 2 ** Math.min(entry.state.failures, 4),
      );
      entry.nextDueAt = this.now() + (rateLimited ? Math.max(RATE_LIMIT_MIN_BACKOFF_MS, baseBackoff) : baseBackoff);
      return { settings: { ...settings }, state: { ...entry.state } };
    } finally {
      entry.inflight = false;
    }
  }

  private ensureEntry(paper: string): InternalEntry {
    let entry = this.entries.get(paper);
    if (!entry) {
      entry = {
        state: emptyState(false),
        lastTouchedAt: 0,
        nextDueAt: 0,
        inflight: false,
      };
      this.entries.set(paper, entry);
    }
    return entry;
  }
}
