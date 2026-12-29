// ─────────────────────────────────────────────
// Safe Favicon URL Validation for Content Script
// ─────────────────────────────────────────────
// Prevents untrusted pages from injecting SVG data URIs, extension schemes,
// or cross-origin loopback/private-network URLs into sidepanel <img> tags.

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const PRIVATE_IPV6_RE = /^(::1?|0+:0+:0+:0+:0+:0+:0+:[01]|::ffff:|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:)/i;
const PRIVATE_IPV4_FIRST_OCTETS = new Set([0, 10, 127]);
const PRIVATE_IPV4_RANGES: ReadonlyArray<readonly [number, number, number]> = [
  [100, 64, 127],
  [169, 254, 254],
  [172, 16, 31],
  [192, 168, 168],
];
const PRIVATE_HOST_SUFFIXES = ['.localhost', '.local', '.internal'];

function isHttpProtocol(protocol: string): boolean {
  return protocol === 'https:' || protocol === 'http:';
}

function resolveHttpOrigin(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return isHttpProtocol(parsed.protocol) ? parsed.origin : '';
  } catch {
    return '';
  }
}

function isPrivateIpv4(host: string): boolean {
  const match = IPV4_RE.exec(host);
  if (!match) return false;
  const a = Number(match[1]);
  const b = Number(match[2]);
  if (PRIVATE_IPV4_FIRST_OCTETS.has(a)) return true;
  return PRIVATE_IPV4_RANGES.some(([first, lo, hi]) => a === first && b >= lo && b <= hi);
}

/** True when a hostname refers to loopback, link-local, or private network space. */
export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const h = (hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!h || h === 'localhost') return true;
  if (PRIVATE_HOST_SUFFIXES.some(s => h.endsWith(s))) return true;
  if (isPrivateIpv4(h)) return true;
  return h.includes(':') && PRIVATE_IPV6_RE.test(h);
}

/**
 * Validate an untrusted favicon URL candidate against the current page URL.
 * Allows http(s) URLs without credentials; cross-origin URLs must point to
 * public (non-loopback, non-private) hosts. Returns '' when rejected.
 */
export function sanitizeFaviconUrl(rawHref: string, pageUrl: string): string {
  const trimmed = (rawHref || '').trim();
  if (!trimmed) return '';

  const pageOrigin = resolveHttpOrigin(pageUrl);
  let parsed: URL;
  try {
    parsed = new URL(trimmed, pageOrigin || undefined);
  } catch {
    return '';
  }

  if (!isHttpProtocol(parsed.protocol) || parsed.username || parsed.password) return '';
  if (pageOrigin && parsed.origin === pageOrigin) return parsed.href;
  return isPrivateOrLoopbackHost(parsed.hostname) ? '' : parsed.href;
}

/**
 * Resolve the first safe favicon URL declared in `<link rel="*icon*">`,
 * falling back to `${origin}/favicon.ico` on http(s) pages or `''` otherwise.
 */
export function getSafeFavicon(doc: Document, pageUrl: string): string {
  const links = doc.querySelectorAll<HTMLLinkElement>(
    'link[rel="icon"], link[rel="shortcut icon"], link[rel="apple-touch-icon"]'
  );
  for (const link of Array.from(links)) {
    const rawHref = link.href || link.getAttribute('href') || '';
    const safe = sanitizeFaviconUrl(rawHref, pageUrl);
    if (safe) return safe;
  }

  const pageOrigin = resolveHttpOrigin(pageUrl);
  return pageOrigin ? `${pageOrigin}/favicon.ico` : '';
}
