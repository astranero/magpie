import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  searchFreeAPIs,
  searchFreeAPIsHighQuality,
  stackExchangeSearch,
  clinicalTrialsSearch,
  biorxivSearch,
  trustpilotSearch,
  triviaSearch,
} from '../free-apis';

const HIGH_HOSTS = [
  'en.wikipedia.org',
  'www.wikidata.org',
  'eutils.ncbi.nlm.nih.gov',
  'clinicaltrials.gov',
  'api.biorxiv.org',
  'rest.uniprot.org',
  'api.stackexchange.com',
];

const MEDIUM_HOSTS = [
  'api.github.com',
  'www.reddit.com',
  'oauth.reddit.com',
  'openlibrary.org',
  'hn.algolia.com',
  'nominatim.openstreetmap.org',
];

const LOW_HOSTS = [
  'api.trustpilot.com',
  'www.googleapis.com',
];

function emptyOkResponse() {
  return new Response(JSON.stringify({}), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('searchFreeAPIs quality-tier filtering', () => {
  const origFetch = globalThis.fetch;
  const origChrome = (globalThis as any).chrome;

  beforeEach(() => {
    (globalThis as any).chrome = {
      storage: {
        local: {
          get: vi.fn(async () => ({
            searchApiKeys: {
              trustpilot: 'tp-key',
              youtube: 'yt-key',
              redditId: 'rid',
              redditSecret: 'rsec',
            },
          })),
        },
      },
    };
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    (globalThis as any).chrome = origChrome;
    vi.restoreAllMocks();
  });

  it('searchFreeAPIsHighQuality only queries high-tier APIs and never medium or low', async () => {
    const calledHosts: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      calledHosts.push(new URL(String(input)).hostname);
      return emptyOkResponse();
    }) as any;

    const hits = await searchFreeAPIsHighQuality('crispr');
    expect(hits).toEqual([]);
    expect(calledHosts.length).toBeGreaterThan(0);
    for (const host of calledHosts) {
      expect(HIGH_HOSTS).toContain(host);
      expect(MEDIUM_HOSTS).not.toContain(host);
      expect(LOW_HOSTS).not.toContain(host);
    }
  });

  it('minTier="medium" tries high-tier APIs first instead of skipping them', async () => {
    const calledHosts: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const host = new URL(String(input)).hostname;
      calledHosts.push(host);
      if (host === 'en.wikipedia.org') {
        return new Response(
          JSON.stringify(['crispr', ['CRISPR'], ['Gene editing'], ['https://en.wikipedia.org/wiki/CRISPR']]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return emptyOkResponse();
    }) as any;

    const hits = await searchFreeAPIs('crispr', undefined, 'medium');
    expect(hits).toHaveLength(1);
    expect(hits[0].url).toBe('https://en.wikipedia.org/wiki/CRISPR');
    expect(calledHosts).toEqual(['en.wikipedia.org']);
  });

  it('minTier="medium" falls back to medium-tier APIs when high returns empty, and excludes low-tier', async () => {
    const calledHosts: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      calledHosts.push(new URL(String(input)).hostname);
      return emptyOkResponse();
    }) as any;

    const hits = await searchFreeAPIs('crispr', undefined, 'medium');
    expect(hits).toEqual([]);
    expect(calledHosts).toContain('en.wikipedia.org');
    expect(calledHosts).toContain('api.github.com');
    for (const host of calledHosts) {
      expect(LOW_HOSTS).not.toContain(host);
    }
  });

  it('default minTier ("low") includes high, medium, and low tiers in priority order', async () => {
    const calledHosts: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      calledHosts.push(new URL(String(input)).hostname);
      return emptyOkResponse();
    }) as any;

    await searchFreeAPIs('crispr');
    const wikiIdx = calledHosts.indexOf('en.wikipedia.org');
    const githubIdx = calledHosts.indexOf('api.github.com');
    const trustpilotIdx = calledHosts.indexOf('api.trustpilot.com');
    expect(wikiIdx).toBeGreaterThanOrEqual(0);
    expect(githubIdx).toBeGreaterThan(wikiIdx);
    expect(trustpilotIdx).toBeGreaterThan(githubIdx);
  });

  it('stackExchangeSearch aborts immediately instead of swallowing AbortError and querying remaining sites', async () => {
    const ac = new AbortController();
    const fetchMock = vi.fn(async () => {
      ac.abort();
      throw new DOMException('Aborted', 'AbortError');
    });
    globalThis.fetch = fetchMock as any;

    await expect(stackExchangeSearch('typescript', ac.signal)).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('searchFreeAPIs aborts immediately instead of swallowing AbortError and querying remaining APIs', async () => {
    const ac = new AbortController();
    const fetchMock = vi.fn(async () => {
      ac.abort();
      throw new DOMException('Aborted', 'AbortError');
    });
    globalThis.fetch = fetchMock as any;

    await expect(searchFreeAPIs('crispr', ac.signal)).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const preAborted = new AbortController();
    preAborted.abort();
    const fetchMock2 = vi.fn();
    globalThis.fetch = fetchMock2 as any;
    await expect(searchFreeAPIs('crispr', preAborted.signal)).rejects.toThrow();
    expect(fetchMock2).not.toHaveBeenCalled();
  });

  it('clinicalTrialsSearch uses valid LastUpdatePostDate:desc sort, avoids NCTNCT duplication, and skips entries without nctId', async () => {
    const calledUrls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      calledUrls.push(String(input));
      return new Response(JSON.stringify({
        studies: [
          {
            protocolSection: {
              identificationModule: { nctId: 'NCT01234567', briefTitle: 'Trial A' },
              statusModule: { overallStatus: 'RECRUITING' },
            },
          },
          {
            protocolSection: {
              identificationModule: { briefTitle: 'Missing NCT ID' },
              statusModule: { overallStatus: 'COMPLETED' },
            },
          },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as any;

    const hits = await clinicalTrialsSearch('glioblastoma');
    expect(calledUrls[0]).toContain('sort=LastUpdatePostDate:desc');
    expect(calledUrls[0]).not.toContain('@lastupdat');
    expect(hits).toEqual([
      {
        url: 'https://clinicaltrials.gov/study/NCT01234567',
        title: 'Trial A',
        snippet: 'NCT01234567 · RECRUITING',
      },
    ]);
  });

  it('biorxivSearch requests /0/json format and reads p.authors for snippet', async () => {
    const calledUrls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      calledUrls.push(String(input));
      return new Response(JSON.stringify({
        collection: [
          {
            doi: '10.1101/2026.01.01.123456',
            title: 'CRISPR base editing dynamics',
            abstract: 'Study of CRISPR kinetics.',
            category: 'genetics',
            authors: 'Doe, J.; Smith, A.',
            date: '2026-01-01',
          },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as any;

    const hits = await biorxivSearch('crispr');
    expect(calledUrls[0]).toMatch(/\/0\/json$/);
    expect(hits).toEqual([
      {
        url: 'https://www.biorxiv.org/content/10.1101/2026.01.01.123456',
        title: 'CRISPR base editing dynamics',
        snippet: 'genetics · Doe, J.; Smith, A. · 2026-01-01',
      },
    ]);
  });

  it('trustpilotSearch includes tier and source fields and skips results with empty websiteUrl', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.includes('/find?')) {
        return new Response(JSON.stringify({ id: 'bu-1', name: 'Acme', websiteUrl: 'acme.com' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({
        reviews: [{ stars: 5, title: 'Great', text: 'Works well.' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as any;

    const hits = await trustpilotSearch('acme.com', undefined, 'tp-key');
    expect(hits).toEqual([
      {
        url: 'https://www.trustpilot.com/review/acme.com',
        title: 'Acme — 5/5 review',
        snippet: 'Great: Works well.',
        tier: 'low',
        source: 'trustpilot',
      },
    ]);

    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ id: 'bu-2', name: 'NoSite', websiteUrl: '' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    ) as any;
    expect(await trustpilotSearch('nosite', undefined, 'tp-key')).toEqual([]);
  });

  it('triviaSearch decodes HTML entities and returns a valid reference url', async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({
        results: [
          {
            question: 'What&#039;s the capital of &quot;France&quot; &amp; &lt;EU&gt;?',
            correct_answer: 'Paris &amp; &quot;City of Light&quot;',
            incorrect_answers: ['Lyon&#039;s', 'Nice'],
          },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    ) as any;

    const hits = await triviaSearch('geography');
    expect(hits).toHaveLength(1);
    expect(hits[0].url).toBe('https://opentdb.com/');
    expect(hits[0].title).toBe('What\'s the capital of "France" & <EU>?');
    expect(hits[0].snippet).toBe('Answer: Paris & "City of Light" | Options: Paris & "City of Light", Lyon\'s, Nice');
  });
});
