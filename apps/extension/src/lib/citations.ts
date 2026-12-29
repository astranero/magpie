// ─────────────────────────────────────────────
// Citation Parser — AI Research Assistant
// ─────────────────────────────────────────────
// Parses AI responses to extract citation markers [anchorId]
// and maps them back to source chunks in the database.

import { getChunkByAnchor, getDocument, type Chunk } from './db';

export interface Citation {
  anchorId: string;
  docId: string;
  docTitle: string;
  docUrl: string;
  chunkText: string;
  sectionPath: string;
  heading: string;
}

export interface ParsedSegment {
  text: string;
  citation?: Citation;
}

export interface ParsedResponse {
  segments: ParsedSegment[];
  citations: Citation[];       // deduplicated list of all citations
  rawText: string;             // original response text
}

// Matches [anchorId] patterns like [d3.s2.p4] or [d3ab01.s0.p1.0]
export const ANCHOR_PATTERN_SOURCE = '[a-z]\\w{1,8}\\.s\\d+\\.p\\d+(?:\\.\\d+)?';
export const CITATION_REGEX = /\[([a-z]\w{1,8}\.s\d+\.p\d+(?:\.\d+)?)\]/g;
export const CODE_SPAN_OR_FENCE_RE =
  /(```[\s\S]*?```|~~~[\s\S]*?~~~|``(?:[^`]|`(?!`))*``|`[^`]*`)/g;
const LINKIFIED_CITE_RE = /\[\[\d+\]\(#cite:[^)]+\)\]|\[(?:\[\d+\]|\d+)\]\(#cite:[^)]+\)/g;
const COMBINED_CITE_RE =
  /\[([a-z]\w{1,8}\.s\d+\.p\d+(?:\.\d+)?)\]|\(#[cC][iI][tT][eE]:([a-zA-Z]\w{1,8}\.[sS]\d+\.[pP]\d+(?:\.\d+)?)\)/g;
const PRELINKED_CITE_NUM_RE =
  /\[(?:\[(\d+)\]|(\d+))\]\(#[cC][iI][tT][eE]:([a-zA-Z]\w{1,8}\.[sS]\d+\.[pP]\d+(?:\.\d+)?)\)/g;
const PRELINKED_URL_NUM_RE = /\[\[(\d+)\]\(https?:\/\/[^)]+\)\]/gi;

/**
 * Apply a string transform only to non-code markdown segments, preserving
 * fenced code blocks (` ``` ` / ` ~~~ `) and inline code spans verbatim.
 */
export function transformOutsideCode(text: string, transform: (segment: string) => string): string {
  if (!text) return '';
  const parts = text.split(CODE_SPAN_OR_FENCE_RE);
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = transform(parts[i]);
  }
  return parts.join('');
}

/**
 * Models sometimes emit grouped citations like [a.s1.p2, b.s3.p4] instead of
 * [a.s1.p2][b.s3.p4]. Split grouped anchor brackets into individual brackets
 * while preserving fenced code blocks, inline code spans, and ordinary numbers
 * in prose (e.g. "Python 3", "Section 5.").
 */
export function normalizeCitations(text: string): string {
  if (!text) return '';
  const groupRegex = new RegExp(
    `\\[(${ANCHOR_PATTERN_SOURCE}(?:\\s*,\\s*${ANCHOR_PATTERN_SOURCE})+)\\]`,
    'g'
  );
  return transformOutsideCode(text, (seg) =>
    seg.replace(groupRegex, (_full, group: string) =>
      group.split(',').map(a => `[${a.trim()}]`).join('')
    )
  );
}

/**
 * Extract unique citation anchors in document order across raw `[anchor]`
 * markers (including grouped `[a, b]` lists) and pre-linkified `(#cite:anchor)`
 * links, while skipping fenced code blocks and inline code spans.
 */
export function extractAnchorOrder(text: string): string[] {
  if (!text) return [];
  const normalized = normalizeCitations(text);
  const order: string[] = [];
  const seen = new Set<string>();
  const parts = normalized.split(CODE_SPAN_OR_FENCE_RE);
  for (let i = 0; i < parts.length; i += 2) {
    const re = new RegExp(COMBINED_CITE_RE.source, 'g');
    let match: RegExpExecArray | null;
    while ((match = re.exec(parts[i])) !== null) {
      const anchor = match[1] || match[2];
      if (anchor && !seen.has(anchor)) {
        seen.add(anchor);
        order.push(anchor);
      }
    }
  }
  return order;
}

function scanPrelinkedSegment(
  seg: string,
  byAnchor: Map<string, number>,
  currentMax: number
): number {
  let maxNum = currentMax;
  const citeRe = new RegExp(PRELINKED_CITE_NUM_RE.source, 'g');
  let match: RegExpExecArray | null;
  while ((match = citeRe.exec(seg)) !== null) {
    const num = Number(match[1] || match[2]);
    if (!Number.isFinite(num) || num <= 0) continue;
    maxNum = Math.max(maxNum, num);
    if (!byAnchor.has(match[3])) byAnchor.set(match[3], num);
  }
  const urlRe = new RegExp(PRELINKED_URL_NUM_RE.source, 'gi');
  while ((match = urlRe.exec(seg)) !== null) {
    const num = Number(match[1]);
    if (Number.isFinite(num) && num > maxNum) maxNum = num;
  }
  return maxNum;
}

function collectPrelinkedNumbers(text: string): { byAnchor: Map<string, number>; maxNum: number } {
  const byAnchor = new Map<string, number>();
  let maxNum = 0;
  const parts = text.split(CODE_SPAN_OR_FENCE_RE);
  for (let i = 0; i < parts.length; i += 2) {
    maxNum = scanPrelinkedSegment(parts[i], byAnchor, maxNum);
  }
  return { byAnchor, maxNum };
}

/**
 * Assign display citation numbers for each anchor. When pre-linkified
 * `[n](#cite:...)` or `[[n](https://...)]` citations exist outside code,
 * preserve their existing numbers and number remaining raw anchors after maxNum.
 */
export function buildAnchorNumberMap(text: string, anchorOrder: string[]): Map<string, number> {
  const normalized = normalizeCitations(text);
  const { byAnchor, maxNum } = collectPrelinkedNumbers(normalized);
  if (maxNum === 0) {
    const assigned = new Map<string, number>();
    anchorOrder.forEach((anchor, idx) => {
      if (!assigned.has(anchor)) assigned.set(anchor, idx + 1);
    });
    return assigned;
  }
  const assigned = new Map<string, number>(byAnchor);
  let nextNum = maxNum + 1;
  for (const anchor of anchorOrder) {
    if (!assigned.has(anchor)) assigned.set(anchor, nextNum++);
  }
  return assigned;
}

/**
 * Rewrite raw `[anchor]` markers (including grouped `[a, b]` citations) into
 * numbered `[n](#cite:anchor)` links outside code blocks/inline code without
 * colliding with pre-linkified citation numbers.
 */
export function linkifyAnchorMarkers(
  text: string,
  anchorOrder: string[],
  numberMap?: Map<string, number>
): string {
  if (!text) return '';
  const normalized = normalizeCitations(text);
  const assigned = numberMap ?? buildAnchorNumberMap(normalized, anchorOrder);
  const re = new RegExp(CITATION_REGEX.source, 'g');
  return transformOutsideCode(normalized, (seg) =>
    seg.replace(re, (full, anchor: string) => {
      const num = assigned.get(anchor);
      return num !== undefined ? `[${num}](#cite:${anchor})` : full;
    })
  );
}

function collectRawAnchorIds(normalizedText: string): string[] {
  const anchorIds = new Set<string>();
  const parts = normalizedText.split(CODE_SPAN_OR_FENCE_RE);
  for (let i = 0; i < parts.length; i += 2) {
    const regex = new RegExp(CITATION_REGEX.source, 'g');
    let match: RegExpExecArray | null;
    while ((match = regex.exec(parts[i])) !== null) {
      anchorIds.add(match[1]);
    }
  }
  return Array.from(anchorIds);
}

async function resolveAnchorIds(anchorIds: string[]): Promise<Map<string, Citation>> {
  const citationMap = new Map<string, Citation>();
  const docCache = new Map<string, Promise<Awaited<ReturnType<typeof getDocument>>>>();
  const loadDoc = (docId: string) => {
    let p = docCache.get(docId);
    if (!p) {
      p = getDocument(docId);
      docCache.set(docId, p);
    }
    return p;
  };

  await Promise.all(
    anchorIds.map(async (anchorId) => {
      const chunk = await getChunkByAnchor(anchorId);
      if (!chunk) return;
      const doc = await loadDoc(chunk.docId);
      citationMap.set(anchorId, {
        anchorId,
        docId: chunk.docId,
        docTitle: doc?.title || 'Unknown',
        docUrl: doc?.url || '',
        chunkText: chunk.text.slice(0, 300), // preview
        sectionPath: chunk.sectionPath,
        heading: chunk.heading
      });
    })
  );
  return citationMap;
}

function pushTextSegment(segments: ParsedSegment[], text: string): void {
  if (!text) return;
  const prev = segments[segments.length - 1];
  if (prev && !prev.citation) {
    prev.text += text;
  } else {
    segments.push({ text });
  }
}

function makeUnresolvedCitation(anchorId: string): Citation {
  return {
    anchorId,
    docId: '',
    docTitle: 'Unknown source',
    docUrl: '',
    chunkText: '',
    sectionPath: '',
    heading: ''
  };
}

function buildParsedSegments(
  normalizedText: string,
  citationMap: Map<string, Citation>
): ParsedSegment[] {
  const segments: ParsedSegment[] = [];
  const parts = normalizedText.split(CODE_SPAN_OR_FENCE_RE);
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 1) {
      pushTextSegment(segments, parts[i]);
      continue;
    }
    let lastIndex = 0;
    const splitRegex = new RegExp(CITATION_REGEX.source, 'g');
    let match: RegExpExecArray | null;
    while ((match = splitRegex.exec(parts[i])) !== null) {
      pushTextSegment(segments, parts[i].slice(lastIndex, match.index));
      const anchorId = match[1];
      segments.push({
        text: match[0],
        citation: citationMap.get(anchorId) || makeUnresolvedCitation(anchorId)
      });
      lastIndex = match.index + match[0].length;
    }
    pushTextSegment(segments, parts[i].slice(lastIndex));
  }
  return segments.length > 0 ? segments : [{ text: normalizedText }];
}

/**
 * Parse an AI response to extract citation markers and resolve them
 * against the IndexedDB chunk store in parallel (avoiding sequential N+1 reads).
 */
export async function parseResponseCitations(responseText: string): Promise<ParsedResponse> {
  const normalized = normalizeCitations(responseText);
  const anchorIds = collectRawAnchorIds(normalized);
  const citationMap = await resolveAnchorIds(anchorIds);
  const segments = buildParsedSegments(normalized, citationMap);

  return {
    segments,
    citations: [...citationMap.values()],
    rawText: responseText
  };
}

/**
 * Context compression helper. Removes common filler words/phrases at sentence boundaries
 * and normalizes whitespace to maximize payload density in LLM prompts.
 */
export function compressText(text: string): string {
  if (!text) return '';
  return text
    // Strip common filler phrases at sentence boundaries (start of paragraph or after periods)
    .replace(/(?:^|(?:\.\s+))\b(furthermore|moreover|consequently|in order to|as a matter of fact|needless to say|without a doubt|it is important to note that|it should be noted that|as previously mentioned|as stated above)\b,?\s*/gi, (match) => {
      const hasPeriod = match.startsWith('.');
      return hasPeriod ? '. ' : '';
    })
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Build citation-anchored context from chunks for the AI prompt.
 * Each chunk's text is prefixed with its anchor marker.
 */
export function buildCitationContext(
  chunks: Chunk[],
  docTitles: Map<string, string>,
  maxChars: number = 30000
): string {
  let context = '';
  const groups: Map<string, Chunk[]> = new Map();
  for (const chunk of chunks) {
    let list = groups.get(chunk.docId);
    if (!list) {
      list = [];
      groups.set(chunk.docId, list);
    }
    list.push(chunk);
  }

  for (const [docId, docChunks] of groups.entries()) {
    if (context.length > maxChars) break;
    const title = docTitles.get(docId) || 'Unknown';
    context += `\n[Source Document: ${title}]\n`;
    for (const chunk of docChunks) {
      if (context.length > maxChars) break;
      const compressed = compressText(chunk.text);
      context += `[${chunk.anchorId}] ${compressed}\n\n`;
    }
  }

  return context;
}

/**
 * System prompt that enforces source-grounded citation.
 */
export const CITATION_SYSTEM_PROMPT =
  `You are a strict, factual AI Research Assistant. Answer ONLY using the excerpts provided in the --- SOURCES --- section below.\n` +
  `STRICT GROUNDING RULES:\n` +
  `1. DO NOT use external knowledge. Do NOT mention products, tools, or concepts that are not explicitly written in the provided sources below.\n` +
  `2. Summarize what the provided source documents ACTUALLY discuss (e.g. if the sources discuss Kimi K3, Godot, Claude Fable 5, or Blender, summarize those).\n` +
  `3. For every factual claim, cite its source anchor in brackets immediately after the claim e.g. "Kimi K3 handles 3D Blender modeling [d3ab01.s1.p2]". Copy the exact [anchor_id] string from the start of the source paragraph into brackets.\n` +
  `   ONE anchor per bracket. For multiple sources write [d3ab01.s1.p2][d3ab01.s4.p1] — NEVER write simple single digits like "art 1" or comma-separate inside one bracket.\n` +
  `4. If the provided sources do NOT contain any information about the user's question, reply with ONLY the exact token NO_SOURCES_IN_WORKSPACE and nothing else.\n` +
  `5. Never fabricate citations or use anchor IDs that don't exist in the provided context.\n` +
  `6. Use structured formatting with clear headings and bullet points.\n`;

/**
 * Strip citation markers (including grouped anchors) from text for plain display
 * while preserving fenced code blocks and inline code spans.
 */
export function stripCitations(text: string): string {
  if (!text) return '';
  return transformOutsideCode(normalizeCitations(text), (seg) =>
    seg.replace(CITATION_REGEX, '').replace(/\s+\./g, '.').replace(/\s{2,}/g, ' ')
  ).trim();
}

/**
 * Strip both raw [anchorId] markers (including grouped anchors) and
 * pre-linkified #cite markdown links while preserving fenced code blocks and
 * inline code spans verbatim.
 */
export function stripCitationsForCopy(text: string): string {
  if (!text) return '';
  return transformOutsideCode(text, (seg) =>
    normalizeCitations(seg)
      .replace(LINKIFIED_CITE_RE, '')
      .replace(CITATION_REGEX, '')
      .replace(/[ \t]+([,;!?]|\.(?![A-Za-z0-9_])|:(?![/\w]))/g, '$1')
      .replace(/[ \t]{2,}/g, ' ')
  ).trim();
}
