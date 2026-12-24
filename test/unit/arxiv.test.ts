import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import {
  ArxivService,
  parseArxivFeed,
  parseArxivId,
  type FetchResponse,
} from '../../src/services/arxiv.js';
import { BackendUnavailableError } from '../../src/services/referenceBackend.js';
import { createServer } from '../../src/server.js';
import type { AppContext } from '../../src/context.js';
import { expectNoUndeclaredKeys } from '../helpers/outputSchema.js';

function okXml(body: string): FetchResponse {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    text: () => Promise.resolve(body),
    json: () => Promise.reject(new Error('not json')),
  };
}

function httpError(status: number, statusText: string): FetchResponse {
  return {
    ok: false,
    status,
    statusText,
    text: () => Promise.resolve('error'),
    json: () => Promise.reject(new Error('not json')),
  };
}

const SAMPLE_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <title type="html">ArXiv Query</title>
  <entry>
    <id>http://arxiv.org/abs/1706.03762v7</id>
    <updated>2023-08-02T00:41:18Z</updated>
    <published>2017-06-12T17:57:34Z</published>
    <title>Attention Is All
  You Need</title>
    <author><name>Ashish Vaswani</name></author>
    <author><name>Noam Shazeer</name></author>
    <author><name>Niki Parmar</name></author>
    <author><name>Jakob Uszkoreit</name></author>
    <author><name>Llion Jones</name></author>
    <author><name>Aidan N. Gomez</name></author>
    <author><name>&#321;ukasz Kaiser</name></author>
    <author><name>Illia Polosukhin</name></author>
    <arxiv:comment>15 pages, 5 figures; NeurIPS 2017</arxiv:comment>
    <arxiv:primary_category term="cs.CL" scheme="http://arxiv.org/schemas/atom"/>
  </entry>
</feed>`;

const SAMPLE_FEED_WITH_DOI_AND_REF = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <entry>
    <id>http://arxiv.org/abs/hep-th/9901001v2</id>
    <published>1999-01-01T00:00:00Z</published>
    <title>A &amp; B: Study</title>
    <author><name>Jane O&apos;Connor</name></author>
    <arxiv:journal_ref>Phys. Rev. D 60, 010001 (1999)</arxiv:journal_ref>
    <arxiv:doi>10.1103/PhysRevD.60.010001</arxiv:doi>
    <category term="hep-th"/>
  </entry>
</feed>`;

describe('parseArxivId', () => {
  it.each([
    ['1706.03762', '1706.03762'],
    ['1706.03762v7', '1706.03762v7'],
    ['arXiv:1706.03762', '1706.03762'],
    ['arxiv: 1706.03762v2', '1706.03762v2'],
    ['https://arxiv.org/abs/1706.03762v7', '1706.03762v7'],
    ['https://arxiv.org/pdf/1706.03762.pdf', '1706.03762'],
    ['hep-th/9901001', 'hep-th/9901001'],
    ['hep-th/9901001v2', 'hep-th/9901001v2'],
    ['Attention Is All You Need', null],
    ['1706.03762 vaswani', null],
  ])('%s -> %s', (input, expected) => {
    expect(parseArxivId(input)).toBe(expected);
  });
});

describe('parseArxivFeed', () => {
  it('parses the full author list, entities, version, and dates without inventing a DOI', () => {
    const hits = parseArxivFeed(SAMPLE_FEED);
    expect(hits).toHaveLength(1);
    const hit = hits[0]!;
    expect(hit.arxivId).toBe('1706.03762');
    expect(hit.version).toBe(7);
    expect(hit.title).toBe('Attention Is All You Need');
    expect(hit.authors).toEqual([
      'Ashish Vaswani',
      'Noam Shazeer',
      'Niki Parmar',
      'Jakob Uszkoreit',
      'Llion Jones',
      'Aidan N. Gomez',
      'Łukasz Kaiser',
      'Illia Polosukhin',
    ]);
    expect(hit.year).toBe(2017);
    expect(hit.published).toBe('2017-06-12');
    expect(hit.updated).toBe('2023-08-02');
    expect(hit.primaryCategory).toBe('cs.CL');
    expect(hit.comment).toBe('15 pages, 5 figures; NeurIPS 2017');
    expect(hit.doi).toBeUndefined();
    expect(hit.url).toBe('https://arxiv.org/abs/1706.03762v7');
  });

  it('keeps explicit arxiv:doi, arxiv:journal_ref, and legacy ids', () => {
    const hits = parseArxivFeed(SAMPLE_FEED_WITH_DOI_AND_REF);
    expect(hits).toEqual([
      {
        arxivId: 'hep-th/9901001',
        version: 2,
        title: 'A & B: Study',
        authors: ["Jane O'Connor"],
        year: 1999,
        published: '1999-01-01',
        primaryCategory: 'hep-th',
        journalRef: 'Phys. Rev. D 60, 010001 (1999)',
        doi: '10.1103/PhysRevD.60.010001',
        url: 'https://arxiv.org/abs/hep-th/9901001v2',
      },
    ]);
  });

  it('rejects HTML / anti-bot pages as BackendUnavailableError', () => {
    expect(() =>
      parseArxivFeed('<!doctype html><html><body>not a bot proof of work</body></html>'),
    ).toThrow(BackendUnavailableError);
  });

  it('surfaces arXiv API error entries as plain errors', () => {
    const errFeed = `<feed xmlns="http://www.w3.org/2005/Atom">
      <entry>
        <id>http://arxiv.org/api/errors#incorrect_id_format</id>
        <title>Error</title>
        <summary>incorrect id format for bad</summary>
      </entry>
    </feed>`;
    expect(() => parseArxivFeed(errFeed)).toThrow(/incorrect id format for bad/);
  });
});

describe('ArxivService.search', () => {
  it('uses id_list for exact arXiv ids and sends polite User-Agent with email only when configured', async () => {
    const seen: Array<{ url: string; ua?: string }> = [];
    const svc = new ArxivService(
      (url, init) => {
        seen.push({ url, ua: init?.headers?.['User-Agent'] });
        return Promise.resolve(okXml(SAMPLE_FEED));
      },
      { contactEmail: 'me@example.org' },
    );
    const hits = await svc.search('arXiv:1706.03762');
    expect(hits).toHaveLength(1);
    const u = new URL(seen[0]!.url);
    expect(u.searchParams.get('id_list')).toBe('1706.03762');
    expect(u.searchParams.get('search_query')).toBeNull();
    expect(seen[0]!.ua).toContain('web-latex-mcp/');
    expect(seen[0]!.ua).toContain('mailto:me@example.org');
  });

  it('builds a clean all: AND search query from free text and clamps maxResults', async () => {
    let seenUrl = '';
    const svc = new ArxivService((url) => {
      seenUrl = url;
      return Promise.resolve(okXml('<feed xmlns="http://www.w3.org/2005/Atom"></feed>'));
    });
    const hits = await svc.search('Attention (Is): All You Need', { maxResults: 99 });
    expect(hits).toEqual([]);
    const u = new URL(seenUrl);
    expect(u.searchParams.get('search_query')).toBe(
      'all:Attention AND all:Is AND all:All AND all:You AND all:Need',
    );
    expect(u.searchParams.get('max_results')).toBe('30');
  });

  it('turns HTTP errors and transport failures into BackendUnavailableError', async () => {
    const rateLimited = new ArxivService(() =>
      Promise.resolve(httpError(429, 'Too Many Requests')),
    );
    await expect(rateLimited.search('resnet')).rejects.toThrow(BackendUnavailableError);
    await expect(rateLimited.search('resnet')).rejects.toThrow(/rate-limits/);

    const offline = new ArxivService(() => Promise.reject(new TypeError('fetch failed')));
    await expect(offline.search('resnet')).rejects.toThrow(BackendUnavailableError);
  });

  it('rejects empty queries', async () => {
    const svc = new ArxivService(() => Promise.reject(new Error('must not fetch')));
    await expect(svc.search('   ')).rejects.toThrow(/empty/);
  });
});

describe('search_arxiv tool contract', () => {
  it('registers search_arxiv and returns only schema-declared keys', async () => {
    const ctx = {
      config: { workspaceRoot: '/tmp/ws', sessionId: 'test-session' },
      credentials: { allSecrets: () => [] },
      arxiv: new ArxivService(() => Promise.resolve(okXml(SAMPLE_FEED))),
    } as unknown as AppContext;
    const server = createServer(ctx);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const { tools } = await client.listTools();
      const tool = tools.find((t) => t.name === 'search_arxiv');
      expect(tool).toBeDefined();
      const res = await client.callTool({
        name: 'search_arxiv',
        arguments: { query: '1706.03762' },
      });
      expect(res.isError).toBeFalsy();
      await expectNoUndeclaredKeys(client, 'search_arxiv', res.structuredContent);
      const sc = res.structuredContent as { count: number; results: Array<{ authors: string[] }> };
      expect(sc.count).toBe(1);
      expect(sc.results[0]?.authors).toHaveLength(8);
    } finally {
      await client.close();
    }
  });
});
