// ─────────────────────────────────────────────
// Deep Research Performance & Budgeting Primitives
// ─────────────────────────────────────────────
// Pure, unit-tested building blocks for sliding-window scraping, Retry-After
// parsing, candidate pre-selection, and cross-stage source-cap accounting.

export interface SlidingWindowOptions {
  signal?: AbortSignal;
  shouldStop?: () => boolean;
}

/**
 * Concurrency-limited sliding-window pool. Unlike fixed-batch Promise.all,
 * a fast worker immediately picks up the next item while a slow request is
 * still in flight, eliminating head-of-line blocking.
 */
export async function runSlidingWindow<T, R>(
  items: readonly T[],
  concurrency: number,
  workerFn: (item: T, index: number) => Promise<R>,
  opts?: SlidingWindowOptions
): Promise<Array<R | undefined>> {
  const results: Array<R | undefined> = new Array(items.length);
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;

  const runner = async (): Promise<void> => {
    while (cursor < items.length) {
      if (opts?.signal?.aborted || opts?.shouldStop?.()) return;
      const idx = cursor++;
      results[idx] = await workerFn(items[idx], idx);
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runner()));
  return results;
}

/**
 * Parse an HTTP `Retry-After` header (delta seconds or HTTP date) into
 * milliseconds, clamped to `[0, maxMs]`. Returns null if absent/unparseable.
 */
export function parseRetryAfterMs(headerVal: string | null | undefined, maxMs: number = 15_000): number | null {
  if (!headerVal || typeof headerVal !== 'string') return null;
  const trimmed = headerVal.trim();
  if (!trimmed) return null;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    if (!Number.isFinite(secs) || secs < 0) return null;
    return Math.min(Math.round(secs * 1000), maxMs);
  }

  const parsedDate = Date.parse(trimmed);
  if (!Number.isFinite(parsedDate)) return null;
  return Math.min(Math.max(0, parsedDate - Date.now()), maxMs);
}

export interface SearchCandidate {
  url: string;
  title: string;
  snippet: string;
}

/**
 * Deduplicate search hits by URL while keeping the richest title/snippet
 * metadata seen for each URL, up to `maxCandidates`.
 */
export function selectSearchCandidates(
  hits: ReadonlyArray<{ url: string; title?: string; snippet?: string }>,
  maxCandidates: number = 80
): SearchCandidate[] {
  const byUrl = new Map<string, SearchCandidate>();
  for (const h of hits) {
    if (!h?.url) continue;
    const prev = byUrl.get(h.url);
    const title = (h.title || '').trim();
    const snippet = (h.snippet || '').trim();
    if (!prev) {
      if (byUrl.size >= maxCandidates) continue;
      byUrl.set(h.url, { url: h.url, title, snippet });
    } else {
      if (title.length > prev.title.length) prev.title = title;
      if (snippet.length > prev.snippet.length) prev.snippet = snippet;
    }
  }
  return [...byUrl.values()];
}

/**
 * Compute how many additional sources a stage may index without exceeding
 * the run-scoped `totalSourcesCap`.
 */
export function computeRemainingSourceBudget(
  totalSourcesCap: number,
  alreadyIndexedCount: number,
  stageCap: number
): number {
  const remaining = Math.max(0, totalSourcesCap - Math.max(0, alreadyIndexedCount));
  return Math.max(0, Math.min(stageCap, remaining));
}
