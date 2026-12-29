import { sendToOffscreen } from '../../lib/offscreen-client';
import { getPage, savePage } from '../../lib/research-store';
import { checkContentQuality, extractDoi } from '../../lib/quality-gate';
import { searchWithProviders, jinaWebSearch, getSearchApiKeys, type SearchHit } from '../../lib/search-providers';
import { searchFreeAPIs } from '../../lib/free-apis';
import { crumb } from '../../lib/crash-log';
import { sanitizeHostFilter } from '../../lib/prompt-guard';
import { runSlidingWindow, selectSearchCandidates, type SearchCandidate } from '../../lib/research-perf';
import { recoverViaDoi } from './academic-api';
import {
  extractSearchUrls,
  FETCH_HEADERS,
  fetchText,
  isJinaEnabled,
  parseHtmlOffscreen,
} from './fetch-utils';
import { indexResearchDoc } from './indexing';
import {
  getActiveLimits,
  getActiveQuality,
  getOffscreenHeap,
  throwIfAborted,
  yieldToEventLoop,
} from './runtime-state';
import { CLOUDFLARE_GATED, HIGH_QUALITY_DOMAINS, isJunkUrl, sourceTier } from './sources';
import type { AgentLabel, AgentOutcome, ParsedPage, SourceRecord } from './types';

function isHighQualityUrl(url: string): boolean {
  return HIGH_QUALITY_DOMAINS.test(url) || Boolean(extractDoi(url)) || /arxiv\.org/i.test(url);
}

function sortHitsByQuality(hits: SearchHit[], limit: number): SearchHit[] {
  const pool = getActiveQuality() === 'high'
    ? hits.filter(h => isHighQualityUrl(h.url))
    : [...hits];
  return pool
    .sort((a, b) => (HIGH_QUALITY_DOMAINS.test(a.url) ? 0 : 1) - (HIGH_QUALITY_DOMAINS.test(b.url) ? 0 : 1))
    .slice(0, limit);
}

async function trySearchProviders(query: string, signal?: AbortSignal): Promise<SearchHit[] | null> {
  const limits = getActiveLimits();
  try {
    const hits = await searchWithProviders(query, limits.urlsPerQuery * 2, signal);
    throwIfAborted(signal);
    const sorted = sortHitsByQuality(hits, limits.urlsPerQuery);
    return sorted.length > 0 ? sorted : null;
  } catch (e) {
    if (signal?.aborted) throw e;
    console.warn('Search providers failed, falling back to Jina search', e);
    return null;
  }
}

async function tryJinaSearch(query: string, signal?: AbortSignal): Promise<SearchHit[] | null> {
  const limits = getActiveLimits();
  try {
    const keys = await getSearchApiKeys();
    throwIfAborted(signal);
    if (!keys.jina || !(await isJinaEnabled())) return null;
    const hits = await jinaWebSearch(query, limits.urlsPerQuery * 2, signal, keys.jina);
    throwIfAborted(signal);
    const sorted = sortHitsByQuality(hits, limits.urlsPerQuery);
    return sorted.length > 0 ? sorted : null;
  } catch (e) {
    if (signal?.aborted) throw e;
    console.warn('Jina search failed, falling back to free APIs + DDG chain', e);
    return null;
  }
}

async function tryFreeApiSearch(query: string, signal?: AbortSignal): Promise<SearchHit[] | null> {
  const limits = getActiveLimits();
  try {
    const minTier = getActiveQuality() === 'high' ? 'high' : 'medium';
    const hits = await searchFreeAPIs(query, signal, minTier);
    throwIfAborted(signal);
    const sorted = sortHitsByQuality(hits, limits.urlsPerQuery);
    return sorted.length > 0 ? sorted : null;
  } catch (e) {
    if (signal?.aborted) throw e;
    console.warn('Free API search failed, falling back to DDG scrape chain', e);
    return null;
  }
}

async function tryFetchSearchUrls(
  url: string,
  timeoutMs: number,
  logMsg: string | null,
  signal?: AbortSignal
): Promise<Set<string>> {
  try {
    return extractSearchUrls(await fetchText(url, timeoutMs, signal));
  } catch (e) {
    if (signal?.aborted) throw e;
    if (logMsg) console.warn('%s', logMsg, e);
    return new Set<string>();
  }
}

async function fetchDdgUrls(query: string, signal?: AbortSignal): Promise<Set<string>> {
  throwIfAborted(signal);
  const ddgUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  let urls = await tryFetchSearchUrls(ddgUrl, 10000, `Direct web search failed for query: ${query}`, signal);
  throwIfAborted(signal);
  if (urls.size > 0 || !(await isJinaEnabled())) return urls;

  urls = await tryFetchSearchUrls(`https://r.jina.ai/${ddgUrl}`, 20000, `Jina-proxied web search failed for query: ${query}`, signal);
  throwIfAborted(signal);
  if (urls.size > 0 || !/\bsite:\S+/i.test(query)) return urls;

  const bare = query.replace(/\bsite:\S+\s*/gi, '').trim();
  if (bare.length <= 3) return urls;
  const bareUrl = `https://r.jina.ai/https://html.duckduckgo.com/html/?q=${encodeURIComponent(bare)}`;
  return tryFetchSearchUrls(bareUrl, 20000, null, signal);
}

function rankDdgUrls(urls: Set<string>, query: string): SearchHit[] {
  const limits = getActiveLimits();
  let pool = [...urls];
  if (getActiveQuality() === 'high') {
    const kept = pool.filter(isHighQualityUrl);
    if (kept.length !== pool.length) {
      console.log('[QUALITY] high-only: kept', kept.length, '/', pool.length, 'URLs for query:', query);
    }
    pool = kept;
  }
  const sorted = pool.sort((a, b) => (HIGH_QUALITY_DOMAINS.test(a) ? 0 : 1) - (HIGH_QUALITY_DOMAINS.test(b) ? 0 : 1));
  return sorted.slice(0, limits.urlsPerQuery).map(url => ({ url }));
}

/** Tab-free web search across providers, Jina, free APIs, and DDG scrape chain. */
export async function performWebSearch(query: string, signal?: AbortSignal): Promise<SearchHit[]> {
  throwIfAborted(signal);
  const fromProviders = await trySearchProviders(query, signal);
  if (fromProviders) return fromProviders;
  throwIfAborted(signal);
  const fromJina = await tryJinaSearch(query, signal);
  if (fromJina) return fromJina;
  throwIfAborted(signal);
  const fromFree = await tryFreeApiSearch(query, signal);
  if (fromFree) return fromFree;
  throwIfAborted(signal);
  const urls = await fetchDdgUrls(query, signal);
  return rankDdgUrls(urls, query);
}

function resolveNewsLocale(): { hl: string; gl: string; ceid: string } {
  let hl = 'en-US', gl = 'US', ceid = 'US:en';
  try {
    const ui = chrome.i18n?.getUILanguage?.() || 'en-US';
    const [lang, region] = ui.split('-');
    if (lang && lang !== 'en') {
      const reg = region || lang.toUpperCase();
      hl = ui;
      gl = reg;
      ceid = `${reg}:${lang}`;
    }
  } catch { /* keep en-US */ }
  return { hl, gl, ceid };
}

/** News discovery via Google News RSS (keyless). */
async function searchGoogleNewsRss(query: string, signal?: AbortSignal): Promise<string[]> {
  throwIfAborted(signal);
  const limits = getActiveLimits();
  try {
    const { hl, gl, ceid } = resolveNewsLocale();
    const xml = await fetchText(
      `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=${hl}&gl=${gl}&ceid=${encodeURIComponent(ceid)}`,
      10000,
      signal
    );
    const urls: string[] = [];
    const itemRegex = /<item>[\s\S]*?<link>([\s\S]*?)<\/link>[\s\S]*?<\/item>/g;
    let m: RegExpExecArray | null;
    while ((m = itemRegex.exec(xml)) !== null && urls.length < limits.newsMax) {
      const link = m[1].trim();
      if (link.startsWith('http')) urls.push(link);
    }
    return urls;
  } catch (e) {
    if (signal?.aborted) throw e;
    console.warn('Google News RSS failed for query:', query, e);
    return [];
  }
}

async function resolveGoogleNewsRedirect(url: string, signal?: AbortSignal): Promise<string> {
  if (!/news\.google\.com\/rss\//i.test(url)) return url;
  try {
    const timeout = AbortSignal.timeout(8000);
    const reqSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const res = await fetch(url, { redirect: 'follow', signal: reqSignal, headers: FETCH_HEADERS });
    const finalUrl = res.ok && res.url && !/news\.google\.com/i.test(res.url) ? res.url : url;
    res.body?.cancel?.().catch(() => {});
    return finalUrl;
  } catch (e) {
    if (signal?.aborted) throw e;
  }
  return url;
}

async function tryJinaReader(url: string, signal?: AbortSignal): Promise<ParsedPage | null> {
  if (/news\.google\.com/i.test(url) || !(await isJinaEnabled())) return null;
  try {
    const md = await fetchText(`https://r.jina.ai/${url}`, 8000, signal);
    const cleaned = md.trim();
    if (cleaned.length <= 200) return null;
    const titleMatch = cleaned.match(/^Title:\s*(.+)$/m);
    const bodyIdx = cleaned.indexOf('Markdown Content:');
    const body = bodyIdx !== -1 ? cleaned.slice(bodyIdx + 'Markdown Content:'.length).trim() : cleaned;
    return {
      title: titleMatch?.[1]?.trim() || url,
      markdown: body,
      wordCount: body.split(/\s+/).filter(Boolean).length,
    };
  } catch (e) {
    if (signal?.aborted) throw e;
    console.warn('Jina Reader failed, falling back:', url, e);
    return null;
  }
}

async function tryLocalHtmlScrape(url: string, signal?: AbortSignal): Promise<ParsedPage | null> {
  if (/\.pdf($|\?)/i.test(url)) return null;
  try {
    const html = await fetchText(url, 15000, signal);
    crumb('scrape', 'offscreen html parse', { kb: Math.round(html.length / 1024), url: url.slice(0, 70) });
    return await parseHtmlOffscreen(html, url);
  } catch (e) {
    if (signal?.aborted) throw e;
    console.warn('Failed to fetch URL:', url, e);
    return null;
  }
}

async function applyQualityGateOrRecover(
  parsed: ParsedPage | null,
  url: string,
  signal?: AbortSignal
): Promise<ParsedPage | null> {
  const gate = parsed ? checkContentQuality(parsed.markdown, parsed.title) : { pass: false, reason: 'unreachable' };
  if (gate.pass) return parsed;
  const doi = extractDoi(url);
  if (doi) {
    const recovered = await recoverViaDoi(doi, url, signal);
    if (recovered) {
      console.log('[GATE] Rejected URL recovered via DOI:', url, gate.reason, doi);
      return recovered;
    }
  }
  if (parsed) console.warn('[GATE] Rejected URL:', url, gate.reason);
  return null;
}

/** Fetch a page (or recover Cloudflare-gated DOI) and convert it to Markdown. */
export async function scrapeUrl(url: string, signal?: AbortSignal): Promise<ParsedPage | null> {
  const resolvedUrl = await resolveGoogleNewsRedirect(url, signal);
  if (CLOUDFLARE_GATED.test(resolvedUrl)) {
    const doi = extractDoi(resolvedUrl);
    return doi ? recoverViaDoi(doi, resolvedUrl, signal) : null;
  }
  let parsed = await tryJinaReader(resolvedUrl, signal);
  if (!parsed) parsed = await tryLocalHtmlScrape(resolvedUrl, signal);
  return applyQualityGateOrRecover(parsed, resolvedUrl, signal);
}

function makeHostMatcher(restrictToHost?: string): (u: string) => boolean {
  const cleaned = restrictToHost?.trim().toLowerCase();
  if (!cleaned) return () => true;
  const base = cleaned.replace(/^www\./, '');
  return (u: string): boolean => {
    try {
      const h = new URL(u).hostname.toLowerCase().replace(/^www\./, '');
      return h === base || h.endsWith('.' + base);
    } catch {
      return false;
    }
  };
}

function createDeadlineController(deadlineMs: number, signal?: AbortSignal): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const ac = new AbortController();
  const deadline = setTimeout(() => ac.abort(new Error('web-fallback deadline')), deadlineMs);
  const onAbort = () => ac.abort(signal?.reason ?? new Error('AbortError'));
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: ac.signal,
    cleanup: () => {
      clearTimeout(deadline);
      signal?.removeEventListener('abort', onAbort);
    },
  };
}

function collectGoodSnippets(
  hits: SearchHit[],
  maxCount: number,
  perDocChars: number,
  sources: { title: string; url: string }[],
  blocks: string[]
): void {
  const GOOD_SNIPPET = 120;
  for (const h of hits.filter(x => (x.snippet || '').trim().length >= GOOD_SNIPPET).slice(0, maxCount)) {
    const n = sources.length + 1;
    sources.push({ title: h.title || h.url, url: h.url });
    blocks.push(`[W${n}] ${h.title || h.url}\nURL: ${h.url}\n${(h.snippet || '').trim().slice(0, perDocChars)}`);
  }
}

async function scrapeFallbackHits(opts: {
  hits: SearchHit[];
  maxFetch: number;
  perDocChars: number;
  signal: AbortSignal;
  onStatus?: (s: string) => void;
  sources: { title: string; url: string }[];
  blocks: string[];
}): Promise<void> {
  const GOOD_SNIPPET = 120;
  const toScrape = opts.hits.filter(h => (h.snippet || '').trim().length < GOOD_SNIPPET).slice(0, opts.maxFetch);
  if (toScrape.length === 0) return;
  opts.onStatus?.(`Reading ${toScrape.length} page${toScrape.length === 1 ? '' : 's'}…`);
  const parsed = await Promise.all(toScrape.map(h => scrapeUrl(h.url, opts.signal).catch(() => null)));
  toScrape.forEach((h, i) => {
    const p = parsed[i];
    if (!p || !p.markdown.trim()) return;
    const n = opts.sources.length + 1;
    opts.sources.push({ title: p.title || h.url, url: h.url });
    opts.blocks.push(`[W${n}] ${p.title || h.url}\nURL: ${h.url}\n${p.markdown.trim().slice(0, opts.perDocChars)}`);
  });
}

/** One-shot web gather for an interactive chat turn (numbered `[W#]` excerpts). */
export async function gatherWebSnippets(
  query: string,
  opts: { signal?: AbortSignal; onStatus?: (s: string) => void; deadlineMs?: number; restrictToHost?: string } = {}
): Promise<{ context: string; sources: { title: string; url: string }[] }> {
  const { signal, onStatus, deadlineMs = 10000, restrictToHost } = opts;
  const onHost = makeHostMatcher(restrictToHost);
  const safeRestrictHost = sanitizeHostFilter(restrictToHost);
  const effectiveQuery = safeRestrictHost ? 'site:' + safeRestrictHost + ' ' + query : query;

  const MAX_FETCH = 2;
  const PER_DOC_CHARS = 1500;
  const blocks: string[] = [];
  const sources: { title: string; url: string }[] = [];
  const { signal: inner, cleanup } = createDeadlineController(deadlineMs, signal);

  try {
    onStatus?.('Searching the web…');
    const hits = (await performWebSearch(effectiveQuery, inner)).filter(h => onHost(h.url));
    if (hits.length > 0) {
      onStatus?.(`Found ${hits.length} result${hits.length === 1 ? '' : 's'}…`);
      collectGoodSnippets(hits, MAX_FETCH + 2, PER_DOC_CHARS, sources, blocks);
      if (blocks.length < 2) {
        await scrapeFallbackHits({ hits, maxFetch: MAX_FETCH, perDocChars: PER_DOC_CHARS, signal: inner, onStatus, sources, blocks });
      }
    }
  } catch (e) {
    if (signal?.aborted) throw e;
    console.warn('[chat web] search/scrape failed', e);
  } finally {
    cleanup();
  }

  return { context: blocks.join('\n\n---\n\n'), sources };
}

export interface ScrapeUrlListOptions {
  projectId: string;
  urls: Iterable<string>;
  onProgress: (s: string) => void;
  signal?: AbortSignal;
  label: AgentLabel;
  maxSources?: number;
}

async function fetchOrLoadCachedPage(
  url: string,
  label: AgentLabel,
  idx: number,
  total: number,
  onProgress: (s: string) => void,
  signal?: AbortSignal
): Promise<{ title?: string; markdown?: string; fromCache: boolean }> {
  const cached = await getPage(url).catch(() => null);
  if (cached) return { title: cached.title, markdown: cached.markdown, fromCache: true };

  onProgress(`[${label}] Reading ${idx}/${total}: ${url}`);
  const scraped = await scrapeUrl(url, signal);
  if (!scraped?.markdown) return { fromCache: false };
  await savePage({ url, title: scraped.title, markdown: scraped.markdown, label }).catch(() => {});
  return { title: scraped.title, markdown: scraped.markdown, fromCache: false };
}

interface ScrapePoolState {
  heapTripped: boolean;
  indexedCount: number;
  inFlight: number;
  stageCap: number;
  sources: SourceRecord[];
  docIds: string[];
}

function hasScrapeCapacity(state: ScrapePoolState): boolean {
  return !state.heapTripped && state.indexedCount + state.inFlight < state.stageCap;
}

async function checkOffscreenHeapLimit(
  label: AgentLabel,
  state: ScrapePoolState,
  total: number,
  onProgress: (s: string) => void
): Promise<void> {
  const heapMB = await getOffscreenHeap();
  if (heapMB === undefined || heapMB < 2100 || state.heapTripped) return;
  state.heapTripped = true;
  crumb('research', 'stage cut short — heap high', { heapMB, got: state.indexedCount, of: total });
  onProgress(`[${label}] Memory high (${heapMB} MB) — ending this stage early with ${state.indexedCount} source(s)`);
}

async function indexScrapedPage(
  url: string,
  page: { title?: string; markdown?: string; fromCache: boolean },
  total: number,
  opts: ScrapeUrlListOptions,
  state: ScrapePoolState
): Promise<void> {
  if (!page.markdown) {
    opts.onProgress(`[${opts.label}] ✗ Failed: ${url}`);
    return;
  }
  if (!hasScrapeCapacity(state)) return;
  state.inFlight++;
  const title = page.title || url;
  let docId: string;
  try {
    docId = await indexResearchDoc(opts.projectId, title, url, page.markdown, opts.label);
  } finally {
    state.inFlight--;
  }
  if (opts.signal?.aborted) throwIfAborted(opts.signal);
  state.docIds.push(docId);
  state.sources.push({ url, title, label: opts.label, docId, tier: sourceTier(url) });
  state.indexedCount++;
  opts.onProgress(`[${opts.label}] ✓ Captured "${title}"${page.fromCache ? ' (cached)' : ''}`);
  await checkOffscreenHeapLimit(opts.label, state, total, opts.onProgress);
  await yieldToEventLoop();
}

async function processScrapedUrl(
  url: string,
  idx: number,
  total: number,
  opts: ScrapeUrlListOptions,
  state: ScrapePoolState
): Promise<void> {
  if (opts.signal?.aborted) throwIfAborted(opts.signal);
  if (!hasScrapeCapacity(state)) return;
  try {
    const page = await fetchOrLoadCachedPage(url, opts.label, idx + 1, total, opts.onProgress, opts.signal);
    if (opts.signal?.aborted) throwIfAborted(opts.signal);
    if (!hasScrapeCapacity(state)) return;
    await indexScrapedPage(url, page, total, opts, state);
  } catch (err: any) {
    if (opts.signal?.aborted || err?.name === 'AbortError') throw err;
    opts.onProgress(`[${opts.label}] ✗ Failed: ${url}`);
  }
}

/** Scrape+index a list of URLs under an agent label using a sliding-window pool. */
export async function scrapeUrlList(opts: ScrapeUrlListOptions): Promise<AgentOutcome> {
  const limits = getActiveLimits();
  const stageCap = Math.min(20, limits.totalSourcesCap, opts.maxSources ?? 20);
  if (stageCap <= 0) return { label: opts.label, sources: [], docIds: [] };

  const urlList = [...new Set(opts.urls)].filter(u => !isJunkUrl(u)).slice(0, Math.max(stageCap * 2, 20));
  const state: ScrapePoolState = {
    heapTripped: false,
    indexedCount: 0,
    inFlight: 0,
    stageCap,
    sources: [],
    docIds: [],
  };

  await runSlidingWindow(
    urlList,
    Math.min(5, stageCap),
    (url, idx) => processScrapedUrl(url, idx, urlList.length, opts, state),
    { signal: opts.signal, shouldStop: () => !hasScrapeCapacity(state) }
  );

  return { label: opts.label, sources: state.sources, docIds: state.docIds };
}

/** Pre-rank search candidates by title+snippet relevance before scraping. */
async function rankWebCandidates(topic: string, candidates: SearchCandidate[]): Promise<string[]> {
  const usable = candidates.filter(c => !isJunkUrl(c.url));
  if (usable.length <= 20) return usable.map(c => c.url);
  const withMeta = usable.filter(c => (c.title.length + c.snippet.length) > 15);
  if (withMeta.length < 10) return usable.map(c => c.url);
  try {
    const res: any = await sendToOffscreen({
      action: 'OFFSCREEN_RERANK',
      query: topic,
      passages: usable.map(c => `${c.title}\n${c.snippet}`.trim() || c.url),
    }, 45_000);
    if (res?.ok && Array.isArray(res.scores) && res.scores.length === usable.length) {
      return usable
        .map((c, idx) => ({ url: c.url, score: Number(res.scores[idx] ?? -99) }))
        .sort((a, b) => b.score - a.score)
        .map(x => x.url);
    }
  } catch { /* fall back to provider order */ }
  return usable.map(c => c.url);
}

export interface RunWebAgentOptions {
  projectId: string;
  queries: string[];
  onProgress: (s: string) => void;
  signal?: AbortSignal;
  label: AgentLabel;
  maxSources?: number;
  topicForRanking?: string;
}

/** One search+fetch cycle over the open web. */
export async function runWebAgent(opts: RunWebAgentOptions): Promise<AgentOutcome> {
  const rawHits: Array<{ url: string; title?: string; snippet?: string }> = [];
  await Promise.all(opts.queries.map((q, i) =>
    (async () => {
      if (opts.signal?.aborted) throwIfAborted(opts.signal);
      opts.onProgress(`[${opts.label}] Searching: "${q}"`);
      if (i > 0) await new Promise(r => setTimeout(r, i * 250));
      const found = await performWebSearch(q, opts.signal);
      rawHits.push(...found);
      opts.onProgress(`[${opts.label}] → ${found.length} result(s) for "${q}"`);
      return found;
    })()
  ));
  const candidates = selectSearchCandidates(rawHits, 80);
  if (candidates.length === 0) opts.onProgress(`[${opts.label}] Search returned no results (engine may be blocking)`);
  const rankedUrls = await rankWebCandidates(opts.topicForRanking || opts.queries[0] || '', candidates);
  return scrapeUrlList({
    projectId: opts.projectId,
    urls: rankedUrls,
    onProgress: opts.onProgress,
    signal: opts.signal,
    label: opts.label,
    maxSources: opts.maxSources,
  });
}

/** News agent: Google News RSS (keyless). */
export async function runNewsAgent(opts: {
  projectId: string;
  topic: string;
  onProgress: (s: string) => void;
  signal?: AbortSignal;
  maxSources?: number;
}): Promise<AgentOutcome> {
  opts.onProgress(`[NEWS] Fetching Google News for: "${opts.topic}"`);
  const urls = await searchGoogleNewsRss(opts.topic, opts.signal);
  if (urls.length === 0) opts.onProgress('[NEWS] No news items found');
  return scrapeUrlList({
    projectId: opts.projectId,
    urls,
    onProgress: opts.onProgress,
    signal: opts.signal,
    label: 'NEWS',
    maxSources: opts.maxSources,
  });
}
