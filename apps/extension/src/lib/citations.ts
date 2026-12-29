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
const CODE_SPAN_OR_FENCE_RE = /(```[\s\S]*?```|`[^`]*`)/g;
const LINKIFIED_CITE_RE = /\[\[\d+\]\(#cite:[^)]+\)\]|\[(?:\[\d+\]|\d+)\]\(#cite:[^)]+\)/g;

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
  const parts = text.split(CODE_SPAN_OR_FENCE_RE);
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 1) continue; // preserve code blocks and inline code
    parts[i] = parts[i].replace(groupRegex, (_full, group: string) =>
      group.split(',').map(a => `[${a.trim()}]`).join('')
    );
  }
  return parts.join('');
}

/**
 * Parse an AI response to extract citation markers and resolve them
 * against the IndexedDB chunk store in parallel (avoiding sequential N+1 reads).
 */
export async function parseResponseCitations(responseText: string): Promise<ParsedResponse> {
  // Find all unique anchor IDs in the response
  const anchorIds = new Set<string>();
  let match: RegExpExecArray | null;
  const regex = new RegExp(CITATION_REGEX.source, 'g');

  while ((match = regex.exec(responseText)) !== null) {
    anchorIds.add(match[1]);
  }

  // Resolve all unique anchors concurrently and deduplicate document lookups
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
    Array.from(anchorIds).map(async (anchorId) => {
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

  // Split the response into segments (text + optional citation)
  const segments: ParsedSegment[] = [];
  let lastIndex = 0;
  const splitRegex = new RegExp(CITATION_REGEX.source, 'g');

  while ((match = splitRegex.exec(responseText)) !== null) {
    // Text before this citation
    const textBefore = responseText.slice(lastIndex, match.index);
    if (textBefore) {
      segments.push({ text: textBefore });
    }

    // The citation itself
    const anchorId = match[1];
    const citation = citationMap.get(anchorId);
    segments.push({
      text: match[0], // the [anchorId] marker text
      citation: citation || {
        anchorId,
        docId: '',
        docTitle: 'Unknown source',
        docUrl: '',
        chunkText: '',
        sectionPath: '',
        heading: ''
      }
    });

    lastIndex = match.index + match[0].length;
  }

  // Remaining text after last citation
  const remaining = responseText.slice(lastIndex);
  if (remaining) {
    segments.push({ text: remaining });
  }

  // If no citations found, return the whole text as a single segment
  if (segments.length === 0) {
    segments.push({ text: responseText });
  }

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
 * Strip citation markers from text for plain display.
 */
export function stripCitations(text: string): string {
  return text.replace(CITATION_REGEX, '').replace(/\s+\./g, '.').replace(/\s{2,}/g, ' ').trim();
}

/**
 * Strip both raw [anchorId] markers (including grouped anchors) and
 * pre-linkified #cite markdown links while preserving fenced code blocks and
 * inline code spans verbatim.
 */
export function stripCitationsForCopy(text: string): string {
  if (!text) return '';
  const parts = text.split(CODE_SPAN_OR_FENCE_RE);
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 1) continue; // preserve fenced code blocks and inline code spans
    parts[i] = normalizeCitations(parts[i])
      .replace(LINKIFIED_CITE_RE, '')
      .replace(CITATION_REGEX, '')
      .replace(/[ \t]+([.,;:!?])/g, '$1')
      .replace(/[ \t]{2,}/g, ' ');
  }
  return parts.join('').trim();
}
