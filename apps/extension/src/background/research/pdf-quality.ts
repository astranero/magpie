import type { LlmChatFn } from './types';

function hasLetterSpacedWords(text: string): boolean {
  const letterSpaced = (text.match(/\b[A-Z] [A-Z] [A-Z]\b/g) || []).length;
  return letterSpaced >= 3;
}

function hasHighSingleCharRatio(text: string): boolean {
  const tokens = text.split(/\s+/).filter(t => t.length > 0);
  if (tokens.length <= 50) return false;
  const singleChar = tokens.filter(t => t.length === 1 && /[a-zA-Z]/.test(t)).length;
  return singleChar / tokens.length > 0.12;
}

function hasThinPageSections(text: string): boolean {
  const pageMatches = text.match(/## Page \d+/g) || [];
  if (pageMatches.length < 4) return false;
  return text.length / pageMatches.length < 400;
}

function hasRepeatedRunningHeaders(text: string): boolean {
  const lines = text.split('\n').map(l => l.trim()).filter(l => l.length > 10 && l.length < 80);
  const lineCounts = new Map<string, number>();
  for (const l of lines) lineCounts.set(l, (lineCounts.get(l) || 0) + 1);
  return [...lineCounts.values()].some(n => n >= 4);
}

/**
 * Detect garbled PDF extraction: letter-spaced words, high single-char ratio,
 * thin page sections, repeated running headers. Returns true when >= 2 fire.
 */
export function isGarbledPdf(text: string): boolean {
  const signals = [
    hasLetterSpacedWords(text),
    hasHighSingleCharRatio(text),
    hasThinPageSections(text),
    hasRepeatedRunningHeaders(text),
  ];
  return signals.filter(Boolean).length >= 2;
}

const PDF_CLEAN_CHUNK_CHARS = 14_000;

function findPdfChunkBreak(window: string): { cut: number; skip: number } {
  const minPageCut = Math.floor(window.length * 0.3);
  const pageBreak = window.lastIndexOf('\n\n## Page ');
  if (pageBreak >= minPageCut) return { cut: pageBreak, skip: 2 };
  const minSoftCut = Math.floor(window.length * 0.5);
  const paraBreak = window.lastIndexOf('\n\n');
  if (paraBreak >= minSoftCut) return { cut: paraBreak, skip: 2 };
  const lineBreak = window.lastIndexOf('\n');
  if (lineBreak >= minSoftCut) return { cut: lineBreak, skip: 1 };
  const spaceBreak = window.lastIndexOf(' ');
  if (spaceBreak >= minSoftCut) return { cut: spaceBreak, skip: 1 };
  return { cut: window.length, skip: 0 };
}

/**
 * Split extracted PDF markdown into <= maxChars chunks along page, paragraph,
 * line, or word boundaries without dropping any content.
 */
export function splitPdfIntoChunks(raw: string, maxChars = PDF_CLEAN_CHUNK_CHARS): string[] {
  if (raw.length <= maxChars) return [raw];
  const chunks: string[] = [];
  let offset = 0;
  while (offset < raw.length) {
    if (raw.length - offset <= maxChars) {
      chunks.push(raw.slice(offset));
      break;
    }
    const window = raw.slice(offset, offset + maxChars);
    const { cut, skip } = findPdfChunkBreak(window);
    chunks.push(window.slice(0, cut));
    offset += cut + skip;
  }
  return chunks;
}

async function cleanSinglePdfChunk(
  chunk: string,
  sys: string,
  llmChatFn: LlmChatFn
): Promise<string> {
  const minLen = chunk.length >= 400 ? 201 : Math.max(1, Math.floor(chunk.length * 0.5));
  try {
    const cleaned = (await llmChatFn(sys, chunk)).trim();
    return cleaned.length >= minLen ? cleaned : chunk;
  } catch {
    return chunk;
  }
}

/**
 * LLM-powered cleanup of garbled PDF text. Processes the entire document in
 * <= 14,000-character chunks so long papers are never silently truncated.
 * The caller is responsible for appending the raw text as a reference block.
 */
export async function cleanPdfText(raw: string, llmChatFn: LlmChatFn): Promise<string> {
  if (!raw.trim()) return raw;
  const sys =
    `You are a document editor cleaning up academic paper text extracted from a PDF by pdf.js.
The extraction is often garbled: broken words like "T a b l e" instead of "Table", letter-spaced
headings, scrambled two-column layout, running page headers/footers bleeding mid-paragraph,
and algorithm pseudocode turned into symbol soup.

Your job:
1. Fix broken/letter-spaced words (reconstruct them).
2. Remove page headers, footers, and author affiliations that bleed between paragraphs.
3. Reconstruct tables as proper markdown tables where recognisable.
4. Normalise math notation to readable inline text (e.g. "α" → "α", "∑" → "sum").
5. Preserve ALL original content — do not summarise or omit anything.
6. Output ONLY the cleaned paper text in markdown, nothing else.`;

  const chunks = splitPdfIntoChunks(raw, PDF_CLEAN_CHUNK_CHARS);
  const cleanedChunks: string[] = [];
  for (const chunk of chunks) {
    cleanedChunks.push(await cleanSinglePdfChunk(chunk, sys, llmChatFn));
  }
  return cleanedChunks.join('\n\n');
}

/**
 * Wrap a cleaned PDF body and its raw extraction into a single pure-markdown
 * document (no raw HTML tags).
 */
export function buildCleanedPdfDoc(cleanText: string, rawText: string): string {
  return (
    cleanText.trim() +
    `\n\n---\n\n` +
    `## Raw PDF extraction (reference only — not indexed)\n\n` +
    rawText.trim()
  );
}
