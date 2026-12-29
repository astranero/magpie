// ─────────────────────────────────────────────
// Prompt Security & Bounded Context Helpers
// ─────────────────────────────────────────────
// Provides nonce-delimited framing for untrusted web/PDF/MCP content entering
// LLM prompts, strict host validation for search filters, and bounded
// round-robin chunk packing.

function makeNonce(): string {
  const bytes = new Uint8Array(4);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const UNTRUSTED_TAG_RE = /<\s*(?:\/\s*)?untrusted_source_([0-9a-f]+)\b[^>]*>/gi;

/**
 * Wrap untrusted external content (scraped web pages, PDFs, MCP tool output)
 * in per-call nonce-tagged boundaries so embedded text cannot forge closing
 * tags or masquerade as system instructions.
 */
export function wrapUntrustedContent(label: string, content: string): string {
  const safeLabel = label.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 40) || 'SOURCE';
  const nonce = makeNonce();
  const openTag = `<untrusted_source_${nonce} label="${safeLabel}">`;
  const closeTag = `</untrusted_source_${nonce}>`;
  const escaped = (content || '').replace(
    UNTRUSTED_TAG_RE,
    (match, matchedNonce: string) =>
      matchedNonce.toLowerCase() === nonce
        ? `&lt;${match.slice(1, -1)}&gt;`
        : match
  );
  return [openTag, escaped, closeTag].join('\n');
}

/**
 * Validate a hostname before using it in a search provider `site:` filter.
 * Returns the cleaned lowercase hostname or empty string if invalid.
 */
export function sanitizeHostFilter(host: string | undefined): string {
  if (!host || typeof host !== 'string') return '';
  const trimmed = host.trim().toLowerCase();
  if (!trimmed || trimmed.length > 253) return '';
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(trimmed)) {
    return '';
  }
  return trimmed;
}

/**
 * Round-robin pack chunks from labeled buckets up to `charBudget` characters.
 * Bounded explicitly by total chunk count so iteration is always finite.
 */
export function packBalancedChunks<T extends { text: string }>(
  byLabel: Map<string, T[]>,
  charBudget: number
): T[] {
  const selected: T[] = [];
  let usedChars = 0;
  const labelOrder = [...byLabel.keys()];
  const queues = new Map<string, T[]>();
  let totalItems = 0;

  for (const label of labelOrder) {
    const items = [...(byLabel.get(label) || [])];
    queues.set(label, items);
    totalItems += items.length;
  }

  for (let step = 0; step < totalItems; step++) {
    let added = false;
    for (const label of labelOrder) {
      const queue = queues.get(label);
      if (!queue || queue.length === 0) continue;
      const chunk = queue.shift()!;
      if (usedChars + chunk.text.length > charBudget && selected.length > 0) {
        return selected;
      }
      selected.push(chunk);
      usedChars += chunk.text.length;
      added = true;
    }
    if (!added) break;
  }

  return selected;
}

/**
 * Verify a fetch Response is ok, throwing a clean contextual HTTP status error
 * without interpolating response objects directly into template strings.
 */
export function assertFetchOk(response: Response | null | undefined, serviceLabel: string): Response {
  if (!response) {
    throw new Error(serviceLabel + ' unreachable');
  }
  if (!response.ok) {
    throw new Error(serviceLabel + ' ' + String(response.status));
  }
  return response;
}
