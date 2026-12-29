// ─────────────────────────────────────────────
// MAIN-world network observer (endpoint discovery, opt-in via /data setting)
// ─────────────────────────────────────────────
// Dynamically registered ONLY when webDataAgentEnabled is true. Records only
// sanitized {method, url} pairs (stripping hash/userinfo and redacting
// token-like query values before buffering) into a non-enumerable read-only
// accessor on window.__magpieNet.

(() => {
  const KEY = '__magpieNet';
  const w = window as unknown as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(w, KEY)) return;

  const buf: Array<{ method: string; url: string; t: number }> = [];
  Object.defineProperty(w, KEY, {
    configurable: false,
    enumerable: false,
    get: () => buf.map((e) => ({ method: e.method, url: e.url, t: e.t })),
  });

  const MAX = 120;
  const ASSET = /\.(css|js|mjs|map|png|jpe?g|gif|webp|avif|svg|woff2?|ttf|ico|mp4|webm|mp3|wasm)(\?|#|$)/i;
  const SENSITIVE_PARAM = /(?:^|[_-])(token|key|apikey|secret|auth|session|sig|signature|pass|password|passwd|jwt|bearer|cookie|cred|credential|code|nonce|state|csrf|xsrf|access)(?:$|[_-])/i;
  const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

  const sanitizeUrl = (urlRaw: string): string | null => {
    const parsed = new URL(urlRaw, location.href);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    parsed.username = '';
    parsed.password = '';
    parsed.hash = '';
    for (const [k, v] of [...parsed.searchParams.entries()]) {
      if (SENSITIVE_PARAM.test(k) || v.length > 96) {
        parsed.searchParams.set(k, '[REDACTED]');
      }
    }
    const href = parsed.href;
    return ASSET.test(href) ? null : href;
  };

  const record = (methodRaw: string, urlRaw: string) => {
    try {
      if (!urlRaw) return;
      const abs = sanitizeUrl(urlRaw);
      if (!abs) return;
      const upper = (methodRaw || 'GET').toUpperCase();
      const method = ALLOWED_METHODS.has(upper) ? upper : 'GET';
      const pathKey = method + ' ' + abs.split('?')[0];
      const i = buf.findIndex((e) => (e.method + ' ' + e.url.split('?')[0]) === pathKey);
      if (i !== -1) {
        buf[i] = { method, url: abs, t: Date.now() };
        return;
      }
      buf.push({ method, url: abs, t: Date.now() });
      if (buf.length > MAX) buf.shift();
    } catch { /* never break the page */ }
  };

  const origFetch = w.fetch as ((...args: unknown[]) => unknown) | undefined;
  if (typeof origFetch === 'function') {
    w.fetch = function (this: unknown, ...args: unknown[]) {
      try {
        const [input, init] = args as [string | { url?: string; method?: string }, { method?: string } | undefined];
        const url = typeof input === 'string' ? input : (input && input.url) || '';
        const method = (init && init.method) || (typeof input === 'object' && input?.method) || 'GET';
        record(method, url);
      } catch { /* ignore */ }
      return origFetch.apply(this, args);
    };
  }

  const XHR = w.XMLHttpRequest as { prototype?: { open?: (...args: unknown[]) => unknown } } | undefined;
  if (XHR?.prototype && typeof XHR.prototype.open === 'function') {
    const origOpen = XHR.prototype.open;
    XHR.prototype.open = function (this: unknown, ...args: unknown[]) {
      try { record(String(args[0] || 'GET'), String(args[1] || '')); } catch { /* ignore */ }
      return origOpen.apply(this, args);
    };
  }
})();
