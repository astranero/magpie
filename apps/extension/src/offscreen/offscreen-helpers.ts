// ─────────────────────────────────────────────
// Pure & streaming helpers for offscreen.ts
// ─────────────────────────────────────────────

export const MAX_PDF_URL_MB = 30;
export const MAX_PDF_URL_BYTES = MAX_PDF_URL_MB * 1024 * 1024;

const MAX_HTML_CHARS = 3_000_000;
const JSON_LD_TYPE_RE =
  /\btype\s*=\s*(?:"application\/ld\+json(?:\s*;[^"]*)?"|'application\/ld\+json(?:\s*;[^']*)?'|application\/ld\+json(?=[\s/>]|$))/i;
const SCRIPT_SRC_RE = /\bsrc\s*=/i;

function formatPdfTooLargeError(bytes: number): Error {
  return new Error(`PDF too large to parse safely (${Math.round(bytes / (1024 * 1024))} MB)`);
}

function concatUint8Arrays(chunks: Uint8Array[], totalBytes: number): Uint8Array {
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * Stream a fetch Response into a Uint8Array while enforcing a hard byte cap.
 * Rejects immediately on an oversize Content-Length header or as soon as
 * streamed bytes exceed `maxBytes`, cancelling the underlying body stream so
 * huge remote responses never OOM the shared renderer process.
 */
export async function readResponseBytesWithLimit(
  res: Response,
  maxBytes: number = MAX_PDF_URL_BYTES,
): Promise<Uint8Array> {
  const contentLength = Number(res.headers?.get('content-length') || 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw formatPdfTooLargeError(contentLength);
  }

  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = await res.arrayBuffer();
    if (buf.byteLength > maxBytes) throw formatPdfTooLargeError(buf.byteLength);
    return new Uint8Array(buf);
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw formatPdfTooLargeError(totalBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return concatUint8Arrays(chunks, totalBytes);
}

/**
 * Strip executable, external, self-closing, and unclosed `<script>` tags in
 * linear time while preserving closed inline `application/ld+json` data blocks
 * so the parse worker can salvage schema.org structured data.
 */
function stripScriptsPreservingJsonLd(html: string): string {
  const openRe = /<script\b/gi;
  const closeRe = /<\/script\s*>/gi;
  let out = '';
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = openRe.exec(html)) !== null) {
    const start = match.index;
    if (start < cursor) continue;
    out += html.slice(cursor, start);

    const tagEnd = html.indexOf('>', start + match[0].length);
    if (tagEnd === -1) {
      cursor = html.length;
      break;
    }

    const attrs = html.slice(start + match[0].length, tagEnd);
    if (attrs.trimEnd().endsWith('/')) {
      cursor = tagEnd + 1;
      openRe.lastIndex = cursor;
      continue;
    }

    closeRe.lastIndex = tagEnd + 1;
    const closeMatch = closeRe.exec(html);
    if (!closeMatch) {
      cursor = tagEnd + 1;
      openRe.lastIndex = cursor;
      continue;
    }

    const body = html.slice(tagEnd + 1, closeMatch.index);
    if (JSON_LD_TYPE_RE.test(attrs) && !SCRIPT_SRC_RE.test(attrs)) {
      out += `<script type="application/ld+json">${body}</script>`;
    }
    cursor = closeMatch.index + closeMatch[0].length;
    openRe.lastIndex = cursor;
  }

  return out + html.slice(cursor);
}

/**
 * Cheap main-thread pre-processing done on the STRING (no DOM) before HTML is
 * handed to the parse worker: cap the size, preserve inline JSON-LD blocks, and
 * strip elements that either bloat the DOM or trigger Chrome resource/CSP loads.
 */
export function prestripHtml(rawHtml: string): string {
  const html = rawHtml.length > MAX_HTML_CHARS ? rawHtml.slice(0, MAX_HTML_CHARS) : rawHtml;
  return stripScriptsPreservingJsonLd(html)
    .replace(/<link\b[^>]*>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, '')
    .replace(/<template\b[^>]*>[\s\S]*?<\/template>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '');
}
