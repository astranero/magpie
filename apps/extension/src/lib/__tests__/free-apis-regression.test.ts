import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { searchFreeAPIs, searchFreeAPIsHighQuality } from '../free-apis';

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
});
