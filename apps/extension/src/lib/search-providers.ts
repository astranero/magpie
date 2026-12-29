// ─────────────────────────────────────────────
// Pluggable web-search providers ("Research APIs")
// ─────────────────────────────────────────────
// Users can link their own search API keys (Config → Research APIs). When a
// key is present, the web agent queries that provider instead of the fragile
// DDG-scrape fallback chain — better results, no anti-bot roulette. Keys are
// tried in order; the first configured provider that answers wins. No keys →
// the built-in DDG/Jina path runs unchanged.

export interface SearchApiKeys {
  tavily?: string;
  brave?: string;
  serper?: string;
  /** Jina AI key — optional. Jina search works keyless (rate-limited); a free
   *  key (jina.ai) just raises the limit. */
  jina?: string;
  /** Trustpilot API key — free from developers.trustpilot.com. Searches
   *  product/service reviews. */
  trustpilot?: string;
  /** YouTube Data API v3 key — free from Google Cloud Console. Searches
   *  video comments and discussions. */
  youtube?: string;
  /** Reddit OAuth2 client ID — free, register script app at
   *  reddit.com/prefs/apps */
  redditId?: string;
  /** Reddit OAuth2 client secret (same app). */
  redditSecret?: string;
  /** GitHub personal access token (classic or fine-grained) — for
   *  authenticated repo access and higher API rate limits. */
  github?: string;
}

/** A search result. `snippet` is the provider's own summary — rich enough for
 *  a chat answer WITHOUT fetching the page, which is what keeps the web
 *  fallback fast. DDG's keyless scrape yields url-only hits (snippet ''). */
export interface SearchHit {
  url: string;
  title?: string;
  snippet?: string;
}

export async function getSearchApiKeys(): Promise<SearchApiKeys> {
  try {
    const s = await chrome.storage.local.get(['searchApiKeys']);
    return (s.searchApiKeys as SearchApiKeys) || {};
  } catch {
    return {};
  }
}

export async function saveSearchApiKeys(keys: SearchApiKeys): Promise<void> {
  await chrome.storage.local.set({ searchApiKeys: keys });
}

async function tavilySearch(key: string, query: string, maxResults: number, signal?: AbortSignal): Promise<SearchHit[]> {
  const res = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${key}` },
    body: JSON.stringify({ query, max_results: maxResults, search_depth: 'basic' })
  });
  if (!res.ok) throw new Error(`Tavily ${res.status}`);
  const data = await res.json();
  return (data.results || [])
    .map((r: any) => ({ url: r.url, title: r.title, snippet: r.content }))
    .filter((h: SearchHit) => h.url);
}

async function braveSearch(key: string, query: string, maxResults: number, signal?: AbortSignal): Promise<SearchHit[]> {
  const res = await fetch(
    `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${Math.min(maxResults, 20)}`,
    { signal, headers: { 'Accept': 'application/json', 'X-Subscription-Token': key } }
  );
  if (!res.ok) throw new Error(`Brave ${res.status}`);
  const data = await res.json();
  return (data.web?.results || [])
    .map((r: any) => ({ url: r.url, title: r.title, snippet: r.description }))
    .filter((h: SearchHit) => h.url);
}

async function serperSearch(key: string, query: string, maxResults: number, signal?: AbortSignal): Promise<SearchHit[]> {
  const res = await fetch('https://google.serper.dev/search', {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json', 'X-API-KEY': key },
    body: JSON.stringify({ q: query, num: Math.min(maxResults, 20) })
  });
  if (!res.ok) throw new Error(`Serper ${res.status}`);
  const data = await res.json();
  return (data.organic || [])
    .map((r: any) => ({ url: r.link, title: r.title, snippet: r.snippet }))
    .filter((h: SearchHit) => h.url);
}

/**
 * Jina AI search (s.jina.ai) — a real search API that works KEYLESS (rate
 * limited; a free key raises the limit). Far better relevance/quality than
 * scraping DuckDuckGo's anti-bot'd HTML, and it returns clean titles +
 * descriptions. `X-Respond-With: no-content` skips full-page bodies so it's a
 * fast SERP-style call feeding the snippet-first path. Used as the keyless
 * default before the DDG fallback.
 */
export async function jinaWebSearch(query: string, maxResults: number, signal?: AbortSignal, key?: string): Promise<SearchHit[]> {
  const headers: Record<string, string> = {
    'Accept': 'application/json',
    'X-Respond-With': 'no-content',
  };
  if (key) headers['Authorization'] = `Bearer ${key}`;
  const res = await fetch(`https://s.jina.ai/?q=${encodeURIComponent(query)}`, { headers, signal });
  if (!res.ok) throw new Error(`Jina search ${res.status}`);
  const data = await res.json();
  return (data?.data || [])
    .slice(0, maxResults)
    .map((r: any) => ({ url: r.url, title: r.title, snippet: r.description || r.content }))
    .filter((h: SearchHit) => h.url);
}

function buildAbortError(signal?: AbortSignal): unknown {
  if (signal?.reason !== undefined) return signal.reason;
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted || (err as { name?: string })?.name === 'AbortError');
}

function buildProviderAttempts(
  keys: SearchApiKeys,
  query: string,
  maxResults: number,
  signal?: AbortSignal
): Array<[string, () => Promise<SearchHit[]>]> {
  const attempts: Array<[string, () => Promise<SearchHit[]>]> = [];
  if (keys.tavily) attempts.push(['Tavily', () => tavilySearch(keys.tavily!, query, maxResults, signal)]);
  if (keys.brave) attempts.push(['Brave', () => braveSearch(keys.brave!, query, maxResults, signal)]);
  if (keys.serper) attempts.push(['Serper', () => serperSearch(keys.serper!, query, maxResults, signal)]);
  return attempts;
}

/**
 * Search using the user's linked providers. Returns hits (with the provider's
 * own snippet) so callers can answer without fetching pages. Returns [] when no
 * provider is configured or every configured provider failed — callers fall
 * back to Jina search, then the DDG scrape chain.
 */
export async function searchWithProviders(query: string, maxResults: number, signal?: AbortSignal): Promise<SearchHit[]> {
  if (signal?.aborted) throw buildAbortError(signal);
  const keys = await getSearchApiKeys();
  if (signal?.aborted) throw buildAbortError(signal);

  for (const [name, run] of buildProviderAttempts(keys, query, maxResults, signal)) {
    if (signal?.aborted) throw buildAbortError(signal);
    try {
      const hits = await run();
      if (hits.length > 0) return hits;
    } catch (e) {
      if (isAbortError(e, signal)) throw e;
      console.warn('%s search failed for "%s"', name, query, e);
    }
  }
  return [];
}
