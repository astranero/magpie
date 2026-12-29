import { crumb } from '../../lib/crash-log';
import { sendToOffscreen } from '../../lib/offscreen-client';
import { ensureOffscreen } from '../../lib/pdf-parser';
import { assertFetchOk } from '../../lib/prompt-guard';
import { parseRetryAfterMs } from '../../lib/research-perf';
import { BLOCKED_DOMAINS, isJunkUrl } from './sources';
import { apiSignal, throwIfAborted } from './runtime-state';
import type { ParsedPage } from './types';

export async function parseHtmlOffscreen(html: string, url: string): Promise<ParsedPage | null> {
  let res: any;
  try {
    res = await sendToOffscreen({ action: 'OFFSCREEN_PARSE_HTML', html, url });
  } catch (err: any) {
    if (err?.message !== 'Offscreen ensure function not initialized') throw err;
    await ensureOffscreen();
    res = await chrome.runtime.sendMessage({ action: 'OFFSCREEN_PARSE_HTML', html, url });
  }
  if (res?.ok && res.markdown) {
    return { title: res.title, markdown: res.markdown, wordCount: res.wordCount };
  }
  return null;
}

function acceptLanguage(): string {
  try {
    const ui = chrome.i18n?.getUILanguage?.() || 'en';
    return ui.toLowerCase().startsWith('en') ? 'en-US,en;q=0.9' : `${ui},${ui.split('-')[0]};q=0.9,en;q=0.5`;
  } catch {
    return 'en-US,en;q=0.9';
  }
}

export const FETCH_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  get 'Accept-Language'() { return acceptLanguage(); },
};

// Streaming byte cap prevents huge/chunked responses from OOM-killing the worker.
const MAX_FETCH_BYTES = 8 * 1024 * 1024; // 8 MB

function isSupportedTextContentType(type: string): boolean {
  if (!type) return true;
  const lower = type.toLowerCase();
  return lower.includes('html') || lower.includes('text') || lower.includes('xml');
}

async function readStreamCapped(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maxBytes: number
): Promise<{ text: string; truncated: boolean }> {
  const decoder = new TextDecoder();
  let out = '';
  let bytes = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (bytes + value.byteLength > maxBytes) {
        out += decoder.decode(value.subarray(0, maxBytes - bytes), { stream: true });
        truncated = true;
        break;
      }
      bytes += value.byteLength;
      out += decoder.decode(value, { stream: true });
    }
    out += decoder.decode();
  } finally {
    try { await reader.cancel(); } catch { /* ignore */ }
  }
  return { text: out, truncated };
}

async function fetchTextInner(url: string, signal: AbortSignal): Promise<string> {
  const res = assertFetchOk(
    await fetch(url, { headers: FETCH_HEADERS, redirect: 'follow', signal }),
    'HTTP'
  );
  const type = res.headers.get('content-type') || '';
  if (!isSupportedTextContentType(type)) {
    throw new Error(`Unsupported content-type: ${type}`);
  }
  if (!res.body) return res.text();
  const { text, truncated } = await readStreamCapped(res.body.getReader(), MAX_FETCH_BYTES);
  crumb('fetch', truncated ? 'body (truncated)' : 'body', {
    kb: Math.round(text.length / 1024),
    b: 'cap8',
    url: url.slice(0, 70),
  });
  return text;
}

export async function fetchText(url: string, timeoutMs: number, signal?: AbortSignal): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Timeout')), timeoutMs);
  const onAbort = () => controller.abort(new Error('AbortError'));
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  const hardDeadline = new Promise<never>((_, rej) => {
    hardTimer = setTimeout(() => {
      try { controller.abort(new Error('HardTimeout')); } catch { /* ignore */ }
      crumb('fetch', 'hard timeout', { ms: timeoutMs + 5000, url: url.slice(0, 70) });
      rej(new Error(`Hard timeout after ${timeoutMs + 5000}ms`));
    }, timeoutMs + 5000);
  });

  const inner = fetchTextInner(url, controller.signal);
  inner.catch(() => { /* swallow late rejection if hardDeadline won */ });
  try {
    return await Promise.race([inner, hardDeadline]);
  } finally {
    clearTimeout(timer);
    if (hardTimer) clearTimeout(hardTimer);
    signal?.removeEventListener('abort', onAbort);
  }
}

function extractDdgRedirectUrls(text: string, urls: Set<string>): void {
  const uddgRegex = /uddg=([^&"')\s]+)/g;
  let m: RegExpExecArray | null;
  while ((m = uddgRegex.exec(text)) !== null && urls.size < 12) {
    try {
      const decoded = decodeURIComponent(m[1]);
      if (decoded.startsWith('http') && !BLOCKED_DOMAINS.test(decoded) && !isJunkUrl(decoded)) {
        urls.add(decoded);
      }
    } catch { /* skip malformed */ }
  }
}

function extractPlainSearchUrls(text: string, urls: Set<string>): void {
  const linkRegex = /https?:\/\/[^\s)"'\]<>]+/g;
  let m: RegExpExecArray | null;
  while ((m = linkRegex.exec(text)) !== null && urls.size < 12) {
    const u = m[0].replace(/[.,;]+$/, '');
    if (!BLOCKED_DOMAINS.test(u) && !/jina\.ai/.test(u) && !isJunkUrl(u)) {
      urls.add(u);
    }
  }
}

/** Extract result URLs from DDG html (raw) or its Jina-rendered markdown. */
export function extractSearchUrls(text: string): Set<string> {
  const urls = new Set<string>();
  extractDdgRedirectUrls(text, urls);
  if (urls.size === 0) extractPlainSearchUrls(text, urls);
  return urls;
}

// Jina Reader privacy toggle cache (60s TTL). Default ON; opt-out in Settings.
let jinaEnabledCache: { v: boolean; ts: number } | null = null;

export async function isJinaEnabled(): Promise<boolean> {
  if (jinaEnabledCache && Date.now() - jinaEnabledCache.ts < 60_000) return jinaEnabledCache.v;
  let v = true;
  try {
    const s = await chrome.storage.local.get(['jinaReaderEnabled']);
    v = s.jinaReaderEnabled !== false;
  } catch { /* non-extension context (tests) → default on */ }
  jinaEnabledCache = { v, ts: Date.now() };
  return v;
}

async function getS2AuthHeaders(): Promise<{ headers: Record<string, string>; hasApiKey: boolean }> {
  const headers: Record<string, string> = { 'Accept': 'application/json' };
  let hasApiKey = false;
  try {
    const s = await chrome.storage.local.get(['s2ApiKey']);
    if (s.s2ApiKey) {
      headers['x-api-key'] = s.s2ApiKey;
      hasApiKey = true;
    }
  } catch { /* storage unavailable in tests */ }
  return { headers, hasApiKey };
}

let s2CooldownUntilMs = 0;

export function resetS2Cooldown(): void {
  s2CooldownUntilMs = 0;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throwIfAborted(signal);
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject((signal as any)?.reason || new Error('AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function computeS2RetryWaitMs(response: Response | null, attempt: number, delays: number[]): number {
  const retryHeaderMs = parseRetryAfterMs(response?.headers?.get('retry-after'), 12_000);
  return retryHeaderMs !== null && retryHeaderMs > 0 ? retryHeaderMs : delays[attempt];
}

/**
 * Semantic Scholar Graph API fetch with Retry-After, shared 429 cooldown,
 * abort-aware sleep, and authenticated-key fast path.
 */
export async function s2Fetch(url: string, signal?: AbortSignal): Promise<any> {
  const { headers, hasApiKey } = await getS2AuthHeaders();
  const delays = hasApiKey ? [0, 1000] : [0, 2000, 8000];
  let response: Response | null = null;

  for (let attempt = 0; attempt < delays.length; attempt++) {
    if (signal?.aborted) throwIfAborted(signal);
    const cooldownWait = s2CooldownUntilMs - Date.now();
    if (cooldownWait > 0) await sleepWithAbort(cooldownWait, signal);
    if (signal?.aborted) throwIfAborted(signal);
    response = await fetch(url, { signal: apiSignal(signal), headers });
    if (response.status !== 429) break;
    const nextIdx = Math.min(attempt + 1, delays.length - 1);
    const waitMs = computeS2RetryWaitMs(response, nextIdx, delays);
    if (waitMs > 0) {
      s2CooldownUntilMs = Math.max(s2CooldownUntilMs, Date.now() + waitMs);
    }
  }
  return assertFetchOk(response, 'Semantic Scholar').json();
}
