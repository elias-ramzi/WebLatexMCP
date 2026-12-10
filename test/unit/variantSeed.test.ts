import { afterEach, describe, expect, it } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { buildDir, ensureBuildRoot, mkdirUnderBuildRoot } from '../../src/services/compiler.js';
import { toPosix } from '../../src/lib/paths.js';
import { variantPaths } from '../../src/lib/variants.js';
import type { VariantPaths } from '../../src/lib/variants.js';
import { discardVariantOut, relocateFdb, seedVariantOut } from '../../src/lib/variantSeed.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

/** A state file for a build in `dir`, spelled as latexmk spells it on every platform (`/`). */
const fdb = (dir: string, rule = 'pdflatex'): string => {
  const d = toPosix(dir);
  return [
    '# Fdb version 4',
    `["bibtex ${d}/main"] 1.5 "${d}/main.aux" "${d}/main.bbl" "main" 2.5 0`,
    '  "refs.bib" 1.5 70 0123456789abcdef0123456789abcdef ""',
    `["${rule}"] 1.5 "main.tex" "${d}/main.pdf" "main" 2.5 0`,
    '  "main.tex" 1.5 70 0123456789abcdef0123456789abcdef ""',
    '',
  ].join('\n');
};

/** A project with a finished-looking main build, and an empty variant `out/`. */
async function stage(
  files: Record<string, string | Buffer> = {},
): Promise<{ projectDir: string; main: string; paths: VariantPaths }> {
  const projectDir = await mkdtemp(path.join(os.tmpdir(), 'vseed-'));
  const main = buildDir(projectDir);
  cleanups.push(
    () => rm(projectDir, { recursive: true, force: true }),
    () => rm(main, { recursive: true, force: true }),
  );
  await ensureBuildRoot();
  await mkdirUnderBuildRoot(main);
  const all: Record<string, string | Buffer> = {
    'main.aux': 'AUX',
    'main.bbl': 'BBL',
    'main.out': 'OUT',
    'main.pdf': 'MAIN PDF',
    'main.log': 'MAIN LOG',
    'main.fls': 'MAIN FLS',
    'main.synctex.gz': 'SYNC',
    'other.aux': 'ANOTHER ROOT',
    'main.fdb_latexmk': fdb(main),
    ...files,
  };
  for (const [rel, content] of Object.entries(all)) {
    await mkdir(path.dirname(path.join(main, rel)), { recursive: true });
    await writeFile(path.join(main, rel), content);
  }
  const paths = variantPaths(projectDir, 'v0123456789ab');
  await mkdirUnderBuildRoot(paths.out);
  return { projectDir, main, paths };
}

const listOut = async (paths: VariantPaths): Promise<string[]> => (await readdir(paths.out)).sort();

describe('relocateFdb', () => {
  it('moves every path under the old directory and nothing else', () => {
    const to = '/b/main-1/variants/v/out';
    expect(relocateFdb(fdb('/b/main-1'), '/b/main-1', to, 'pdflatex')).toBe(fdb(to));
  });

  it('inserts a directory holding $ patterns literally', () => {
    expect(relocateFdb(fdb('/b/m'), '/b/m', "/b/$&$'x", 'pdflatex')).toBe(fdb("/b/$&$'x"));
  });

  it('refuses a build by another engine, and a state file that never names the directory', () => {
    expect(relocateFdb(fdb('/b/m', 'lualatex'), '/b/m', '/b/v', 'pdflatex')).toBeUndefined();
    expect(relocateFdb(fdb('/b/m', 'lualatex'), '/b/m', '/b/v', 'lualatex')).toBeDefined();
    expect(relocateFdb(fdb('/elsewhere'), '/b/m', '/b/v', 'pdflatex')).toBeUndefined();
  });
});

describe('seedVariantOut', () => {
  it('copies the converged state, and never the main PDF, log, recorder or SyncTeX data', async () => {
    const latin1 = Buffer.from([0x5c, 0xe9, 0xff, 0x0a]);
    const { projectDir, paths } = await stage({
      'chap/c1.aux': latin1,
      'chap/c1.txt': 'no aux',
      'render/page-1.aux': 'not build output',
      'variants/vffffffffffff/out/main.aux': 'another variant',
    });
    expect(
      await seedVariantOut({ projectDir, paths, rootFile: 'paper/main.tex', engine: 'pdflatex' }),
    ).toBe(true);
    expect(await listOut(paths)).toEqual([
      'chap',
      'main.aux',
      'main.bbl',
      'main.fdb_latexmk',
      'main.out',
    ]);
    expect(await readdir(path.join(paths.out, 'chap'))).toEqual(['c1.aux']);
    // Bytes, not text: an .aux written under inputenc latin1 is no UTF-8.
    expect((await readFile(path.join(paths.out, 'chap/c1.aux'))).equals(latin1)).toBe(true);
    expect(await readFile(path.join(paths.out, 'main.fdb_latexmk'), 'utf8')).toBe(fdb(paths.out));
  });

  it('starts cold, leaving nothing behind, without a usable main build', async () => {
    const opts = { rootFile: 'main.tex', engine: 'pdflatex' } as const;
    const other = await stage();
    expect(await seedVariantOut({ ...other, ...opts, engine: 'xelatex' })).toBe(false);
    expect(await listOut(other.paths)).toEqual([]);

    const none = await stage();
    await rm(path.join(none.main, 'main.fdb_latexmk'));
    expect(await seedVariantOut({ ...none, ...opts })).toBe(false);
    expect(await listOut(none.paths)).toEqual([]);

    // Past the byte budget part-way: what was already copied goes too.
    const big = await stage({ 'main.toc': 'x'.repeat(5000) });
    expect(await seedVariantOut({ ...big, ...opts, maxBytes: 4000 })).toBe(false);
    expect(await listOut(big.paths)).toEqual([]);
  });

  it("keeps a variant's own earlier state and calls it warm", async () => {
    const s = await stage();
    await writeFile(path.join(s.paths.out, 'main.aux'), 'OWN');
    expect(await seedVariantOut({ ...s, rootFile: 'main.tex', engine: 'pdflatex' })).toBe(true);
    expect(await listOut(s.paths)).toEqual(['main.aux']);
    expect(await readFile(path.join(s.paths.out, 'main.aux'), 'utf8')).toBe('OWN');
    expect(await discardVariantOut(s.paths)).toBe(true);
    expect(await listOut(s.paths)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('never reads through a link', async () => {
    const opts = { rootFile: 'main.tex', engine: 'pdflatex' } as const;
    const s = await stage();
    const secret = path.join(s.projectDir, 'secret');
    await writeFile(secret, 'SECRET');
    await symlink(secret, path.join(s.main, 'main.toc'));
    expect(await seedVariantOut({ ...s, ...opts })).toBe(true);
    expect(await listOut(s.paths)).not.toContain('main.toc');

    const linked = await stage();
    const planted = path.join(linked.projectDir, 'fdb');
    await writeFile(planted, fdb(linked.main));
    await rm(path.join(linked.main, 'main.fdb_latexmk'));
    await symlink(planted, path.join(linked.main, 'main.fdb_latexmk'));
    expect(await seedVariantOut({ ...linked, ...opts })).toBe(false);
  });
});
