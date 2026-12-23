import { afterEach, describe, expect, it } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import {
  SourceFiles,
  classifyWarning,
  hasDocumentClass,
  textRev,
  type SaveRequest,
} from '../../src/ui/sourceFiles.js';
import type { CallOptions, ToolAnswer } from '../../src/ui/daemonClient.js';

/**
 * The editor's saves against a stand-in for the daemon's tools over a real folder: `write_file`
 * refuses a file that changed since this connection last read or wrote it, as the server's does.
 */
describe('SourceFiles', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  const TEXT = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n';

  async function setup(text = TEXT, name = 'main.tex') {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'wlm-src-'));
    dirs.push(dir);
    const abs = path.join(dir, name);
    await writeFile(abs, text);
    const calls: Array<{ name: string; args: Record<string, unknown>; opts?: CallOptions }> = [];
    const seen = new Map<string, string>();
    const ok = (structured: Record<string, unknown>): ToolAnswer => ({
      structured,
      text: '',
      isError: false,
    });
    /** Run right before the next `write_file` is judged: somebody else's write. */
    const before: Array<() => Promise<void>> = [];
    const files = new SourceFiles({
      dir: async () => dir,
      backend: () => ({
        close: async () => undefined,
        async call(tool, args = {}, opts) {
          calls.push({ name: tool, args, ...(opts ? { opts } : {}) });
          const at = path.join(dir, String(args.path));
          if (tool === 'read_file') {
            const content = await readFile(at, 'utf8');
            seen.set(at, content);
            return ok({ content, truncated: false });
          }
          if (tool === 'write_file') {
            await before.shift()?.();
            if ((await readFile(at, 'utf8')) !== seen.get(at)) {
              return { structured: undefined, text: 'changed on disk', isError: true };
            }
            await writeFile(at, String(args.content));
            seen.set(at, String(args.content));
            return ok({});
          }
          if (tool === 'list_files') {
            return ok({
              files: ['main.tex', 'refs.bib', 'fig.pdf', 'a/b.STY', 'Makefile'].map((p) => ({
                path: p,
              })),
              omittedByType: { tex: 2, bib: 0, doc: 1, other: 9, asset: 4 },
            });
          }
          return ok({
            success: false,
            errors: [
              { message: 'Undefined', file: 'main.tex', line: 3, snippet: 'x' },
              { message: 'm' },
            ],
            warnings: ['w'],
            durationSec: 2,
          });
        },
      }),
    });
    const save = (base: string, text: string, more: Partial<SaveRequest> = {}) =>
      files.save('p', { path: name, base, text, ...more });
    return { files, abs, calls, before, save, disk: () => readFile(abs, 'utf8') };
  }

  it('lists what a person writes, and says what was cut', async () => {
    const { files } = await setup();
    expect(await files.list('p')).toEqual({
      files: [{ path: 'main.tex' }, { path: 'refs.bib', readOnly: true }, { path: 'a/b.STY' }],
      note: '3 more files are not listed.',
    });
  });

  it('lists only .tex files when filter is tex', async () => {
    const { files, calls } = await setup();
    expect(await files.list('p', 'tex')).toEqual({
      files: [{ path: 'main.tex' }],
      note: '2 more files are not listed.',
    });
    expect(calls[0]).toMatchObject({ name: 'list_files', args: { project: 'p', filter: 'tex' } });
  });

  it('detects uncommented \\documentclass and lists only compilable root .tex files', async () => {
    expect(hasDocumentClass('\\documentclass[11pt]{article}\n\\begin{document}')).toBe(true);
    expect(hasDocumentClass('% \\documentclass{article}\n\\section{Hi}')).toBe(false);
    expect(hasDocumentClass('50\\% \\documentclass{article}')).toBe(true);
    expect(hasDocumentClass('line\\\\documentclass{article}')).toBe(false);
    expect(hasDocumentClass('line\\\\\\documentclass{article}')).toBe(true);

    const dir = await mkdtemp(path.join(os.tmpdir(), 'wlm-roots-'));
    dirs.push(dir);
    await writeFile(path.join(dir, 'main.tex'), '\\documentclass{article}\n');
    await writeFile(path.join(dir, 'slides.tex'), '\\documentclass{beamer}\n');
    await writeFile(
      path.join(dir, 'macros.tex'),
      '% \\documentclass{article}\n\\newcommand{\\x}{1}\n',
    );
    await writeFile(path.join(dir, 'notes.md'), '\\documentclass{article}\n');
    await mkdir(path.join(dir, 'sections'));
    await writeFile(path.join(dir, 'sections', 'sub.tex'), '\\documentclass{article}\n');
    const outside = await mkdtemp(path.join(os.tmpdir(), 'wlm-roots-out-'));
    dirs.push(outside);
    await writeFile(path.join(outside, 'secret.tex'), '\\documentclass{article}\n');
    await symlink(path.join(outside, 'secret.tex'), path.join(dir, 'link.tex'));

    const files = new SourceFiles({
      dir: async () => dir,
      backend: () => {
        throw new Error('listRoots should not call list_files');
      },
    });
    expect(await files.listRoots('p')).toEqual({
      files: [{ path: 'main.tex' }, { path: 'slides.tex' }],
      otherRootCount: 1,
    });
  });

  it('reads a file once, then only when it changed on disk', async () => {
    const { files, abs, calls } = await setup();
    const first = await files.read('p', 'main.tex');
    expect(first).toEqual({ rev: textRev(TEXT), text: TEXT });
    for (let i = 0; i < 3; i++) {
      expect(await files.read('p', 'main.tex', first.rev)).toEqual({ rev: first.rev });
    }
    expect(calls).toHaveLength(1);
    await utimes(abs, new Date(0), new Date(0)); // touched, not changed
    expect(await files.read('p', 'main.tex', first.rev)).toEqual({ rev: first.rev });
    expect(calls).toHaveLength(2);
    await writeFile(abs, 'new\n');
    expect(await files.read('p', 'main.tex', first.rev)).toEqual({
      rev: textRev('new\n'),
      text: 'new\n',
    });
  });

  it('applies a change sent against a revision, and asks for the text when it no longer has it', async () => {
    const { files, disk } = await setup();
    const { rev } = await files.read('p', 'main.tex');
    const splice = { from: 4, to: 7, insert: 'TWO!' };
    const ask = { path: 'main.tex', splice, length: TEXT.length + 1 };
    expect(await files.save('p', { ...ask, rev: 'gone' })).toEqual({ needBase: true });
    // A length that does not match: the page and the server disagree about the text.
    expect(await files.save('p', { ...ask, rev, length: 3 })).toEqual({ needBase: true });
    const want = TEXT.replace('two', 'TWO!');
    expect(await files.save('p', { ...ask, rev })).toEqual({ rev: textRev(want) });
    expect(await disk()).toBe(want);
  });

  it('merges with what changed on disk meanwhile, and gives the result back', async () => {
    const { abs, save, disk } = await setup();
    await writeFile(abs, TEXT.replace('six', 'SIX'));
    const merged = TEXT.replace('two', 'mine').replace('six', 'SIX');
    expect(await save(TEXT, TEXT.replace('two', 'mine'))).toEqual({
      rev: textRev(merged),
      text: merged,
    });
    expect(await disk()).toBe(merged);
  });

  it('starts over when the file changes between its read and its write', async () => {
    const { abs, before, save, disk, calls } = await setup();
    before.push(() => writeFile(abs, TEXT.replace('six', 'SIX')));
    const merged = TEXT.replace('two', 'mine').replace('six', 'SIX');
    expect(await save(TEXT, TEXT.replace('two', 'mine'))).toMatchObject({ text: merged });
    expect(await disk()).toBe(merged);
    // Never by itself on a fresh connection, which would not know what was read.
    expect(calls.filter((c) => c.name === 'write_file').every((c) => c.opts?.retry === false)).toBe(
      true,
    );
  });

  it('writes nothing where both changed the same line, until told whose to keep', async () => {
    const { abs, save, disk } = await setup();
    const theirs = TEXT.replace('two', 'theirs').replace('six', 'SIX');
    const mine = TEXT.replace('two', 'mine');
    await writeFile(abs, theirs);
    expect(await save(TEXT, mine)).toEqual({
      conflict: [{ mine: 'mine\n', theirs: 'theirs\n' }],
      conflictsOmitted: 0,
    });
    expect(await disk()).toBe(theirs);
    // The rest of both is kept either way.
    await save(TEXT, mine, { prefer: 'mine' });
    expect(await disk()).toBe(mine.replace('six', 'SIX'));
    await writeFile(abs, theirs);
    await save(TEXT, mine, { prefer: 'theirs' });
    expect(await disk()).toBe(theirs);
  });

  it('says why a save is refused, instead of trying for ever', async () => {
    const { abs, before, save } = await setup();
    let n = 0;
    for (let i = 0; i < 9; i++) before.push(() => writeFile(abs, `${TEXT}${n++}\n`));
    await expect(save(TEXT, TEXT.replace('two', 'mine'))).rejects.toThrow('changed on disk');
  });

  it('never writes a bibliography, nor a file whose bytes it could not read', async () => {
    const bib = await setup('@misc{a}\n', 'refs.bib');
    expect((await bib.files.read('p', 'refs.bib')).readOnly).toMatch(/bibliography/);
    await expect(bib.save('@misc{a}\n', 'x')).rejects.toThrow(/bibliography/);
    const latin = await setup('caf�\n');
    expect((await latin.files.read('p', 'main.tex')).readOnly).toMatch(/UTF-8/);
    await expect(latin.save('caf�\n', 'x')).rejects.toThrow(/UTF-8/);
    expect([...bib.calls, ...latin.calls].some((c) => c.name === 'write_file')).toBe(false);
  });

  it('reports a compile: where each error is, and no more than the page shows', async () => {
    const { files, calls } = await setup();
    expect(await files.compile('p')).toEqual({
      success: false,
      errors: [{ message: 'Undefined', file: 'main.tex', line: 3 }, { message: 'm' }],
      errorsOmitted: 0,
      warnings: 1,
      warningItems: [{ message: 'w', kind: 'other' }],
      warningsOmitted: 0,
      durationSec: 2,
    });
    expect(calls[0]?.opts).toMatchObject({ retry: false });
  });

  it('classifies warnings, caps warningItems, and forwards omissions, missingPackages, and note', async () => {
    expect(classifyWarning("Citation `foo' on page 1 undefined on input line 3.")).toBe(
      'undefined-cite',
    );
    expect(classifyWarning("Reference `fig:a' on page 2 undefined on input line 7.")).toBe(
      'undefined-ref',
    );
    expect(classifyWarning('Overfull \\hbox (5pt too wide)')).toBe('overfull');
    expect(classifyWarning('Underfull \\vbox (badness 10000)')).toBe('underfull');
    expect(classifyWarning('Label(s) may have changed. Rerun to get cross-references right.')).toBe(
      'rerun',
    );
    expect(classifyWarning('Package hyperref Warning: Token not allowed')).toBe('package');
    expect(classifyWarning('Token not allowed in a PDF string', 'hyperref')).toBe('package');
    expect(classifyWarning('Token not allowed in a PDF string', 'LaTeX')).toBe('other');
    expect(classifyWarning('Something else')).toBe('other');

    const warnings = [
      {
        message: "Citation `doe20' undefined",
        file: 'main.tex',
        line: 5,
        rule: 'natbib',
      },
      {
        message: "Reference `sec:1' undefined",
        file: 'sec.tex',
        line: 12,
        rule: 'LaTeX',
      },
      {
        message: 'Overfull \\hbox (12.3pt too wide)',
        file: 'main.tex',
        line: 20,
        rule: 'Overfull \\hbox',
      },
      {
        message: 'Token not allowed in a PDF string',
        rule: 'hyperref',
      },
      ...Array.from({ length: 61 }, (_, i) => ({
        message: `Extra warning ${i}`,
        file: 'main.tex',
      })),
    ];
    const files = new SourceFiles({
      dir: async () => undefined,
      backend: () => ({
        close: async () => undefined,
        async call() {
          return {
            isError: false,
            text: '',
            structured: {
              success: true,
              errors: [],
              errorsOmittedByCap: 2,
              warnings,
              warningsOmittedByCap: 4,
              warningsOmitted: 9,
              missingPackages: ['fontawesome', '', 123],
              note: 'warnings: showing 65 of 69',
              durationSec: 1.5,
              pageCount: 4,
              hint: 'ok',
            },
          };
        },
      }),
    });

    const out = await files.compile('p');
    expect(out.success).toBe(true);
    expect(out.errors).toEqual([]);
    expect(out.errorsOmitted).toBe(2);
    expect(out.warnings).toBe(69);
    expect(out.warningItems).toHaveLength(60);
    expect(out.warningsOmitted).toBe(9);
    expect(out.warningItems.slice(0, 4)).toEqual([
      { message: "Citation `doe20' undefined", file: 'main.tex', line: 5, kind: 'undefined-cite' },
      { message: "Reference `sec:1' undefined", file: 'sec.tex', line: 12, kind: 'undefined-ref' },
      {
        message: 'Overfull \\hbox (12.3pt too wide)',
        file: 'main.tex',
        line: 20,
        kind: 'overfull',
      },
      { message: 'Token not allowed in a PDF string', kind: 'package' },
    ]);
    expect(out.missingPackages).toEqual(['fontawesome']);
    expect(out.note).toBe('warnings: showing 65 of 69');
    expect(out.durationSec).toBe(1.5);
    expect(out.pages).toBe(4);
    expect(out.hint).toBe('ok');
  });

  it('omits empty missingPackages and empty note', async () => {
    const files = new SourceFiles({
      dir: async () => undefined,
      backend: () => ({
        close: async () => undefined,
        async call() {
          return {
            isError: false,
            text: '',
            structured: {
              success: true,
              missingPackages: [],
              note: '',
            },
          };
        },
      }),
    });

    expect(await files.compile('p')).toEqual({
      success: true,
      errors: [],
      errorsOmitted: 0,
      warnings: 0,
      warningItems: [],
      warningsOmitted: 0,
    });
  });
});
