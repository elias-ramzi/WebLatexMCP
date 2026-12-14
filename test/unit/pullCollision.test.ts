import { describe, it, expect } from 'vitest';
import {
  describeRanges,
  parseZeroContextPatch,
  rangesMeet,
  renderCollisions,
  type FileCollision,
} from '../../src/lib/pullCollision.js';

const PATCH = [
  'diff --git a/sec/x.tex b/sec/x.tex',
  'index 958d5c2..33e7185 100644',
  '--- a/sec/x.tex',
  '+++ b/sec/x.tex',
  '@@ -13 +13 @@ text',
  '-old',
  '+new',
  '@@ -40,3 +40,0 @@',
  '-a',
  '-b',
  '-c',
  '@@ -90,0 +88,2 @@',
  '+d',
  '+e',
  '',
].join('\n');

describe('parseZeroContextPatch', () => {
  it("reads HEAD's ranges, insertions and counts from the hunk headers", () => {
    const { ranges, added, removed } = parseZeroContextPatch(PATCH);
    expect(ranges).toEqual([{ start: 13, end: 13 }, { start: 40, end: 42 }, { after: 90 }]);
    expect(added).toBe(3);
    expect(removed).toBe(4);
  });

  it('finds nothing in a binary or empty diff', () => {
    expect(parseZeroContextPatch('Binary files a/f.png and b/f.png differ\n').ranges).toEqual([]);
    expect(parseZeroContextPatch('').ranges).toEqual([]);
  });
});

describe('rangesMeet', () => {
  it('counts touching and adjacent lines as meeting, one unchanged line between as not', () => {
    expect(rangesMeet([{ start: 13, end: 13 }], [{ start: 13, end: 13 }])).toBe(true);
    expect(rangesMeet([{ start: 13, end: 13 }], [{ start: 14, end: 20 }])).toBe(true);
    expect(rangesMeet([{ start: 13, end: 13 }], [{ start: 15, end: 20 }])).toBe(false);
    expect(rangesMeet([{ start: 13, end: 44 }], [{ start: 94, end: 97 }])).toBe(false);
  });

  it('puts an insertion between two lines', () => {
    expect(rangesMeet([{ after: 10 }], [{ start: 11, end: 11 }])).toBe(true);
    expect(rangesMeet([{ after: 10 }], [{ start: 10, end: 10 }])).toBe(true);
    expect(rangesMeet([{ after: 10 }], [{ start: 12, end: 12 }])).toBe(false);
  });
});

describe('describeRanges', () => {
  it('names lines, runs and insertions, and caps the list', () => {
    expect(describeRanges([{ start: 13, end: 13 }])).toBe('line 13');
    expect(
      describeRanges([
        { start: 13, end: 13 },
        { start: 44, end: 44 },
      ]),
    ).toBe('line 13 and line 44');
    expect(describeRanges([{ start: 94, end: 97 }, { after: 0 }, { after: 3 }])).toBe(
      'lines 94–97, at the top and after line 3',
    );
    const many = Array.from({ length: 8 }, (_, i) => ({ start: i * 10, end: i * 10 }));
    expect(describeRanges(many)).toBe(
      'line 0, line 10, line 20, line 30, line 40 and 3 more places',
    );
  });
});

describe('renderCollisions', () => {
  const file = (over: Partial<FileCollision>): FileCollision => ({
    path: 'sec/4_experiments.tex',
    local: [
      { start: 13, end: 13 },
      { start: 44, end: 44 },
    ],
    incoming: [{ start: 94, end: 97 }],
    localAdded: 2,
    localRemoved: 2,
    incomingAdded: 4,
    incomingRemoved: 4,
    owner: 'nobody',
    ...over,
  });

  it('says the sides do not overlap, whose edit it is, and how to see both', () => {
    const text = renderCollisions([file({})], 'origin/main');
    expect(text).toContain('nothing overlaps');
    expect(text).toContain(
      'sec/4_experiments.tex: the uncommitted edit changes line 13 and line 44 (+2 −2); ' +
        'the incoming commits change lines 94–97 (+4 −4).',
    );
    expect(text).toContain('should apply both without a conflict');
    expect(text).toContain('No open session recorded the uncommitted edit');
    expect(text).toContain('`diff`, `path: "sec/4_experiments.tex"`');
    expect(text).toContain('`ref: "HEAD..origin/main"`');
  });

  it('forecasts a conflict when the sides meet, and names this session as the author', () => {
    const text = renderCollisions(
      [file({ incoming: [{ start: 44, end: 45 }], owner: 'session' })],
      'origin/main',
    );
    expect(text).not.toContain('nothing overlaps');
    expect(text).toContain('will stop with a conflict');
    expect(text).toContain('This session made the uncommitted edit.');
  });

  it('claims no author when live peers may hold the edit, and skips files without lines', () => {
    expect(renderCollisions([file({ owner: 'unknown' })], 'origin/main')).not.toMatch(
      /session (made|recorded)/,
    );
    expect(renderCollisions([file({ local: [] })], 'origin/main')).toBe('');
  });
});
