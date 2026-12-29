import { LocalDocument } from '../../types';
import { splitFrontmatter, parseFrontmatterFields } from '../../../lib/frontmatter';
import { cleanContent } from '../../../lib/content-cleaner';

// Same inline anchor format the chat renderer uses: [d3ab01.s1.p2] / [d3.s0.p1.0].
// A research report's body carries these; some are pre-linkified to [[n](url)] by
// linkifyReportCitations (known sources), but any whose docShortId wasn't in the
// report's `sources` array stay raw. This regex catches the raw ones so we can turn
// them into clickable chips that jump to the exact source chunk — resolved straight
// from the chunk store, so it works even when the source list is incomplete.
export const CITATION_REGEX = /\[([a-z]\w{1,8}\.s\d+\.p\d+(?:\.\d+)?)\]/g;

const LINKED_CITE_REGEX = /\(#cite:([a-z]\w{1,8}\.s\d+\.p\d+(?:\.\d+)?)\)/gi;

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

function collectUniqueMatches(text: string, regex: RegExp, out: string[]): void {
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    if (!out.includes(match[1])) out.push(match[1]);
  }
}

/** Number anchors by first appearance across raw [anchor] and pre-linkified (#cite:anchor). */
export function extractAnchorOrder(citeBody: string): string[] {
  const order: string[] = [];
  collectUniqueMatches(citeBody, new RegExp(CITATION_REGEX.source, 'g'), order);
  collectUniqueMatches(citeBody, new RegExp(LINKED_CITE_REGEX.source, 'gi'), order);
  return order;
}

export function linkifyDocumentAnchors(text: string, anchorOrder: string[]): string {
  return text.replace(CITATION_REGEX, (full, anchor: string) => {
    const idx = anchorOrder.indexOf(anchor);
    return idx >= 0 ? `[${idx + 1}](#cite:${anchor})` : full;
  });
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

function countFences(s: string): number {
  return (s.match(/```/g) || []).length;
}

function snapFenceStart(fullText: string, start: number): number {
  if (countFences(fullText.slice(0, start)) % 2 !== 1) return start;
  const fenceStart = fullText.lastIndexOf('```', start);
  return fenceStart !== -1 && start - fenceStart < 2000 ? fenceStart : start;
}

function snapFenceEnd(fullText: string, end: number): number {
  if (countFences(fullText.slice(0, end)) % 2 !== 1) return end;
  const fenceEnd = fullText.indexOf('```', end);
  return fenceEnd !== -1 && fenceEnd - end < 2000 ? fenceEnd + 3 : end;
}

/** Clamp highlight bounds and snap outward if a cut lands inside a fenced code block. */
export function snapHighlightBounds(
  fullText: string,
  rawStart: number,
  rawEnd: number,
): { start: number; end: number } {
  const clampedStart = Math.max(0, Math.min(rawStart, fullText.length));
  const clampedEnd = Math.max(clampedStart, Math.min(rawEnd, fullText.length));
  return {
    start: snapFenceStart(fullText, clampedStart),
    end: snapFenceEnd(fullText, clampedEnd),
  };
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
