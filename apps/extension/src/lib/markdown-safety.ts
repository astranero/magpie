// ─────────────────────────────────────────────
// Markdown URL Sanitization — XSS & Protocol Defense
// ─────────────────────────────────────────────
// Ensures links and images rendered from untrusted web pages, PDFs, or LLM
// outputs can never execute javascript:/vbscript: or SVG-script payloads.

// eslint-disable-next-line no-control-regex
const CTRL_AND_WS = /[\u0000-\u0020\u007F]+/g;
const SAFE_RASTER_DATA_IMAGE = /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,[a-z0-9+/=\s]+$/i;
const SAFE_LINK_SCHEMES = new Set(['http:', 'https:', 'mailto:']);
const SAFE_IMAGE_SCHEMES = new Set(['http:', 'https:', 'blob:']);

/** Sanitize a markdown link href. Blocks javascript:, vbscript:, file:, and all data: URIs. */
export function sanitizeMarkdownLink(rawUrl: string): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('#') || trimmed.startsWith('/')) return trimmed;

  const normalized = trimmed.replace(CTRL_AND_WS, '');
  if (!normalized) return '';
  if (normalized.startsWith('#') || normalized.startsWith('/')) return trimmed;

  try {
    const parsed = new URL(normalized);
    return SAFE_LINK_SCHEMES.has(parsed.protocol.toLowerCase()) ? trimmed : '';
  } catch {
    // Reject protocol-like relative strings (e.g. malformed javascript: variants)
    return /^[a-z][a-z0-9+.-]*:/i.test(normalized) ? '' : trimmed;
  }
}

/** Sanitize a markdown image src. Allows https/http/blob, internal magpie-img://, and safe raster base64 data URIs (blocks SVG). */
export function sanitizeMarkdownImage(rawUrl: string): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return '';
  const normalized = trimmed.replace(CTRL_AND_WS, '');
  if (!normalized) return '';

  if (/^magpie-img:\/\/[a-z0-9_.-]+$/i.test(normalized)) {
    return trimmed;
  }
  if (/^data:/i.test(normalized)) {
    return SAFE_RASTER_DATA_IMAGE.test(normalized) ? trimmed : '';
  }
  if (trimmed.startsWith('/')) return trimmed;

  try {
    const parsed = new URL(normalized);
    return SAFE_IMAGE_SCHEMES.has(parsed.protocol.toLowerCase()) ? trimmed : '';
  } catch {
    return /^[a-z][a-z0-9+.-]*:/i.test(normalized) ? '' : trimmed;
  }
}

/**
 * Default react-markdown `urlTransform` compatible callback.
 * Allows safe links and safe raster data images when called on `src`.
 */
export function sanitizeMarkdownUrl(rawUrl: string, key?: string): string {
  if (key === 'src') return sanitizeMarkdownImage(rawUrl);
  return sanitizeMarkdownLink(rawUrl);
}
