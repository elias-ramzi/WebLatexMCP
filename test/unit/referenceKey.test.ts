import { describe, expect, it } from 'vitest';
import {
  REFERENCE_SOURCES,
  formatRecordKey,
  parseRecordKey,
  type ReferenceSourceId,
} from '../../src/lib/referenceKey.js';

function getThrownMessage(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error('expected function to throw');
}

describe('referenceKey', () => {
  describe('formatRecordKey', () => {
    it('joins source and id with a colon', () => {
      expect(formatRecordKey('crossref', '10.1109/CVPR.2016.90')).toBe(
        'crossref:10.1109/CVPR.2016.90',
      );
      expect(formatRecordKey('openalex', 'W2194775991')).toBe('openalex:W2194775991');
    });
  });

  describe('round-trip', () => {
    const cases: Array<{ source: ReferenceSourceId; id: string }> = [
      { source: 'crossref', id: '10.1109/CVPR.2016.90' },
      { source: 'openalex', id: 'W2194775991' },
    ];
    for (const { source, id } of cases) {
      it(`round-trips a ${source} key`, () => {
        expect(parseRecordKey(formatRecordKey(source, id))).toEqual({ source, id });
      });
    }
  });

  describe('accepted input forms', () => {
    it('parses a crossref-prefixed DOI', () => {
      expect(parseRecordKey('crossref:10.1109/CVPR.2016.90')).toEqual({
        source: 'crossref',
        id: '10.1109/CVPR.2016.90',
      });
    });

    it('parses an openalex-prefixed id', () => {
      expect(parseRecordKey('openalex:W2194775991')).toEqual({
        source: 'openalex',
        id: 'W2194775991',
      });
    });

    it('treats doi: as an alias for crossref', () => {
      expect(parseRecordKey('doi:10.1109/CVPR.2016.90')).toEqual({
        source: 'crossref',
        id: '10.1109/CVPR.2016.90',
      });
    });

    it('parses doi.org and dx.doi.org URLs as crossref', () => {
      expect(parseRecordKey('https://doi.org/10.1109/cvpr.2016.90')).toEqual({
        source: 'crossref',
        id: '10.1109/cvpr.2016.90',
      });
      expect(parseRecordKey('https://dx.doi.org/10.1109/cvpr.2016.90')).toEqual({
        source: 'crossref',
        id: '10.1109/cvpr.2016.90',
      });
    });

    it('parses an api.crossref.org works URL as crossref', () => {
      expect(parseRecordKey('https://api.crossref.org/works/10.1109/CVPR.2016.90')).toEqual({
        source: 'crossref',
        id: '10.1109/CVPR.2016.90',
      });
    });

    it('parses openalex.org and api.openalex.org URLs as openalex', () => {
      expect(parseRecordKey('https://openalex.org/W2194775991')).toEqual({
        source: 'openalex',
        id: 'W2194775991',
      });
      expect(parseRecordKey('https://api.openalex.org/works/W2194775991')).toEqual({
        source: 'openalex',
        id: 'W2194775991',
      });
    });

    it('parses a bare DOI with no prefix as crossref', () => {
      expect(parseRecordKey('10.1109/CVPR.2016.90')).toEqual({
        source: 'crossref',
        id: '10.1109/CVPR.2016.90',
      });
    });

    it('parses a bare openalex id with no prefix as openalex', () => {
      expect(parseRecordKey('W2194775991')).toEqual({ source: 'openalex', id: 'W2194775991' });
    });
  });

  describe('removed DBLP forms', () => {
    it.each([
      'dblp:conf/cvpr/HeZRS16',
      'DBLP:conf/cvpr/HeZRS16',
      'conf/cvpr/HeZRS16',
      'https://dblp.org/rec/conf/cvpr/HeZRS16.html',
      'https://dblp.uni-trier.de/rec/conf/cvpr/HeZRS16.bib',
      'dblp.org/rec/conf/cvpr/HeZRS16.html',
    ])('refuses %s now that DBLP is removed', (input) => {
      expect(() => parseRecordKey(input)).toThrow(/not a valid reference key/);
    });
  });

  describe('path traversal rejection', () => {
    it('rejects .. under every prefix', () => {
      expect(() => parseRecordKey('crossref:../../x')).toThrow();
      expect(() => parseRecordKey('openalex:../x')).toThrow();
    });

    it('rejects .. in a bare key', () => {
      expect(() => parseRecordKey('../../etc/passwd')).toThrow();
    });

    it('rejects .. smuggled in a DOI suffix, prefixed or bare', () => {
      expect(() => parseRecordKey('10.1109/../../secret')).toThrow();
      expect(() => parseRecordKey('doi:10.1109/../../secret')).toThrow();
      expect(() => parseRecordKey('crossref:10.1109/../../secret')).toThrow();
    });
  });

  describe('values just outside every guard', () => {
    it('rejects a W id with trailing letters after the digits', () => {
      expect(() => parseRecordKey('W12a')).toThrow();
    });

    it('rejects a bare W with no digits', () => {
      expect(() => parseRecordKey('W')).toThrow();
    });

    it('rejects a DOI with too few registrant digits', () => {
      expect(() => parseRecordKey('10.1/x')).toThrow();
    });

    it('rejects a DOI containing a space', () => {
      expect(() => parseRecordKey('crossref:10.1109/CVPR 2016.90')).toThrow();
    });

    it('rejects a DOI containing a newline', () => {
      expect(() => parseRecordKey('crossref:10.1109/CVPR\n2016.90')).toThrow();
    });

    it('rejects an unknown prefix and lists the accepted sources in the message', () => {
      expect(() => parseRecordKey('scopus:123')).toThrow();
      const message = getThrownMessage(() => parseRecordKey('scopus:123'));
      for (const source of REFERENCE_SOURCES) {
        expect(message).toContain(source);
      }
      expect(message).not.toContain('dblp');
    });

    it('rejects the empty string', () => {
      expect(() => parseRecordKey('')).toThrow();
    });

    it('rejects a whitespace-only string', () => {
      expect(() => parseRecordKey('   ')).toThrow();
    });
  });

  describe('case-insensitivity', () => {
    it('accepts an uppercase doi: prefix', () => {
      expect(parseRecordKey('DOI:10.1109/CVPR.2016.90')).toEqual({
        source: 'crossref',
        id: '10.1109/CVPR.2016.90',
      });
    });

    it('normalises a lowercase openalex id to uppercase W', () => {
      expect(parseRecordKey('w2194775991')).toEqual({ source: 'openalex', id: 'W2194775991' });
    });
  });

  describe('DOI suffix case preservation', () => {
    it('does not lowercase or uppercase the DOI suffix', () => {
      expect(parseRecordKey('10.1109/CVPR.2016.90')).toEqual({
        source: 'crossref',
        id: '10.1109/CVPR.2016.90',
      });
      expect(parseRecordKey('crossref:10.1109/cvpr.2016.90')).toEqual({
        source: 'crossref',
        id: '10.1109/cvpr.2016.90',
      });
    });
  });
});

describe('crossref keys the server itself emits', () => {
  const dois = [
    '10.1109/CVPR.2016.90',
    '10.1002/(SICI)1097-0142(19960101)77:1<50::AID-CNCR10>3.0.CO;2-#',
    '10.1175/1520-0469(1996)053<0946:X>2.0.CO;2',
    '10.1016/j.foo,2020.01',
    "10.1234/a'b",
    '10.1234/a~b',
    '10.1234/a*b',
    '10.1234/a!b',
    '10.1234/a$b',
    '10.1234/a=b',
    '10.1234/a@b',
    '10.1234/a#b',
    '10.1234/a+b',
    '10.1234/a[b]c',
    '10.1234/a;b:c',
    '10.1234/a_b-c.d/e',
  ];
  for (const doi of dois) {
    it(`round-trips the emitted key for ${doi}`, () => {
      expect(parseRecordKey(formatRecordKey('crossref', doi))).toEqual({
        source: 'crossref',
        id: doi,
      });
    });
  }
});

describe('the DOI allowlist stays closed where it matters', () => {
  it('refuses a percent sign in a DOI, prefixed or bare', () => {
    expect(() => parseRecordKey('crossref:10.1234/a%2e%2e/b')).toThrow();
    expect(() => parseRecordKey('doi:10.1234/a%2e%2e/b')).toThrow();
    expect(() => parseRecordKey('10.1234/a%2e%2e/b')).toThrow();
    expect(() => parseRecordKey('crossref:10.1234/a%20b')).toThrow();
  });

  it('refuses whitespace and control characters in a DOI', () => {
    expect(() => parseRecordKey('crossref:10.1234/a b')).toThrow();
    expect(() => parseRecordKey('crossref:10.1234/a\tb')).toThrow();
    expect(() => parseRecordKey('crossref:10.1234/a\u0000b')).toThrow();
  });
});

describe('URLs on hosts this module does not recognise', () => {
  it('refuses them cleanly', () => {
    expect(() => parseRecordKey('https://evil.com/works/W2194775991')).toThrow();
    expect(() => parseRecordKey('https://doi.org@evil.com/10.1109/CVPR.2016.90')).toThrow();
    expect(() => parseRecordKey('https://doi.org.evil.com/10.1109/CVPR.2016.90')).toThrow();
    expect(() => parseRecordKey('http://evil.com/10.1109/CVPR.2016.90')).toThrow();
  });

  it('says the host is unrecognised and names recognised URLs', () => {
    const message = getThrownMessage(() =>
      parseRecordKey('https://ieeexplore.ieee.org/document/7780459'),
    );
    expect(message).toContain('recognised URL');
    expect(message).toContain('doi.org/<doi>');
    expect(message).toContain('https://ieeexplore.ieee.org/document/7780459');
  });

  it('still accepts every recognised URL form', () => {
    expect(parseRecordKey('https://doi.org/10.1109/CVPR.2016.90')).toEqual({
      source: 'crossref',
      id: '10.1109/CVPR.2016.90',
    });
    expect(parseRecordKey('https://dx.doi.org/10.1109/CVPR.2016.90').source).toBe('crossref');
    expect(parseRecordKey('https://api.crossref.org/works/10.1109/CVPR.2016.90')).toEqual({
      source: 'crossref',
      id: '10.1109/CVPR.2016.90',
    });
    expect(parseRecordKey('https://openalex.org/W2194775991')).toEqual({
      source: 'openalex',
      id: 'W2194775991',
    });
    expect(parseRecordKey('https://api.openalex.org/works/W2194775991')).toEqual({
      source: 'openalex',
      id: 'W2194775991',
    });
  });
});

describe('a URL path the parser would silently rewrite', () => {
  it('refuses dot segments rather than normalising them into a different, valid key', () => {
    expect(() => parseRecordKey('https://doi.org/10.1109/%2e%2e/%2e%2e/x')).toThrow();
    expect(() => parseRecordKey('https://doi.org/10.1109/%2E%2E/x')).toThrow();
    expect(() => parseRecordKey('https://doi.org/10.1109/../../x')).toThrow();
    expect(() => parseRecordKey('https://doi.org/10.1109/./x')).toThrow();
    expect(() => parseRecordKey('https://doi.org/10.1109/..%2f..%2fx')).toThrow();
  });

  it('refuses them on a recognised host reached over a non-http scheme', () => {
    expect(() => parseRecordKey('ftp://doi.org/10.1109/%2e%2e/x')).toThrow();
    expect(() => parseRecordKey('ws://api.openalex.org/works/W2194775991')).toThrow(
      /not a valid reference key/,
    );
  });
});

describe('DOI URL fragment/query, schemeless spellings, and trailing dots', () => {
  it('refuses a DOI URL carrying a fragment or query rather than truncating the DOI', () => {
    const doi = '10.1002/(SICI)1097-0142(19960101)77:1<50::AID-CNCR10>3.0.CO;2-#';
    expect(() => parseRecordKey(`https://doi.org/${doi}`)).toThrow(/not a valid reference key/);
    expect(() => parseRecordKey(`https://api.crossref.org/works/${doi}`)).toThrow(
      /not a valid reference key/,
    );
    expect(() => parseRecordKey('https://doi.org/10.1234/a?b=c')).toThrow(
      /not a valid reference key/,
    );
    expect(() => parseRecordKey('https://api.crossref.org/works/10.1234/a?b=c')).toThrow(
      /not a valid reference key/,
    );
    expect(parseRecordKey(`crossref:${doi}`)).toEqual({ source: 'crossref', id: doi });
    expect(parseRecordKey(doi)).toEqual({ source: 'crossref', id: doi });
  });

  it('parses the schemeless spellings the error message advertises', () => {
    expect(parseRecordKey('doi.org/10.1109/CVPR.2016.90')).toEqual({
      source: 'crossref',
      id: '10.1109/CVPR.2016.90',
    });
    expect(parseRecordKey('api.crossref.org/works/10.1109/CVPR.2016.90')).toEqual({
      source: 'crossref',
      id: '10.1109/CVPR.2016.90',
    });
    expect(parseRecordKey('openalex.org/W2194775991')).toEqual({
      source: 'openalex',
      id: 'W2194775991',
    });
    expect(() => parseRecordKey('evil.com/rec/conf/x/y')).toThrow(/not a valid reference key/);
  });

  it('routes a trailing-dot FQDN normally and refuses doubled dots', () => {
    expect(parseRecordKey('doi.org./10.1109/CVPR.2016.90')).toEqual({
      source: 'crossref',
      id: '10.1109/CVPR.2016.90',
    });
    expect(parseRecordKey('https://doi.org./10.1109/CVPR.2016.90')).toEqual({
      source: 'crossref',
      id: '10.1109/CVPR.2016.90',
    });
    expect(parseRecordKey('https://openalex.org./W2194775991')).toEqual({
      source: 'openalex',
      id: 'W2194775991',
    });
    expect(() => parseRecordKey('https://doi.org../10.1109/CVPR.2016.90')).toThrow(
      /not a valid reference key/,
    );
  });
});

describe('single-dot segments and dots inside segments', () => {
  it('refuses a dot segment on DOI routes', () => {
    expect(() => parseRecordKey('crossref:10.1234/./x')).toThrow(/not a valid reference key/);
    expect(() => parseRecordKey('10.1234/./x')).toThrow(/not a valid reference key/);
    expect(() => parseRecordKey('doi:10.1234/./x')).toThrow(/not a valid reference key/);
    expect(() => parseRecordKey('10.1234/x/.')).toThrow(/not a valid reference key/);
    expect(() => parseRecordKey('crossref:10.1234/../x')).toThrow(/not a valid reference key/);
    expect(() => parseRecordKey('doi:10.1234/../x')).toThrow(/not a valid reference key/);
    expect(() => parseRecordKey('10.1234/../x')).toThrow(/not a valid reference key/);
  });

  it('leaves a dot *inside* a segment alone', () => {
    expect(parseRecordKey('10.1109/CVPR.2016.90')).toEqual({
      source: 'crossref',
      id: '10.1109/CVPR.2016.90',
    });
    expect(parseRecordKey('https://doi.org/10.1109/CVPR.2016.90')).toEqual({
      source: 'crossref',
      id: '10.1109/CVPR.2016.90',
    });
    const sici = '10.1002/(SICI)1097-0142(19960101)77:1<50::AID-CNCR10>3.0.CO;2-#';
    expect(parseRecordKey(`crossref:${sici}`)).toEqual({ source: 'crossref', id: sici });
    expect(parseRecordKey(sici)).toEqual({ source: 'crossref', id: sici });
  });
});
