// ─────────────────────────────────────────────
// PDF page layout reconstruction (pure)
// ─────────────────────────────────────────────
// Turns positioned pdf.js text runs into readable markdown, handling two-column
// academic papers, headings, paragraph continuations, and citation brackets.

import { cleanPdfPageMarkdown } from './pdf-text-cleaner';

export interface TextBlock {
  text: string;
  x: number;
  y: number;
  width: number;
  fontSize: number;
}

interface Line {
  y: number;
  x: number;
  text: string;
  fontSize: number;
}

function buildLines(bucket: TextBlock[]): Line[] {
  const out: Line[] = [];
  let current: TextBlock[] = [];
  const flush = () => {
    if (current.length === 0) return;
    current.sort((a, b) => a.x - b.x);
    const lineText = current.map(it => it.text).join(' ').replace(/\s+/g, ' ').trim();
    if (lineText) {
      out.push({
        y: current[0].y,
        x: current[0].x,
        text: lineText,
        fontSize: Math.max(...current.map(it => it.fontSize)),
      });
    }
    current = [];
  };
  for (const item of [...bucket].sort((a, b) => b.y - a.y)) {
    if (current.length > 0 && Math.abs(item.y - current[current.length - 1].y) >= 3) flush();
    current.push(item);
  }
  flush();
  return out;
}

function computeMedianFontSize(items: TextBlock[]): number {
  const fontSizes = items
    .map(it => it.fontSize)
    .filter(s => Number.isFinite(s) && s > 0)
    .sort((a, b) => a - b);
  return fontSizes.length > 0 ? fontSizes[Math.floor(fontSizes.length / 2)] : 10;
}

function extractOrderedLines(items: TextBlock[], pageWidth: number): Line[] {
  const mid = pageWidth / 2;
  const rightStarters = items.filter(it => it.x > mid + 5).length;
  const leftStarters = items.filter(it => it.x < mid - 5 && it.x + it.width < mid + 15).length;
  const twoColumn = items.length > 30 &&
    rightStarters > items.length * 0.25 &&
    leftStarters > items.length * 0.25;

  if (!twoColumn) return buildLines(items);

  const full: TextBlock[] = [];
  const left: TextBlock[] = [];
  const right: TextBlock[] = [];
  for (const it of items) {
    if (it.x < mid - 5 && it.x + it.width > mid + 30) full.push(it);
    else if (it.x > mid + 5) right.push(it);
    else left.push(it);
  }
  return [...buildLines(full), ...buildLines(left), ...buildLines(right)];
}

function formatLineHeading(line: Line, medianFontSize: number): { text: string; isHeader: boolean } {
  const text = line.text;
  if (medianFontSize <= 0 || text.length >= 120) return { text, isHeader: false };
  if (line.fontSize >= medianFontSize * 1.5) return { text: `# ${text}`, isHeader: true };
  if (line.fontSize >= medianFontSize * 1.25) return { text: `## ${text}`, isHeader: true };
  if (line.fontSize >= medianFontSize * 1.12) return { text: `### ${text}`, isHeader: true };
  return { text, isHeader: false };
}

function appendLineToMarkdown(
  pageMarkdown: string,
  lastLine: Line,
  line: Line,
  lineText: string,
  isHeader: boolean
): string {
  const isList = /^(?:[•\-*]|\d+\.)\s+/.test(lineText);
  const verticalGap = lastLine.y - line.y;
  const expectedSpacing = lastLine.fontSize * 1.6;

  if (isHeader || isList || verticalGap > expectedSpacing || verticalGap < 0) {
    return pageMarkdown + '\n\n' + lineText;
  }
  if (pageMarkdown.endsWith('-')) {
    return pageMarkdown.slice(0, -1) + lineText;
  }
  return pageMarkdown + ' ' + lineText;
}

function joinLinesIntoMarkdown(lines: Line[], medianFontSize: number): string {
  let pageMarkdown = '';
  let lastLine: Line | null = null;

  for (const line of lines) {
    const { text: lineText, isHeader } = formatLineHeading(line, medianFontSize);
    pageMarkdown = lastLine
      ? appendLineToMarkdown(pageMarkdown, lastLine, line, lineText, isHeader)
      : pageMarkdown + lineText;
    lastLine = line;
  }
  return pageMarkdown;
}

function cleanupCitationBrackets(markdown: string): string {
  return markdown
    .replace(/\[\s+(\d)/g, '[$1')
    .replace(/(\d)\s+\]/g, '$1]')
    .replace(/\[(\d+(?:\s*,\s*\d+)+)\]/g, (_m, g) => `[${g.replace(/\s+/g, '')}]`)
    .replace(/\[\s+/g, '')
    .replace(/\s+\]/g, '')
    .replace(/[ \t]{2,}/g, ' ');
}

/**
 * Turn positioned text runs from one PDF page into markdown.
 * @param items positioned text runs (from pdf.js getTextContent)
 * @param pageWidth unscaled page width, used for two-column detection
 */
export function buildPageMarkdown(items: TextBlock[], pageWidth: number): string {
  if (items.length === 0) return '';

  const medianFontSize = computeMedianFontSize(items);
  const lines = extractOrderedLines(items, pageWidth);
  const rawMarkdown = joinLinesIntoMarkdown(lines, medianFontSize);
  const cleaned = cleanupCitationBrackets(rawMarkdown);
  return cleanPdfPageMarkdown(cleaned).trim();
}
