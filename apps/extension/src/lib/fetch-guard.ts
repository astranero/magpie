// ─────────────────────────────────────────────
// Guards for the web-data agent's outbound fetches
// ─────────────────────────────────────────────
// The web-data agent lets the model construct and fetch API URLs in a loop.
// Page content is attacker-influenceable, so a hostile page could steer a fetch;
// the mitigations here are the fence:
//   - credential-free ONLY (fetchJson never sends cookies) — nothing to exfiltrate
//     from the user's logged-in sessions (see docs/SECURITY.md);
//   - a URL policy (https anywhere, http only to loopback) modelled on
//     isAllowedMcpUrl, plus asset/tracking-host rejection;
//   - size + count caps enforced by the caller loop.
// All pure except fetchJson, which takes an injectable `doFetch` for tests.

/** Hosts that only ever serve analytics/tracking — never useful API data. */
const TRACKING_HOSTS = [
  'google-analytics.com', 'googletagmanager.com', 'doubleclick.net', 'g.doubleclick.net',
  'facebook.com/tr', 'connect.facebook.net', 'hotjar.com', 'segment.io', 'segment.com',
  'mixpanel.com', 'sentry.io', 'cloudflareinsights.com', 'clarity.ms', 'quantserve.com',
  'scorecardresearch.com', 'adservice.google.com', 'googlesyndication.com', 'criteo.com',
  'branch.io', 'amplitude.com', 'fullstory.com', 'optimizely.com', 'newrelic.com',
];

const ASSET_RE = /\.(css|js|mjs|map|ico|woff2?|ttf|eot|svg|png|jpe?g|gif|webp|avif|mp4|webm|mp3|wasm)(\?|#|$)/i;

/**
 * Outbound-fetch policy for the web-data agent. `https://` to any host;
 * `http://` only to loopback (local dev/companion). Rejects non-http(s), static
 * assets, and pure tracking hosts. This is a fence against SSRF via a
 * page-steered URL — combined with credential-free fetches, there is no session
 * to abuse even if the model is tricked into fetching an attacker-named URL.
 */
export function isAllowedFetchUrl(raw: string): boolean {
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  if (u.protocol === 'http:') {
    const h = u.hostname;
    const loopback = h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1' || h.endsWith('.localhost');
    if (!loopback) return false;
  }
  if (ASSET_RE.test(u.pathname)) return false;
  const hostPath = (u.hostname + u.pathname).toLowerCase();
  if (TRACKING_HOSTS.some(t => hostPath.includes(t))) return false;
  return true;
}

const TOKENISH_KEY = /(token|auth|sig|signature|secret|key|session|sid|password|passwd|pwd|jwt|bearer|csrf|nonce)/i;
// A value that looks like a credential: long, or high-entropy hex/base64-ish (including '=' padding).
const TOKENISH_VALUE = /^[A-Za-z0-9._~+/-]{22,}={0,2}$|^[0-9a-f]{16,}$/i;

/**
 * Normalise an observed request URL for handing to the model: keep the path and
 * param KEYS, but redact values that look like tokens/credentials (by key name
 * or by shape). Small numeric/enum values are kept so the model can still see
 * the shape of pagination/filters (`page=2`, `make=110`). Never leaks a session
 * token that happened to ride in a query string.
 */
export function redactObservedUrl(raw: string): string {
  let u: URL;
  try { u = new URL(raw); } catch { return raw; }
  for (const [k, v] of Array.from(u.searchParams.entries())) {
    if (TOKENISH_KEY.test(k) || TOKENISH_VALUE.test(v)) {
      u.searchParams.set(k, '‹redacted›');
    }
  }
  // Drop the fragment (never part of a request) and any userinfo.
  u.hash = '';
  u.username = '';
  u.password = '';
  return u.toString();
}

export interface FetchJsonResult {
  ok: boolean;
  status: number;
  json?: any;
  text?: string;      // present when the body wasn't JSON (or JSON.parse failed)
  error?: string;
}

const DEFAULT_MAX_CHARS = 60_000;   // per-call body cap fed to the model
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 16 * 1024 * 1024;

function checkResponsePolicy(res: Response): FetchJsonResult | null {
  if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
    return { ok: false, status: res.status, error: 'Redirect blocked by fetch policy' };
  }
  if (res.url && !isAllowedFetchUrl(res.url)) {
    return { ok: false, status: res.status, error: 'Redirected URL blocked by fetch policy' };
  }
  const len = Number(res.headers.get('content-length') || '0');
  if (len && len > MAX_BODY_BYTES) {
    return { ok: false, status: res.status, error: `Response too large (${Math.round(len / 1e6)} MB)` };
  }
  return null;
}

async function readStreamCapped(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maxChars: number,
  maxBytes: number
): Promise<{ text: string; tooLarge: boolean; bytes: number }> {
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let totalBytes = 0;
  let totalChars = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return { text: '', tooLarge: true, bytes: totalBytes };
      }
      const decoded = decoder.decode(value, { stream: true });
      parts.push(decoded);
      totalChars += decoded.length;
      if (totalChars >= maxChars) {
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
    }
    if (!truncated) parts.push(decoder.decode());
  } finally {
    reader.releaseLock();
  }
  return { text: parts.join('').slice(0, maxChars), tooLarge: false, bytes: totalBytes };
}

async function readCappedBody(
  res: Response,
  maxChars: number,
  maxBytes: number
): Promise<{ text: string; tooLarge: boolean; bytes: number }> {
  if (maxChars <= 0) {
    await res.body?.cancel?.().catch(() => {});
    return { text: '', tooLarge: false, bytes: 0 };
  }
  if (!res.body || typeof res.body.getReader !== 'function') {
    const raw = await res.text();
    return { text: raw.slice(0, maxChars), tooLarge: false, bytes: raw.length };
  }
  return readStreamCapped(res.body.getReader(), maxChars, maxBytes);
}

/**
 * Credential-free GET of a (usually JSON) API URL. NO cookies are ever sent.
 * Enforces the URL policy, blocks redirects, enforces a timeout, and streams
 * with a hard byte + char cap. Returns parsed JSON when possible, else text.
 * `doFetch` is injectable for tests.
 */
export async function fetchJson(
  url: string,
  opts: { signal?: AbortSignal; maxChars?: number; timeoutMs?: number; doFetch?: typeof fetch } = {}
): Promise<FetchJsonResult> {
  if (!isAllowedFetchUrl(url)) {
    return { ok: false, status: 0, error: 'URL blocked by fetch policy (https, or http to loopback only; no assets/trackers)' };
  }
  if (opts.signal?.aborted) {
    return { ok: false, status: 0, error: 'timed out or aborted' };
  }
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;
  const doFetch = opts.doFetch ?? fetch;
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    // Explicitly credential-free and no auto-redirects so hostile https:// hosts
    // cannot bounce requests onto disallowed schemes, private IPs, or trackers.
    const res = await doFetch(url, {
      method: 'GET',
      credentials: 'omit',
      redirect: 'error',
      headers: { Accept: 'application/json, text/plain, */*' },
      signal: ctrl.signal,
    });
    const policyErr = checkResponsePolicy(res);
    if (policyErr) {
      await res.body?.cancel?.().catch(() => {});
      return policyErr;
    }
    const ct = res.headers.get('content-type') || '';
    const read = await readCappedBody(res, maxChars, MAX_BODY_BYTES);
    if (read.tooLarge) {
      return { ok: false, status: res.status, error: `Response too large (${Math.round(read.bytes / 1e6)} MB)` };
    }
    const body = read.text;
    if (/json/i.test(ct) || /^\s*[[{]/.test(body)) {
      try { return { ok: res.ok, status: res.status, json: JSON.parse(body) }; }
      catch { /* fall through to text */ }
    }
    return { ok: res.ok, status: res.status, text: body };
  } catch (e: any) {
    return { ok: false, status: 0, error: e?.name === 'AbortError' ? 'timed out or aborted' : String(e?.message || e) };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}
