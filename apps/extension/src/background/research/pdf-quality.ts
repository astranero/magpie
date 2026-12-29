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

/**
 * LLM-powered cleanup of garbled PDF text. Returns cleaned markdown only.
 * The caller is responsible for appending the raw text as a reference block.
 */
export async function cleanPdfText(raw: string, llmChatFn: LlmChatFn): Promise<string> {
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

  const excerpt = raw.slice(0, 14_000);
  try {
    const cleaned = await llmChatFn(sys, excerpt);
    return cleaned.length > 200 ? cleaned : raw;
  } catch {
    return raw;
  }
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
