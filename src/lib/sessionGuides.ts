import { readdir, stat } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadWritingGuide, loadExtraWritingGuide, composeWritingGuide } from './writingGuide.js';
import { loadConcurrencyGuide } from './concurrencyGuide.js';
import { loadSkills, type Skill } from './skills.js';

/** What one MCP session is served: its `instructions` text and its prompts. */
export interface SessionGuides {
  writingGuide: string | undefined;
  /** Whether `writingGuide` includes the configured extra guide. */
  writingGuideHasExtra: boolean;
  /** Whether the configured extra guide (`WEB_LATEX_MCP_WRITING_GUIDE_EXTRA`) was read. */
  extraWritingGuideLoaded: boolean;
  concurrencyGuide: string | undefined;
  skills: Skill[];
}

const LIB_DIR = dirname(fileURLToPath(import.meta.url));
const BUNDLED_WRITING_GUIDE_PATH = resolve(LIB_DIR, '../../docs/writing-guide.md');
const BUNDLED_CONCURRENCY_GUIDE_PATH = resolve(LIB_DIR, '../../docs/CONCURRENCY.md');
const BUNDLED_SKILLS_DIR = resolve(LIB_DIR, '../../.claude/skills');

const MAX_CACHE_ENTRIES = 16;

interface GuidePaths {
  writingGuidePath: string;
  extraWritingGuidePath: string | undefined;
  concurrencyGuidePath: string;
  skillsDir: string;
}

interface CacheEntry {
  signature: string;
  guides: SessionGuides;
}

const guidesCache = new Map<string, CacheEntry>();

function formatStat(s: BigIntStats): string {
  return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
}

function resolveGuidePaths(
  env: NodeJS.ProcessEnv,
  extraWritingGuidePath: string | undefined,
): GuidePaths {
  const writingOverride = env.WEB_LATEX_MCP_WRITING_GUIDE?.trim();
  const concurrencyOverride = env.WEB_LATEX_MCP_CONCURRENCY_GUIDE?.trim();
  const skillsOverride = env.WEB_LATEX_MCP_SKILLS_DIR?.trim();
  return {
    writingGuidePath: writingOverride ? resolve(writingOverride) : BUNDLED_WRITING_GUIDE_PATH,
    extraWritingGuidePath: extraWritingGuidePath ? resolve(extraWritingGuidePath) : undefined,
    concurrencyGuidePath: concurrencyOverride
      ? resolve(concurrencyOverride)
      : BUNDLED_CONCURRENCY_GUIDE_PATH,
    skillsDir: skillsOverride ? resolve(skillsOverride) : BUNDLED_SKILLS_DIR,
  };
}

/**
 * Stat every file and directory contributing to `SessionGuides`. Returns `null` on any stat or
 * readdir error (other than `ENOENT` for a subdirectory's missing `SKILL.md`, which `loadSkills`
 * treats as a non-skill directory) so the caller falls back to reloading normally without caching.
 */
async function computeSignature(paths: GuidePaths): Promise<string | null> {
  try {
    const [writingStat, extraStat, concurrencyStat, skillsDirStat, entries] = await Promise.all([
      stat(paths.writingGuidePath, { bigint: true }),
      paths.extraWritingGuidePath
        ? stat(paths.extraWritingGuidePath, { bigint: true })
        : Promise.resolve(undefined),
      stat(paths.concurrencyGuidePath, { bigint: true }),
      stat(paths.skillsDir, { bigint: true }),
      readdir(paths.skillsDir, { withFileTypes: true }),
    ]);

    const skillDirs = entries
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();

    const skillStats = await Promise.all(
      skillDirs.map(async (entry) => {
        const file = join(paths.skillsDir, entry, 'SKILL.md');
        try {
          const s = await stat(file, { bigint: true });
          return `${entry}=${formatStat(s)}`;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') return `${entry}=missing`;
          throw err;
        }
      }),
    );

    return [
      `w:${formatStat(writingStat)}`,
      `e:${extraStat ? formatStat(extraStat) : 'none'}`,
      `c:${formatStat(concurrencyStat)}`,
      `sd:${formatStat(skillsDirStat)}`,
      `s:${JSON.stringify(skillStats)}`,
    ].join('\0');
  } catch {
    return null;
  }
}

function cloneGuides(guides: SessionGuides): SessionGuides {
  return { ...guides, skills: guides.skills.map((s) => ({ ...s })) };
}

/**
 * Read the guides and skills one MCP session is built with. stdio reads them once, at start; the
 * daemon calls this for every new session and `server/discover` probe
 * (docs/design/shared-server.md §7.3). Results are cached by exact file/dir stat (`ino`, `size`,
 * `mtimeNs`, `ctimeNs`), so unchanged guides are not re-read while edits (e.g. from
 * `add_writing_convention`) take effect on the very next session without restarting the daemon.
 * Any stat error bypasses the cache and reloads normally.
 */
export async function loadSessionGuides(
  env: NodeJS.ProcessEnv,
  extraWritingGuidePath: string | undefined,
): Promise<SessionGuides> {
  const paths = resolveGuidePaths(env, extraWritingGuidePath);
  const pathKey = JSON.stringify([
    paths.writingGuidePath,
    paths.extraWritingGuidePath ?? null,
    paths.concurrencyGuidePath,
    paths.skillsDir,
  ]);

  const signature = await computeSignature(paths);
  if (signature !== null) {
    const cached = guidesCache.get(pathKey);
    if (cached && cached.signature === signature) return cloneGuides(cached.guides);
  } else {
    guidesCache.delete(pathKey);
  }

  const [base, extra, concurrencyGuide, skills] = await Promise.all([
    loadWritingGuide(env),
    loadExtraWritingGuide(extraWritingGuidePath),
    loadConcurrencyGuide(env),
    loadSkills(env),
  ]);
  const { text, hasExtra } = composeWritingGuide(base, extra);
  const guides: SessionGuides = {
    writingGuide: text,
    writingGuideHasExtra: hasExtra,
    extraWritingGuideLoaded: extra !== undefined,
    concurrencyGuide,
    skills,
  };

  if (signature !== null) {
    // Only cache when the on-disk state stayed unchanged throughout the read.
    const signatureAfter = await computeSignature(paths);
    if (signatureAfter === signature) {
      if (guidesCache.has(pathKey)) guidesCache.delete(pathKey);
      guidesCache.set(pathKey, { signature, guides });
      if (guidesCache.size > MAX_CACHE_ENTRIES) {
        const oldest = guidesCache.keys().next().value;
        if (oldest !== undefined) guidesCache.delete(oldest);
      }
    }
  }

  return cloneGuides(guides);
}
