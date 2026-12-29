import { LocalDocument } from '../../types';
import {
  CITATION_REGEX,
  extractAnchorOrder,
  linkifyAnchorMarkers,
} from '../../../lib/citations';
import { splitFrontmatter, parseFrontmatterFields } from '../../../lib/frontmatter';
import { cleanContent } from '../../../lib/content-cleaner';

// Same inline anchor format the chat renderer uses: [d3ab01.s1.p2] / [d3.s0.p1.0].
// Re-export CITATION_REGEX and extractAnchorOrder from lib/citations so DocumentView
// and MarkdownMessage share identical normalization, code-fence guarding, and
// single-pass document-order extraction.
export { CITATION_REGEX, extractAnchorOrder };

export interface ChunkHighlight {
  charStart: number;
  charEnd: number;
  text: string;
}

/** Return a validated http(s) URL string, or null for unsafe/malformed schemes. */
export function safeHttpUrl(url: string | null | undefined): string | null {
  const trimmed = (url ?? '').trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.hostname ? parsed.href : null;
  } catch {
    return null;
  }
}

export function safeHostname(url: string): string | null {
  const valid = safeHttpUrl(url);
  if (!valid) return null;
  try {
    return new URL(valid).hostname;
  } catch {
    return null;
  }
}

// Highlight offsets and rendering must share ONE coordinate space: the
// frontmatter-stripped body. Matching against the raw stored content while
// rendering the stripped body shifted every highlight by the YAML length.
export const stripFrontmatter = (content: string): string => splitFrontmatter(content).body;

const WS_CHAR_RE = /\s/;

function isWsChar(text: string, i: number): boolean {
  const c = text.charCodeAt(i);
  if (c <= 32) return c === 32 || (c >= 9 && c <= 13);
  return c >= 160 && WS_CHAR_RE.test(text[i]);
}

function collapseWithOffsets(text: string): {
  norm: string;
  starts: number[];
  ends: number[];
} {
  const chars: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  let i = 0;
  while (i < text.length) {
    if (isWsChar(text, i)) {
      const runStart = i;
      while (i < text.length && isWsChar(text, i)) i++;
      chars.push(' ');
      starts.push(runStart);
      ends.push(i);
    } else {
      chars.push(text[i]);
      starts.push(i);
      ends.push(i + 1);
      i++;
    }
  }
  return { norm: chars.join(''), starts, ends };
}

/**
 * Linear-time O(N + M) whitespace-flexible substring match without dynamic
 * RegExp construction. Mirrors matching literal tokens separated by `\s+`,
 * eliminating CWE-1333 ReDoS and quadratic backtracking.
 */
export function matchWhitespaceFlexible(
  fullText: string,
  probe: string,
): { index: number; length: number } | null {
  if (!probe) return null;
  const normProbe = probe.replace(/\s+/g, ' ');
  const { norm, starts, ends } = collapseWithOffsets(fullText);
  const pos = norm.indexOf(normProbe);
  if (pos === -1) return null;
  const start = starts[pos];
  const end = ends[pos + normProbe.length - 1];
  return { index: start, length: end - start };
}

// Tier 1: match in the CLEANED text (the chunk's own coordinate space — handles
// boilerplate/dedup removals), then map back to the raw body via an anchor probe.
function findCleanedFallback(fullText: string, chunkText: string): ChunkHighlight | null {
  const cleaned = cleanContent(fullText);
  if (cleaned === fullText || cleaned.indexOf(chunkText) === -1) return null;
  const match = matchWhitespaceFlexible(fullText, chunkText.slice(0, 120));
  if (!match) return null;
  return {
    charStart: match.index,
    charEnd: Math.min(match.index + chunkText.length, fullText.length),
    text: chunkText,
  };
}

// Fallback 2: whitespace-flexible match (content-cleaner collapses blank lines;
// chunk merging joins paragraphs differently). Cap probe length to keep search bounded.
function findFlexibleFallback(fullText: string, chunkText: string): ChunkHighlight | null {
  const match = matchWhitespaceFlexible(fullText, chunkText.slice(0, 600));
  if (!match) return null;
  const span = Math.max(match.length, Math.min(chunkText.length, fullText.length - match.index));
  return { charStart: match.index, charEnd: match.index + span, text: chunkText };
}

// Fallback 3: anchor on the chunk's opening sentence.
function findOpeningFallback(fullText: string, chunkText: string): ChunkHighlight | null {
  const opening = chunkText.slice(0, 100).trim();
  const openIdx = opening.length >= 30 ? fullText.indexOf(opening) : -1;
  if (openIdx === -1) return null;
  return {
    charStart: openIdx,
    charEnd: Math.min(openIdx + chunkText.length, fullText.length),
    text: chunkText,
  };
}

/**
 * Locate a chunk's text inside the frontmatter-stripped document body.
 * Stored charStart/charEnd are computed against cleaned content and can drift,
 * so we locate the real text directly with graceful fallbacks.
 */
export function locateChunkInBody(fullText: string, chunkText: string): ChunkHighlight | null {
  if (!chunkText) return null;
  const exactIdx = fullText.indexOf(chunkText);
  if (exactIdx !== -1) {
    return { charStart: exactIdx, charEnd: exactIdx + chunkText.length, text: chunkText };
  }
  return (
    findCleanedFallback(fullText, chunkText)
    ?? findFlexibleFallback(fullText, chunkText)
    ?? findOpeningFallback(fullText, chunkText)
    ?? { charStart: -1, charEnd: -1, text: chunkText }
  );
}

export function linkifyDocumentAnchors(text: string, anchorOrder: string[]): string {
  return linkifyAnchorMarkers(text, anchorOrder);
}

export interface ParsedDocumentFrontmatter {
  fmFields: Array<[string, string]>;
  fmTags: string[];
  body: string;
}

export function parseDocumentFrontmatter(
  rawContent: string | undefined,
  fallbackContent: string,
): ParsedDocumentFrontmatter {
  if (!rawContent) return { fmFields: [], fmTags: [], body: fallbackContent };
  const { yaml, body } = splitFrontmatter(rawContent);
  if (yaml === null) return { fmFields: [], fmTags: [], body: fallbackContent };
  const parsed = parseFrontmatterFields(yaml);
  return { fmFields: parsed.fields, fmTags: parsed.tags, body };
}

function findFencePositions(text: string): number[] {
  const positions: number[] = [];
  let idx = text.indexOf('```');
  while (idx !== -1) {
    positions.push(idx);
    idx = text.indexOf('```', idx + 3);
  }
  return positions;
}

function snapFenceStart(positions: number[], start: number): number {
  let priorCount = 0;
  for (let i = 0; i < positions.length; i++) {
    const f = positions[i];
    if (start > f && start < f + 3) {
      return i % 2 === 0 ? f : f + 3;
    }
    if (f + 3 <= start) priorCount++;
    else break;
  }
  if (priorCount % 2 !== 1) return start;
  const openPos = positions[priorCount - 1];
  return start - openPos < 2000 ? openPos : start;
}

function snapInsideFenceEndToken(
  positions: number[],
  fenceIdx: number,
  end: number,
  minEnd: number,
): number {
  const f = positions[fenceIdx];
  if (fenceIdx % 2 === 1) return f + 3;
  const closePos = positions[fenceIdx + 1];
  if (closePos !== undefined && closePos - end < 2000) return closePos + 3;
  return f >= minEnd ? f : end;
}

function snapFenceEnd(positions: number[], end: number, minEnd: number): number {
  let priorCount = 0;
  for (let i = 0; i < positions.length; i++) {
    const f = positions[i];
    if (end > f && end < f + 3) {
      return snapInsideFenceEndToken(positions, i, end, minEnd);
    }
    if (f + 3 <= end) priorCount++;
    else break;
  }
  if (priorCount % 2 !== 1) return end;
  const closePos = positions[priorCount];
  return closePos !== undefined && closePos - end < 2000 ? closePos + 3 : end;
}

/** Clamp highlight bounds and snap outward if a cut lands inside a fenced code block. */
export function snapHighlightBounds(
  fullText: string,
  rawStart: number,
  rawEnd: number,
): { start: number; end: number } {
  const clampedStart = Math.max(0, Math.min(rawStart, fullText.length));
  const clampedEnd = Math.max(clampedStart, Math.min(rawEnd, fullText.length));
  const positions = findFencePositions(fullText);
  if (positions.length === 0) return { start: clampedStart, end: clampedEnd };
  const start = snapFenceStart(positions, clampedStart);
  const end = Math.max(start, snapFenceEnd(positions, clampedEnd, start));
  return { start, end };
}

export function prettyFmValue(key: string, value: string): string {
  if (key === 'captured') {
    const d = new Date(value);
    if (!isNaN(d.getTime())) {
      return d.toLocaleString(undefined, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    }
  }
  if (key === 'word count') {
    const n = Number(value);
    if (Number.isFinite(n)) return `${n.toLocaleString()} words`;
  }
  return value;
}

export function formatFmKey(key: string): string {
  return key
    .split(' ')
    .map(word => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

export function formatBibtex(doc: LocalDocument): string {
  if (doc.bibtex) return doc.bibtex;
  const year = new Date(doc.capturedAt).getFullYear() || new Date().getFullYear();
  const accessed = new Date(doc.capturedAt).toLocaleDateString();
  return `@misc{magpie-ref-${doc.id.slice(0, 8)},
  title = {${doc.title}},
  howpublished = {\\url{${doc.url || ''}}},
  year = {${year}},
  note = {Online; accessed ${accessed}}
}`;
}
