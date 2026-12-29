// ─────────────────────────────────────────────
// Shared HTML -> Markdown extraction helpers
// ─────────────────────────────────────────────
// Used by both content/content.ts (live tab DOM) and offscreen/parse.worker.ts
// (background linkedom DOM) so normalization, coverage fallback, title rescue,
// and word counting stay identical across capture paths.

import TurndownService from 'turndown';
import { assessCoverage, demoteRunawayHeadings } from './extraction-quality';
import { funnyCaptureTitle, titleIsUnusable } from './funny-title';

/** Create the standard Turndown instance used across capture paths. */
export function createTurndownService(): TurndownService {
  return new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
}

/** Collapse excessive blank lines and demote paragraph-length headings. */
export function normalizeExtractedMarkdown(markdown: string): string {
  return demoteRunawayHeadings(markdown.replace(/\n{4,}/g, '\n\n\n').trim());
}

/** Count whitespace-delimited words in extracted markdown. */
export function countWords(text: string): number {
  return text.split(/\s+/).filter(w => w.length > 0).length;
}

/**
 * If Readability kept too little of a substantial page (and it isn't a bot
 * challenge), fall back to converting the full body when that yields more text.
 */
export function applyCoverageFallback(
  markdown: string,
  pageText: string,
  renderFullBody: () => string,
): string {
  const coverage = assessCoverage(markdown, pageText);
  if (!coverage.ok && !coverage.blocked) {
    const fullMd = renderFullBody().replace(/\n{4,}/g, '\n\n\n').trim();
    if (fullMd.length > markdown.length) return fullMd;
  }
  return markdown;
}

/**
 * Extract a meaningful title from markdown content by looking for the first
 * heading or substantial opening line. Falls back to `fallback` if none found.
 */
export function extractTitleFromMarkdown(markdown: string, fallback: string): string {
  for (const headingMatch of markdown.matchAll(/^#{1,2}\s+(.+)$/gm)) {
    const extracted = headingMatch[1].trim();
    if (
      extracted.length > 5 &&
      extracted.length <= 120 &&
      !/^(introduction|overview|table of contents|summary|abstract)$/i.test(extracted)
    ) {
      return extracted;
    }
  }

  const lines = markdown.split('\n').filter(l => l.trim().length > 10);
  if (lines.length > 0) {
    const firstLine = lines[0].replace(/^\*\*|\*\*$/g, '').replace(/^[>#\-*]+\s*/, '').trim();
    if (firstLine.length > 10 && firstLine.length < 120) {
      return firstLine;
    }
  }

  return fallback;
}

/**
 * Check if a title looks like a generic site/app name rather than content title.
 */
export function isGenericTitle(title: string): boolean {
  const cleaned = title.trim().replace(/[\u200E\u200F\u200B\u200C\u200D\uFEFF\u00AD]/gu, '').trim();
  const genericPatterns = [
    /^google\s*(gemini|docs|sheets|slides|drive|ai|bard)?$/i,
    /^\u200e?google\s*(gemini)?$/i,
    /^chatgpt(?:\s*[-–—|:]\s*(?:new\s+chat)?)?$/i,
    /^claude(?:\s+(?:ai|assistant)|\s*[-–—|:]\s*(?:ai|assistant|new\s+chat)?)?$/i,
    /^perplexity(?:\s+ai|\s*[-–—|:]\s*(?:ai)?)?$/i,
    /^notion$/i,
    /^untitled$/i,
    /^new\s+(tab|page|document)$/i,
    /^gemini$/i,
  ];
  return genericPatterns.some(p => p.test(cleaned));
}

/**
 * Resolve a clean display title from candidate title, extracted markdown, and URL.
 */
export function resolveExtractedTitle(rawTitle: string, markdown: string, url: string): string {
  let title = rawTitle;
  if (isGenericTitle(title)) {
    title = extractTitleFromMarkdown(markdown, title);
  }
  if (isGenericTitle(title) || titleIsUnusable(title)) {
    return funnyCaptureTitle(url);
  }
  return title;
}
