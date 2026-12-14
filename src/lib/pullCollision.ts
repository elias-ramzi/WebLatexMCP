/**
 * What a refused fast-forward collides over, file by file (`project_sync`'s pull refusal,
 * `LocalChangesOverwriteError`).
 *
 * The bare refusal names the file and the exits (`commit` + `push`, or `discard`), but not what
 * a user deciding between them needs to know: which lines the uncommitted edit changes, which
 * lines the incoming commits change, whether the two meet, and whose edit it is. A session that
 * read only the refusal had to run `status` and two `diff`s to find that a push would have
 * merged cleanly. This module adds those facts, in the committed file's own line numbers (HEAD),
 * the one numbering both sides share.
 *
 * The overlap verdict is a forecast, worded as one ("should"): `push`'s rebase is what decides.
 * Changes that touch or adjoin count as meeting, as git's merge treats adjacent hunks as a
 * conflict. A file whose diff has no hunks (binary, or a mode-only change) gets no line facts.
 */

import type { GitService } from '../services/gitService.js';
import { LocalChangesOverwriteError } from '../services/gitService.js';
import type { ShadowStore } from '../services/shadowStore.js';
import type { SessionRegistry } from '../services/sessionRegistry.js';
import { foldCase } from './caseFold.js';
import { REFUSAL_PATH_CAP } from './peerAttribution.js';

/** A run of HEAD's lines a diff changes: `start..end`, or an insertion after `after`. */
export type LineRange = { start: number; end: number } | { after: number };

/** Both sides of one colliding file, in HEAD's line numbers. */
export interface FileCollision {
  path: string;
  local: LineRange[];
  incoming: LineRange[];
  localAdded: number;
  localRemoved: number;
  incomingAdded: number;
  incomingRemoved: number;
  /** `'session'`: this session's shadow lists it; `'nobody'`: no open session does; else unknown. */
  owner: 'session' | 'nobody' | 'unknown';
}

/** How many ranges of one side are named before "and N more places". */
export const COLLISION_RANGE_CAP = 5;

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

/**
 * The HEAD-side ranges and line counts of a `--unified=0` patch of ONE file. Header lines
 * (`diff --git`, `---`, `+++`) never match `@@ -`, and with zero context every hunk line is a
 * change, so counts come from the headers alone.
 */
export function parseZeroContextPatch(patch: string): {
  ranges: LineRange[];
  added: number;
  removed: number;
} {
  const ranges: LineRange[] = [];
  let added = 0;
  let removed = 0;
  for (const line of patch.split('\n')) {
    const m = HUNK_HEADER.exec(line);
    if (!m) continue;
    const start = Number(m[1]);
    const oldCount = m[2] === undefined ? 1 : Number(m[2]);
    const newCount = m[3] === undefined ? 1 : Number(m[3]);
    removed += oldCount;
    added += newCount;
    // An old count of 0 is a pure insertion, and git then gives the line it goes AFTER.
    ranges.push(oldCount === 0 ? { after: start } : { start, end: start + oldCount - 1 });
  }
  return { ranges, added, removed };
}

/** The span a range occupies for the overlap test; an insertion sits between two lines. */
function span(r: LineRange): [number, number] {
  return 'after' in r ? [r.after + 0.5, r.after + 0.5] : [r.start, r.end];
}

/**
 * True when some range of `a` touches or adjoins some range of `b` (lines 13 and 14 meet; 13 and
 * 15, with line 14 unchanged between them, do not). An insertion after line n meets a change of
 * line n or n + 1.
 */
export function rangesMeet(a: LineRange[], b: LineRange[]): boolean {
  for (const ra of a) {
    const [as, ae] = span(ra);
    for (const rb of b) {
      const [bs, be] = span(rb);
      if (as <= be + 1 && bs <= ae + 1) return true;
    }
  }
  return false;
}

function rangeText(r: LineRange): string {
  if ('after' in r) return r.after === 0 ? 'at the top' : `after line ${r.after}`;
  return r.start === r.end ? `line ${r.start}` : `lines ${r.start}–${r.end}`;
}

/** "line 13, lines 40–44 and after line 90", cut at {@link COLLISION_RANGE_CAP}. */
export function describeRanges(ranges: LineRange[]): string {
  const shown = ranges.slice(0, COLLISION_RANGE_CAP).map(rangeText);
  const more = ranges.length - shown.length;
  if (more > 0) shown.push(`${more} more place${more === 1 ? '' : 's'}`);
  if (shown.length === 1) return shown[0]!;
  return `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]!}`;
}

/**
 * One paragraph per colliding file, then the forecast for all of them. Files without line facts
 * on either side are left out; `''` when none has any.
 */
export function renderCollisions(files: FileCollision[], upstream: string): string {
  const described = files.filter((f) => f.local.length > 0 && f.incoming.length > 0);
  if (described.length === 0) return '';
  const lines: string[] = [];
  let anyMeet = false;
  for (const f of described) {
    const meet = rangesMeet(f.local, f.incoming);
    anyMeet ||= meet;
    const owner =
      f.owner === 'session'
        ? ' This session made the uncommitted edit.'
        : f.owner === 'nobody'
          ? ' No open session recorded the uncommitted edit: a session that has ended left it, or it was made outside the server.'
          : '';
    const verdict = meet
      ? 'Both sides change the same or adjacent lines, so a `push` after committing it will stop with a conflict showing both versions.'
      : 'The two touch different lines, so committing it and running `push` should apply both without a conflict.';
    lines.push(
      `${f.path}: the uncommitted edit changes ${describeRanges(f.local)} ` +
        `(+${f.localAdded} −${f.localRemoved}); the incoming commits change ` +
        `${describeRanges(f.incoming)} (+${f.incomingAdded} −${f.incomingRemoved}). ${verdict}${owner}`,
    );
  }
  const ref = JSON.stringify(`HEAD..${upstream}`);
  const see =
    described.length === 1
      ? `See the edit with \`diff\`, \`path: ${JSON.stringify(described[0]!.path)}\`, and the incoming change with \`diff\`, \`ref: ${ref}\`.`
      : `See each edit with \`diff\` and \`path\`, and the incoming changes with \`diff\`, \`ref: ${ref}\`.`;
  const head = anyMeet
    ? 'What each side changes (line numbers of the committed file):'
    : 'What each side changes (line numbers of the committed file) — nothing overlaps:';
  return `${head}\n${lines.map((l) => `- ${l}`).join('\n')}\n${see}`;
}

/** What {@link describePullCollision} reads: the clone, this session's shadow, the live peers. */
export interface PullCollisionDeps {
  git: Pick<GitService, 'collisionPatches' | 'isCaseInsensitive'>;
  shadows: Pick<ShadowStore, 'changes'>;
  sessions: Pick<SessionRegistry, 'livePeers'>;
}

/**
 * `err` with {@link renderCollisions}' paragraph appended when it is a pull refusal over named,
 * modified files; `err` itself otherwise, and whenever reading the facts fails (they only add to
 * a refusal that is already complete). Untracked collisions have no lines and are left out.
 * Ownership is said only where it is certain: this session's shadow lists the file, or no live
 * peer exists at all. With live peers, `enrichPullRefusal` attributes the file instead. The
 * result stays a `LocalChangesOverwriteError`, so that enrichment still applies to it.
 */
export async function describePullCollision(
  deps: PullCollisionDeps,
  id: string,
  dir: string,
  err: unknown,
): Promise<unknown> {
  if (!(err instanceof LocalChangesOverwriteError) || err.paths.length === 0) return err;
  try {
    const untracked = new Set(err.untrackedPaths);
    const paths = err.paths.filter((p) => !untracked.has(p)).slice(0, REFUSAL_PATH_CAP);
    if (paths.length === 0) return err;
    const fold = (await deps.git.isCaseInsensitive(dir)) ? foldCase : (p: string) => p;
    const mine = new Set((await deps.shadows.changes(id)).map((c) => fold(c.path)));
    const anyPeer = (await deps.sessions.livePeers(id)).length > 0;
    const { upstream, files } = await deps.git.collisionPatches(dir, paths);
    const collisions: FileCollision[] = files.map((f) => {
      const local = parseZeroContextPatch(f.local);
      const incoming = parseZeroContextPatch(f.incoming);
      return {
        path: f.path,
        local: local.ranges,
        incoming: incoming.ranges,
        localAdded: local.added,
        localRemoved: local.removed,
        incomingAdded: incoming.added,
        incomingRemoved: incoming.removed,
        owner: mine.has(fold(f.path)) ? 'session' : anyPeer ? 'unknown' : 'nobody',
      };
    });
    const detail = renderCollisions(collisions, upstream);
    if (!detail) return err;
    const decorated = new LocalChangesOverwriteError(err.paths, { untracked: err.untrackedPaths });
    decorated.message = `${err.message}\n\n${detail}`;
    return decorated;
  } catch {
    return err;
  }
}
