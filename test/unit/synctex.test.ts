import { describe, it, expect } from 'vitest';
import { synctexViewQuery } from '../../src/lib/synctexReader.js';
import path from 'node:path';
import { normalizeInput, parseSyncTexEdit, SyncTexService } from '../../src/services/synctex.js';
import type { Runner } from '../../src/services/synctex.js';

const OK = (stdout: string) => ({ code: 0, stdout, stderr: '', timedOut: false });

// A real `synctex edit -o` block (absolute Input with a ./ segment, as synctex prints it).
const SAMPLE = [
  'This is SyncTeX command line utility, version 1.5',
  'SyncTeX result begin',
  'Output:main.pdf',
  'Input:/home/u/proj/./sections/intro.tex',
  'Line:42',
  'Column:-1',
  'Offset:0',
  'Context:',
  'SyncTeX result end',
].join('\n');

describe('parseSyncTexEdit', () => {
  it('extracts the file and line, made project-relative', () => {
    expect(parseSyncTexEdit(SAMPLE, '/home/u/proj')).toEqual({
      file: 'sections/intro.tex',
      line: 42,
    });
  });

  it('normalizes a ./main.tex input against the project dir', () => {
    const out = 'Input:./main.tex\nLine:5\n';
    expect(parseSyncTexEdit(out, '/home/u/proj')).toEqual({ file: 'main.tex', line: 5 });
  });

  it('returns null when there is no Input or Line', () => {
    expect(parseSyncTexEdit('SyncTeX result begin\nSyncTeX result end', '/p')).toBeNull();
    expect(parseSyncTexEdit('Input:/p/main.tex', '/p')).toBeNull();
  });

  it('returns null for a non-positive line', () => {
    expect(parseSyncTexEdit('Input:/p/main.tex\nLine:0', '/p')).toBeNull();
  });

  it('falls back to the basename when the input is outside the project', () => {
    expect(parseSyncTexEdit('Input:/other/shared.tex\nLine:3', '/home/u/proj')).toEqual({
      file: 'shared.tex',
      line: 3,
    });
  });
});

// Windows rules applied on any host: a SyncTeX `Input:` on another drive is not in the project,
// but `path.win32.relative` answers it with an absolute `D:\\…` rather than a `..` climb.
describe('normalizeInput under win32 path rules', () => {
  const proj = 'C:\\Users\\u\\proj';

  it('falls back to the basename for an input on another drive', () => {
    expect(normalizeInput('D:\\shared\\refs\\shared.tex', proj, path.win32)).toBe('shared.tex');
  });

  it('falls back to the basename for an input above the project on the same drive', () => {
    expect(normalizeInput('C:\\Users\\u\\other\\x.tex', proj, path.win32)).toBe('x.tex');
  });

  it('keeps an in-project input project-relative and POSIX', () => {
    expect(normalizeInput('C:\\Users\\u\\proj\\.\\sections\\intro.tex', proj, path.win32)).toBe(
      'sections/intro.tex',
    );
    expect(normalizeInput('.\\main.tex', proj, path.win32)).toBe('main.tex');
  });
});

describe('SyncTexService', () => {
  it('builds a rounded page:x:y:pdf query and parses the result', async () => {
    let seen: string[] = [];
    const run: Runner = async (_cmd, args) => {
      seen = args;
      return OK('Input:/p/main.tex\nLine:7\n');
    };
    const loc = await new SyncTexService(run).resolve('/p/main.pdf', '/p', 2, 100.6, 200.4);
    expect(loc).toEqual({ file: 'main.tex', line: 7 });
    expect(seen).toEqual(['edit', '-o', '2:101:200:/p/main.pdf']);
  });

  it('returns null when synctex is unavailable (spawn throws)', async () => {
    const run: Runner = async () => {
      throw new Error('not found');
    };
    expect(await new SyncTexService(run).resolve('/p/main.pdf', '/p', 1, 0, 0)).toBeNull();
  });

  it('reports availability from the probe', async () => {
    expect(await new SyncTexService(async () => OK('')).isAvailable()).toBe(true);
    expect(
      await new SyncTexService(async () => {
        throw new Error('nope');
      }).isAvailable(),
    ).toBe(false);
  });
});

describe('synctexViewQuery', () => {
  const SP = 65781.76; // one PDF point
  const at = (n: number): number => Math.round(n * SP);
  const row = (y: number, line: number, tag = 1): string[] => [
    `(${tag},${line}:${at(100)},${at(y)}:${at(300)},${at(8)},${at(2)}`,
    `g${tag},${line}:${at(150)},${at(y)}`,
    ')',
  ];
  const text = [
    'SyncTeX Version:1',
    'Input:1:/p/./main.tex',
    'Input:2:/texlive/article.cls',
    'Unit:1',
    'Magnification:1000',
    'X Offset:0',
    'Y Offset:0',
    'Content:',
    '{1',
    ...row(90, 3, 2),
    ...row(100, 10),
    ...row(112, 10),
    ...row(124, 14),
    '}1',
    '{2',
    'Input:3:/p/./sec/a.tex',
    ...row(100, 10),
    ...row(200, 10, 3),
    '}2',
  ].join('\n');
  const main = (i: string): boolean => i === '/p/./main.tex';

  it('gives the output lines of a source line, on its first page', () => {
    const v = synctexViewQuery(text, main, 10);
    expect(v).toMatchObject({ page: 1, line: 10 });
    expect(v?.rects.map((b) => [b.x, b.y, b.w, b.h].map(Math.round))).toEqual([
      [100, 92, 300, 10],
      [100, 104, 300, 10],
    ]);
    expect(synctexViewQuery(text, (i) => i.endsWith('sec/a.tex'), 10)?.page).toBe(2);
  });

  it('answers a line that typeset nothing with the next one, else the one before', () => {
    expect(synctexViewQuery(text, main, 11)?.line).toBe(14);
    expect(synctexViewQuery(text, main, 1)?.line).toBe(10);
    expect(synctexViewQuery(text, main, 99)?.line).toBe(14);
    expect(synctexViewQuery(text, () => false, 10)).toBeNull();
  });
});
