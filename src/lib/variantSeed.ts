/**
 * Starting an overlay compile from the main build's converged state instead of from nothing.
 *
 * A variant's `out/` begins empty, so latexmk had to converge the whole document for each what-if:
 * on a 24-page paper four engine passes and three BibTeX runs for a one-word overlay, where the main
 * build needs one pass for the same edit. The main build's auxiliary files and latexmk's own state
 * file (`.fdb_latexmk`: the checksum of every file each rule read) are copied into `out/` before the
 * first run, and latexmk then does what it does for any incremental build — reruns exactly the rules
 * whose inputs changed. An overlay of the `.bib` still runs BibTeX; one that moves a label still
 * runs the engine again.
 *
 * **What is never copied: the PDF, the `.log` and the `.fls`** (nor SyncTeX data). They describe the
 * main build, and the variant's readers — `render_pages`, `overlayFilesNeverRead`, the stale-build
 * checks — must find either this build's or none. The missing PDF also makes latexmk run the engine
 * at least once.
 *
 * **The seed is an optimisation and never an answer.** State inherited from the main build can fail a
 * run the overlay itself would not (an `.aux` using a macro of a package the overlay removed, an
 * `.aux` cut short by a killed run), so `compile` discards `out/` and builds cold whenever a build
 * that started warm fails ({@link discardVariantOut}): an error reported for an overlay always comes
 * from a clean build. Anything unexpected here means "start cold", never a failed compile.
 */
import path from 'node:path';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, readdir, rm, writeFile } from 'node:fs/promises';
import { buildDir, mkdirUnderBuildRoot } from '../services/compiler.js';
import type { Engine } from '../services/compiler.js';
import type { VariantPaths } from './variants.js';
import { toPosix } from './paths.js';

/** Files one seed may copy; a main build holding more starts its variants cold. */
export const MAX_SEED_FILES = 2000;
/** Bytes one seed may copy, the state file included. */
export const MAX_SEED_BYTES = 64 * 1024 * 1024;

/** The root job's outputs that describe the main build itself, by extension: never copied. */
const NEVER_SEEDED = new Set([
  '.pdf',
  '.xdv',
  '.dvi',
  '.ps',
  '.log',
  '.fls',
  '.synctex',
  '.gz',
  // Copied last, rewritten for the variant's directory (see seedVariantOut).
  '.fdb_latexmk',
]);

/** What else lives at the top of a project's build dir and is no build output. */
const NOT_BUILD_OUTPUT = new Set(['variants', 'render']);

/** The root's job name, as latexmk derives it. */
function jobName(rootFile: string): string {
  return path.basename(rootFile).replace(/\.tex$/, '');
}

/** A regular file's bytes, never through a link; throws when it is anything else or over `max`. */
async function readRegular(file: string, max: number): Promise<Buffer> {
  const handle = await open(
    file,
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
  );
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size > max) throw new Error('not a seedable file');
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/**
 * latexmk's state file moved from one output directory to another, or `undefined` when it cannot
 * stand for this build: it holds no rule for `engine` (another engine, or no finished run), or it
 * never names `from` the way the server passes it, so its paths could not be moved. Both spellings
 * of a directory are tried, since latexmk writes `/` on Windows too. Pure; `text` and the directories
 * are compared as latin1 so a byte that is no UTF-8 passes through unchanged.
 */
export function relocateFdb(
  text: string,
  from: string,
  to: string,
  engine: Engine,
): string | undefined {
  if (!text.split('\n').some((line) => line.startsWith(`["${engine}"]`))) return undefined;
  const latin1 = (s: string): string => Buffer.from(s, 'utf8').toString('latin1');
  let out = text;
  let moved = false;
  for (const [a, b] of new Map([
    [latin1(from + path.sep), latin1(to + path.sep)],
    [latin1(`${toPosix(from)}/`), latin1(`${toPosix(to)}/`)],
  ])) {
    const parts = out.split(a);
    if (parts.length > 1) moved = true;
    out = parts.join(b);
  }
  return moved ? out : undefined;
}

/** Collect what to copy: the root job's files at the top, and `\include`d `.aux` files below it. */
async function seedFiles(main: string, job: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (rel: string): Promise<void> => {
    for (const e of await readdir(path.join(main, rel), { withFileTypes: true })) {
      const child = path.join(rel, e.name);
      // A dirent names the entry itself, so a link is neither a directory nor a file here.
      if (e.isDirectory()) {
        if (rel !== '' || !NOT_BUILD_OUTPUT.has(e.name)) await walk(child);
      } else if (e.isFile()) {
        const wanted =
          rel === ''
            ? e.name.startsWith(`${job}.`) && !NEVER_SEEDED.has(path.extname(e.name))
            : path.extname(e.name) === '.aux';
        if (wanted) out.push(child);
      }
      if (out.length > MAX_SEED_FILES) throw new Error('too many files to seed');
    }
  };
  await walk('');
  return out;
}

/**
 * Give a variant's `out/` the state its build can start from, and say whether it has any: `true`
 * when it now starts warm — seeded from the main build of the same root, or holding its own earlier
 * run — and `false` when it starts from nothing. Never throws: a failed seed is undone and answers
 * `false`.
 *
 * For latexmk only (tectonic writes none of these files). The caller holds the project lock, as
 * `compile` does, so the main build is not being rewritten, and has judged the build root
 * (`stageVariant`).
 */
export async function seedVariantOut(opts: {
  projectDir: string;
  paths: VariantPaths;
  rootFile: string;
  engine: Engine;
  maxBytes?: number;
}): Promise<boolean> {
  const { paths, engine } = opts;
  const job = jobName(opts.rootFile);
  const stateFile = `${job}.fdb_latexmk`;
  try {
    // The variant's own run is nearer to what it is about to build than the main build is. Any
    // trace of one counts: a killed run may have left an .aux and no state file.
    const own = await readdir(paths.out);
    if (own.some((name) => name === stateFile || name === `${job}.aux`)) return true;
  } catch {
    return false;
  }
  try {
    const main = buildDir(opts.projectDir);
    if (!(await lstat(main)).isDirectory()) return false;
    let budget = opts.maxBytes ?? MAX_SEED_BYTES;
    const state = await readRegular(path.join(main, stateFile), budget);
    budget -= state.length;
    const moved = relocateFdb(state.toString('latin1'), main, paths.out, engine);
    if (moved === undefined) return false;
    for (const rel of await seedFiles(main, job)) {
      const bytes = await readRegular(path.join(main, rel), budget);
      budget -= bytes.length;
      const dest = path.join(paths.out, rel);
      if (path.dirname(rel) !== '.') await mkdirUnderBuildRoot(path.dirname(dest));
      await writeFile(dest, bytes, { flag: 'wx', mode: 0o600 });
    }
    // Last: without it latexmk trusts nothing it finds, so a seed cut short is only a slower build.
    await writeFile(path.join(paths.out, stateFile), moved, {
      flag: 'wx',
      mode: 0o600,
      encoding: 'latin1',
    });
    return true;
  } catch {
    await discardVariantOut(paths);
    return false;
  }
}

/**
 * Empty a variant's `out/` so its next run starts from nothing. `false` when it could not be (a
 * viewer holding the variant's earlier PDF open on Windows): the caller then keeps what it has.
 */
export async function discardVariantOut(paths: VariantPaths): Promise<boolean> {
  try {
    await rm(paths.out, { recursive: true, force: true });
    await mkdirUnderBuildRoot(paths.out);
    return true;
  } catch {
    return false;
  }
}
