import { describe, expect, it } from 'vitest';
import {
  BATCH_BACKOFF_MS,
  BATCH_MESSAGE_CAP,
  BATCH_MESSAGE_CUT_MARKER,
  BATCH_SPACING_MS,
  BATCH_START_DEADLINE_MS,
  capBatchMessage,
  pauseBefore,
  remainingHostSpacing,
  runReferenceBatch,
  type BatchDeps,
} from '../../src/lib/referenceBatch.js';
import {
  ReferenceResolver,
  type ReferenceBackends,
  type ResolvedSearch,
} from '../../src/services/referenceResolver.js';
import type { ReferenceHit } from '../../src/services/referenceBackend.js';

function hit(title: string): ReferenceHit {
  return { key: `crossref:10.1234/${title}`, source: 'crossref', title, authors: ['A. Author'] };
}

/**
 * A fake clock the sleep advances, a script of answers per query, and a log of what happened in
 * which order — so pacing is asserted exactly, without waiting.
 */
function harness(
  answer: (query: string) => ResolvedSearch | Error,
  opts: {
    searchTakesMs?: number | ((query: string) => number);
    isFatal?: (err: unknown) => boolean;
    targetHost?: (query: string, index: number) => string | undefined;
  } = {},
) {
  let clock = 0;
  const log: string[] = [];
  const deps: BatchDeps = {
    search: async (query) => {
      log.push(`search ${query}@${clock}`);
      const takes =
        typeof opts.searchTakesMs === 'function'
          ? opts.searchTakesMs(query)
          : (opts.searchTakesMs ?? 0);
      clock += takes;
      const out = answer(query);
      if (out instanceof Error) throw out;
      return out;
    },
    sleep: async (ms) => {
      log.push(`sleep ${ms}`);
      clock += ms;
    },
    now: () => clock,
    redact: (message) => message.replaceAll('s3cret', '***'),
    isFatal: opts.isFatal ?? (() => false),
    ...(opts.targetHost ? { targetHost: opts.targetHost } : {}),
  };
  return { deps, log, now: () => clock };
}

const ok = (title: string): ResolvedSearch => ({ hits: [hit(title)], source: 'crossref' });

describe('runReferenceBatch', () => {
  it('runs every query in order, spaced out, never before the first', async () => {
    const { deps, log } = harness((q) => ok(q));
    const run = await runReferenceBatch(['a', 'b', 'c'], deps);

    expect(log).toEqual([
      'search a@0',
      `sleep ${BATCH_SPACING_MS}`,
      `search b@${BATCH_SPACING_MS}`,
      `sleep ${BATCH_SPACING_MS}`,
      `search c@${BATCH_SPACING_MS * 2}`,
    ]);
    expect(run.items.map((i) => i.status)).toEqual(['ok', 'ok', 'ok']);
    expect(run.stopped).toBeUndefined();
  });

  it('backs off after a failure, doubling, and resets after an answer', async () => {
    const failing = new Set(['b', 'c']);
    const { deps, log } = harness((q) => (failing.has(q) ? new Error(`boom ${q}`) : ok(q)));
    const run = await runReferenceBatch(['a', 'b', 'c', 'd', 'e'], deps);

    expect(log.filter((l) => l.startsWith('sleep'))).toEqual([
      `sleep ${BATCH_SPACING_MS}`, // a answered
      `sleep ${BATCH_BACKOFF_MS[0]}`, // b failed
      `sleep ${BATCH_BACKOFF_MS[1]}`, // c failed too
      `sleep ${BATCH_SPACING_MS}`, // d answered: back to plain spacing
    ]);
    expect(run.items.map((i) => i.status)).toEqual(['ok', 'error', 'error', 'ok', 'ok']);
  });

  it('keeps one failure from stopping the batch, and stops after three in a row', async () => {
    const { deps } = harness((q) => (q === 'a' ? ok(q) : new Error('429 Too Many Requests')));
    const run = await runReferenceBatch(['a', 'b', 'c', 'd', 'e', 'f'], deps);

    expect(run.items.map((i) => i.status)).toEqual([
      'ok',
      'error',
      'error',
      'error',
      'notRun',
      'notRun',
    ]);
    expect(run.stopped).toBe('failures');
    // Not-run queries keep their text and order, so the caller can send exactly those again.
    expect(run.items.slice(4).map((i) => i.query)).toEqual(['e', 'f']);
  });

  it('starts nothing past the deadline, and never sleeps only to start nothing', async () => {
    const takes = BATCH_START_DEADLINE_MS / 2;
    const { deps, log } = harness((q) => ok(q), { searchTakesMs: takes });
    const run = await runReferenceBatch(['a', 'b', 'c'], deps);

    // a ends at T/2; b would start at T/2 + spacing, inside T; c would start past T.
    expect(run.items.map((i) => i.status)).toEqual(['ok', 'ok', 'notRun']);
    expect(run.stopped).toBe('deadline');
    expect(log.at(-1)).toBe(`search b@${takes}`);
  });

  it('raises a refusal every query would share, rather than reporting it per query', async () => {
    const fatal = new Error('invalid source');
    const { deps } = harness(() => fatal, { isFatal: (err) => err === fatal });
    await expect(runReferenceBatch(['a', 'b'], deps)).rejects.toBe(fatal);
  });

  it('redacts, then caps, a failure message', async () => {
    const long = `token s3cret leaked ${'x'.repeat(BATCH_MESSAGE_CAP * 2)}`;
    const { deps } = harness(() => new Error(long));
    const run = await runReferenceBatch(['a'], deps);
    const item = run.items[0]!;
    expect(item.status).toBe('error');
    if (item.status !== 'error') return;
    expect(item.error).not.toContain('s3cret');
    expect(item.error.length).toBe(BATCH_MESSAGE_CAP);
    expect(item.error.endsWith(BATCH_MESSAGE_CUT_MARKER)).toBe(true);
  });

  it('reports a substitution per query, with the note capped', async () => {
    const { deps } = harness(() => ({
      hits: [],
      source: 'openalex',
      fallbackFrom: 'crossref',
      note: 'n'.repeat(BATCH_MESSAGE_CAP + 10),
    }));
    const run = await runReferenceBatch(['a'], deps);
    expect(run.items[0]).toMatchObject({
      status: 'ok',
      source: 'openalex',
      fallbackFrom: 'crossref',
    });
    const item = run.items[0]!;
    if (item.status === 'ok') expect(item.note!.length).toBe(BATCH_MESSAGE_CAP);
  });

  it('skips sleeping when a slow response already satisfied per-host spacing', async () => {
    const { deps, log } = harness((q) => ok(q), { searchTakesMs: 2000 });
    const run = await runReferenceBatch(['a', 'b', 'c'], deps);

    expect(log).toEqual(['search a@0', 'search b@2000', 'search c@4000']);
    expect(run.items.map((i) => i.status)).toEqual(['ok', 'ok', 'ok']);
  });

  it('sleeps only the remaining start-to-start window after a faster response', async () => {
    const { deps, log } = harness((q) => ok(q), { searchTakesMs: 400 });
    await runReferenceBatch(['a', 'b', 'c'], deps);

    expect(log).toEqual(['search a@0', 'sleep 600', 'search b@1000', 'sleep 600', 'search c@2000']);
  });

  it('tracks timestamps per backend host so switching hosts does not wait idly', async () => {
    const hosts = ['crossref', 'openalex', 'datacite', 'crossref', 'openalex'];
    const { deps, log } = harness(
      (q) => ({ hits: [], source: hosts[Number(q)] as ResolvedSearch['source'] }),
      {
        searchTakesMs: 200,
        targetHost: (_q, index) => hosts[index],
      },
    );
    await runReferenceBatch(['0', '1', '2', '3', '4'], deps);

    expect(log).toEqual([
      'search 0@0', // crossref starts @ 0, ends @ 200
      'search 1@200', // openalex unseen: no sleep, starts @ 200, ends @ 400
      'search 2@400', // datacite unseen: no sleep, starts @ 400, ends @ 600
      'sleep 400', // crossref started @ 0, now 600 -> wait 400
      'search 3@1000', // crossref starts @ 1000, ends @ 1200
      'search 4@1200', // openalex started @ 200, now 1200 (elapsed 1000) -> no sleep
    ]);
  });

  it('anchors a fallback host at completion while spacing the primary host from start', async () => {
    const hosts = ['crossref', 'openalex', 'crossref'];
    const { deps, log } = harness(
      (q) => {
        if (q === '0') {
          return {
            hits: [],
            source: 'openalex',
            fallbackFrom: 'crossref',
            note: 'crossref down',
          };
        }
        return { hits: [], source: q === '1' ? 'openalex' : 'crossref' };
      },
      {
        searchTakesMs: 300,
        targetHost: (_q, index) => hosts[index],
      },
    );
    await runReferenceBatch(['0', '1', '2'], deps);

    expect(log).toEqual([
      'search 0@0', // crossref @ 0, fell back to openalex (anchored @ 300)
      `sleep ${BATCH_SPACING_MS}`, // openalex anchored @ 300 -> full spacing
      'search 1@1300', // ends @ 1600
      'search 2@1600', // crossref started @ 0 -> elapsed 1600 >= 1000 -> no sleep
    ]);
  });

  it('still applies failure backoff when switching to a different host', async () => {
    const hosts = ['crossref', 'openalex', 'openalex'];
    const { deps, log } = harness(
      (q) => (q === '0' ? new Error('429 Too Many Requests') : { hits: [], source: 'openalex' }),
      {
        searchTakesMs: 100,
        targetHost: (_q, index) => hosts[index],
      },
    );
    const run = await runReferenceBatch(['0', '1', '2'], deps);

    expect(log).toEqual([
      'search 0@0', // crossref failed @ 100
      `sleep ${BATCH_BACKOFF_MS[0]}`, // backoff applies even though next host is openalex
      `search 1@${100 + BATCH_BACKOFF_MS[0]!}`, // openalex starts @ 5100, ends @ 5200
      'sleep 900', // back to per-host spacing on openalex
      `search 2@${100 + BATCH_BACKOFF_MS[0]! + BATCH_SPACING_MS}`,
    ]);
    expect(run.items.map((i) => i.status)).toEqual(['error', 'ok', 'ok']);
  });
});

describe('pacing helpers', () => {
  it('repeats the last backoff figure past the table', () => {
    expect(pauseBefore(0)).toBe(BATCH_SPACING_MS);
    expect(pauseBefore(1)).toBe(BATCH_BACKOFF_MS[0]);
    expect(pauseBefore(BATCH_BACKOFF_MS.length + 5)).toBe(BATCH_BACKOFF_MS.at(-1));
  });

  it('computes remaining per-host spacing conservatively', () => {
    const seen = new Map<string, number>([['crossref', 500]]);
    expect(remainingHostSpacing(seen, undefined, 1000)).toBe(BATCH_SPACING_MS);
    expect(remainingHostSpacing(seen, 'openalex', 600)).toBe(0);
    expect(remainingHostSpacing(seen, 'crossref', 800)).toBe(700);
    expect(remainingHostSpacing(seen, 'crossref', 1500)).toBe(0);
    expect(remainingHostSpacing(seen, 'crossref', 2000)).toBe(0);
    expect(remainingHostSpacing(seen, 'crossref', 800, 500)).toBe(200);
  });

  it('exposes the first backend a resolver will contact', () => {
    const backends: ReferenceBackends = {
      crossref: { search: async () => [], fetchBibtex: async () => '' },
      openalex: { search: async () => [], resolveDoi: async () => null },
      datacite: { fetchBibtexByDoi: async () => '' },
    };
    expect(new ReferenceResolver(backends).primarySource()).toBe('crossref');
    expect(new ReferenceResolver(backends).primarySource('openalex')).toBe('openalex');
    expect(
      new ReferenceResolver(backends, { source: 'openalex', explicit: true }).primarySource(),
    ).toBe('openalex');
    expect(new ReferenceResolver(backends, { source: 'openalex' }).primarySource()).toBe(
      'openalex',
    );
    expect(new ReferenceResolver(backends, { invalidSource: 'bogus' }).primarySource()).toBe(
      undefined,
    );
    expect(
      new ReferenceResolver(backends, { invalidSource: 'bogus' }).primarySource('openalex'),
    ).toBe('openalex');
  });

  it('paces fallback host when targetHost stays constant on the primary', async () => {
    const h = makeHarness();
    const run = await runReferenceBatch(['a', 'b'], {
      targetHost: () => 'crossref',
      search: async (query) => {
        h.log.push(`search:${query}@${h.clock}`);
        h.clock += query === 'a' ? 1300 : 50;
        return { source: 'openalex', fallbackFrom: 'crossref', hits: [] };
      },
      now: h.now,
      sleep: h.sleep,
      isFatal: () => false,
      redact: (s) => s,
    });
    expect(run.items.map((i) => i.status)).toEqual(['ok', 'ok']);
    expect(h.log).toEqual([
      'search:a@0',
      `sleep:${BATCH_SPACING_MS}`,
      `search:b@${1300 + BATCH_SPACING_MS}`,
    ]);
  });

  it('leaves a short message whole', () => {
    expect(capBatchMessage('short')).toBe('short');
  });
});
