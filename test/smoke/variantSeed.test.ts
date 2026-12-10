import { afterEach, describe, expect, it } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { LatexmkCompiler, buildDir } from '../../src/services/compiler.js';
import { stageVariant, variantHandle } from '../../src/lib/variants.js';
import { discardVariantOut, seedVariantOut } from '../../src/lib/variantSeed.js';

/*
 * Seeding a variant from the main build, against real latexmk: that the relocated state file is
 * believed (fewer passes), that what changed is still rebuilt, and that the result is byte for byte
 * what a build from nothing gives.
 */

const compiler = new LatexmkCompiler();
const available = await compiler.isAvailable();

const MAIN = [
  '\\documentclass{article}',
  '\\usepackage{hyperref}',
  '\\begin{document}',
  '\\tableofcontents',
  '\\section{One}\\label{sec:one} Original text, see \\autoref{sec:two} and \\cite{knuth}.',
  '\\section{Two}\\label{sec:two} More.',
  '\\bibliographystyle{plain}',
  '\\bibliography{refs}',
  '\\end{document}',
  '',
].join('\n');
const BIB = '@book{knuth, author={Knuth, Donald}, title={The TeXbook}, year={1984}}\n';

describe.skipIf(!available)('a variant seeded from the main build (real TeX)', () => {
  const cleanups: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    for (const c of cleanups.splice(0)) await c();
  });

  it('converges in fewer passes to the same result as a build from nothing', async () => {
    const projectDir = await mkdtemp(path.join(os.tmpdir(), 'vseed-smoke-'));
    cleanups.push(
      () => rm(projectDir, { recursive: true, force: true }),
      () => rm(buildDir(projectDir), { recursive: true, force: true }),
    );
    await writeFile(path.join(projectDir, 'main.tex'), MAIN);
    await writeFile(path.join(projectDir, 'refs.bib'), BIB);
    const main = await compiler.compile({ projectDir, rootFile: 'main.tex' });
    expect(main.success, main.log.slice(-2000)).toBe(true);

    /** Build one overlay, seeded or cold: whether it built, its rules in order, its outputs. */
    const build = async (file: string, content: string, seed: boolean) => {
      const paths = await stageVariant({
        projectDir,
        handle: variantHandle({ rootFile: 'main.tex', overlay: [{ file, content }] } as never),
        rootFile: 'main.tex',
        engine: 'pdflatex',
        compiler: 'latexmk',
        contents: new Map([[file, content]]),
        skip: [],
      });
      await discardVariantOut(paths);
      if (seed) {
        expect(
          await seedVariantOut({ projectDir, paths, rootFile: 'main.tex', engine: 'pdflatex' }),
        ).toBe(true);
      }
      const passes: string[] = [];
      const res = await compiler.compile({
        projectDir,
        rootFile: 'main.tex',
        workDir: paths.src,
        outDir: paths.out,
        onProgress: (line) => passes.push(line),
      });
      const out = async (ext: string): Promise<string> =>
        readFile(path.join(paths.out, `main.${ext}`), 'latin1').catch(() => '');
      return {
        success: res.success,
        engine: passes.filter((l) => l.includes('pdflatex')).length,
        bibtex: passes.filter((l) => l.includes('bibtex')).length,
        aux: await out('aux'),
        bbl: await out('bbl'),
      };
    };

    // A word: one engine pass, no BibTeX.
    const word = MAIN.replace('Original', 'Changed');
    const coldWord = await build('main.tex', word, false);
    const warmWord = await build('main.tex', word, true);
    expect(coldWord.engine).toBeGreaterThan(1);
    expect(warmWord).toMatchObject({ success: true, engine: 1, bibtex: 0 });
    expect([warmWord.aux, warmWord.bbl]).toEqual([coldWord.aux, coldWord.bbl]);

    // The bibliography: BibTeX runs again, whatever the copied .bbl says.
    const bib = BIB.replace('The TeXbook', 'The VARIANTbook');
    const warmBib = await build('refs.bib', bib, true);
    expect(warmBib.success).toBe(true);
    expect(warmBib.bibtex).toBeGreaterThan(0);
    expect(warmBib.bbl).toContain('VARIANTbook');

    // A section in front: every number moves, and the references follow.
    const moved = MAIN.replace('\\section{One}', '\\section{Zero} New. \\section{One}');
    const coldMoved = await build('main.tex', moved, false);
    const warmMoved = await build('main.tex', moved, true);
    expect(warmMoved.success).toBe(true);
    expect(warmMoved.aux).toBe(coldMoved.aux);

    // hyperref removed: the inherited .aux may use its macros. Built from nothing it compiles, so
    // whether or not the seeded run fails, `compile`'s retry has a right answer to fall back to.
    const plain = MAIN.replace('\\usepackage{hyperref}\n', '').replace('\\autoref', '\\ref');
    const coldPlain = await build('main.tex', plain, false);
    expect(coldPlain.success).toBe(true);
    const warmPlain = await build('main.tex', plain, true);
    if (warmPlain.success) expect(warmPlain.aux).toBe(coldPlain.aux);
  }, 600_000);
});
