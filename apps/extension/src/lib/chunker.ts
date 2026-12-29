// ─────────────────────────────────────────────
// Semantic Chunker — AI Research Assistant
// ─────────────────────────────────────────────
// Layout-aware paragraph-level chunking with citation anchors.
// Splits markdown at natural boundaries (headings, paragraphs)
// and assigns stable anchor IDs for citation mapping.

import type { Chunk } from './db-types';
import { cleanContent } from './content-cleaner';
import { splitFrontmatter } from './frontmatter';

export interface ChunkInput {
  docShortId: string;  // short ID for anchor generation (e.g. "d3")
  content: string;     // full markdown content
}

interface Para {
  text: string;
  /** Real offset of this paragraph's first character in the cleaned content. */
  start: number;
}

interface Section {
  heading: string;
  level: number;
  path: string[];   // heading hierarchy
  paragraphs: Para[];
  startChar: number;
}

interface ChunkBuildState {
  chunks: Omit<Chunk, 'id' | 'docId'>[];
  globalChunkIndex: number;
  lastChunkSectionIdx: number;
}

const MIN_CHUNK_CHARS = 50;
// Aligned to multilingual-e5-small's 512-token context window so full text is embedded.
const MAX_CHUNK_CHARS = 1400;
const MAX_CHUNK_SLACK = 1.15;
// Losslessly partitions text into sentences/segments, preserving both leading
// punctuation and trailing clauses that lack terminal punctuation.
const SENTENCE_RE = /[^.!?\n。！？]+(?:[.!?\n。！？]+[\s]*|$)|[.!?\n。！？]+[\s]*/g;

/**
 * Detect paragraphs that carry no citable knowledge: pure markup (images,
 * horizontal rules, table separator rows) or link farms.
 */
function isNoiseParagraph(text: string): boolean {
  const stripped = text.trim();
  if (!stripped) return true;
  if (!/\p{L}/u.test(stripped)) return true;
  if (/^[\s|:\-=_*]+$/.test(stripped)) return true;
  if (/^(!\[[^\]]*\]\([^)]*\)\s*)+$/.test(stripped)) return true;

  const links = stripped.match(/!?\[[^\]]*\]\([^)]*\)/g);
  if (links && links.length >= 2) {
    const linkChars = links.reduce((n, l) => n + l.length, 0);
    if (linkChars / stripped.length >= 0.7) return true;
  }

  const tokens = stripped.split(/\s+/);
  if (tokens.length >= 15) {
    const numericish = tokens.filter(t => /^[\d.,%()\[\]±:+\-—–]+$/.test(t)).length;
    if (numericish / tokens.length >= 0.4) return true;
  }
  return false;
}

function prependOverlapSentence(subChunks: string[], subIdx: number): string {
  const rawSubText = subChunks[subIdx];
  if (subIdx === 0) return rawSubText;

  const prevSentences = subChunks[subIdx - 1].match(SENTENCE_RE);
  if (!prevSentences || prevSentences.length < 2) return rawSubText;

  const lastSent = prevSentences[prevSentences.length - 1].trim();
  if (lastSent.length > 20 && lastSent.length < MAX_CHUNK_CHARS * 0.2) {
    return lastSent + ' ' + rawSubText;
  }
  return rawSubText;
}

interface ParagraphContext {
  docShortId: string;
  section: Section;
  sectionPath: string;
  sIdx: number;
  pIdx: number;
  state: ChunkBuildState;
}

function emitOversizedParagraph(ctx: ParagraphContext, text: string, charStart: number): void {
  const { docShortId, section, sectionPath, sIdx, pIdx, state } = ctx;
  const subSpans = splitAtSentences(text, MAX_CHUNK_CHARS);
  const subTexts = subSpans.map(s => s.text);

  for (let subIdx = 0; subIdx < subSpans.length; subIdx++) {
    const span = subSpans[subIdx];

    state.lastChunkSectionIdx = sIdx;
    state.chunks.push({
      chunkIndex: state.globalChunkIndex++,
      text: prependOverlapSentence(subTexts, subIdx),
      heading: section.heading,
      sectionPath,
      paragraphIndex: pIdx,
      anchorId: `${docShortId}.s${sIdx}.p${pIdx}.${subIdx}`,
      charStart: charStart + span.start,
      charEnd: charStart + span.end,
    });
  }
}

function processParagraph(ctx: ParagraphContext): void {
  const { docShortId, section, sectionPath, sIdx, pIdx, state } = ctx;
  const para = section.paragraphs[pIdx];
  const text = para.text.trim();
  if (!text || isNoiseParagraph(text)) return;

  const leadWs = para.text.length - para.text.trimStart().length;
  const charStart = para.start + leadWs;

  if (text.length < MIN_CHUNK_CHARS && pIdx < section.paragraphs.length - 1) {
    const next = section.paragraphs[pIdx + 1];
    next.text = text + '\n\n' + next.text;
    next.start = charStart;
    return;
  }

  if (text.length < MIN_CHUNK_CHARS && state.chunks.length > 0 && state.lastChunkSectionIdx === sIdx) {
    const prev = state.chunks[state.chunks.length - 1];
    prev.text += '\n\n' + text;
    prev.charEnd = charStart + text.length;
    return;
  }

  if (text.length > MAX_CHUNK_CHARS * MAX_CHUNK_SLACK) {
    emitOversizedParagraph(ctx, text, charStart);
    return;
  }

  state.lastChunkSectionIdx = sIdx;
  state.chunks.push({
    chunkIndex: state.globalChunkIndex++,
    text,
    heading: section.heading,
    sectionPath,
    paragraphIndex: pIdx,
    anchorId: `${docShortId}.s${sIdx}.p${pIdx}`,
    charStart,
    charEnd: charStart + text.length,
  });
}

/**
 * Parse markdown into semantic chunks with citation anchors.
 * Returns Chunk objects (minus `id` and `docId` — those are set by the DB layer).
 */
export function chunkDocument(input: ChunkInput): Omit<Chunk, 'id' | 'docId'>[] {
  const { docShortId, content: rawContent } = input;
  const withoutFm = splitFrontmatter(rawContent).body;
  const content = cleanContent(withoutFm);
  const sections = parseSections(content);
  const state: ChunkBuildState = { chunks: [], globalChunkIndex: 0, lastChunkSectionIdx: -1 };

  for (let sIdx = 0; sIdx < sections.length; sIdx++) {
    const section = sections[sIdx];
    const sectionPath = section.path.join(' > ') || 'Document';
    for (let pIdx = 0; pIdx < section.paragraphs.length; pIdx++) {
      processParagraph({ docShortId, section, sectionPath, sIdx, pIdx, state });
    }
  }

  return state.chunks;
}

interface SectionParseState {
  sections: Section[];
  currentHeading: string;
  currentLevel: number;
  headingStack: string[];
  currentParagraphs: Para[];
  currentParagraph: string;
  currentParaStart: number;
  sectionStartChar: number;
  fenceChar: '`' | '~' | null;
  fenceLen: number;
}

function flushParagraph(state: SectionParseState): void {
  if (state.currentParagraph) {
    state.currentParagraphs.push({ text: state.currentParagraph, start: state.currentParaStart });
  }
  state.currentParagraph = '';
}

function flushSection(state: SectionParseState): void {
  flushParagraph(state);
  if (state.currentParagraphs.length > 0 || state.sections.length === 0) {
    state.sections.push({
      heading: state.currentHeading || 'Document',
      level: state.currentLevel,
      path: [...state.headingStack],
      paragraphs: state.currentParagraphs,
      startChar: state.sectionStartChar,
    });
  }
  state.currentParagraphs = [];
}

function applyHeading(state: SectionParseState, level: number, headingText: string, charPos: number): void {
  flushSection(state);
  while (state.headingStack.length >= level) state.headingStack.pop();
  state.headingStack.push(headingText);
  state.currentHeading = headingText;
  state.currentLevel = level;
  state.sectionStartChar = charPos;
}

function appendLineToParagraph(state: SectionParseState, line: string, charPos: number): void {
  if (state.currentParagraph) {
    state.currentParagraph += '\n' + line;
  } else {
    state.currentParagraph = line;
    state.currentParaStart = charPos;
  }
}

/**
 * Update fenced code block state (CommonMark ``` or ~~~ fences).
 * Returns true when the current line is inside or delimits a fenced block
 * so `#` comments inside code are never misinterpreted as Markdown headings.
 */
function updateFenceState(state: SectionParseState, line: string): boolean {
  if (state.fenceChar === null) {
    const bt = line.match(/^ {0,3}(`{3,})[^`]*$/);
    if (bt) {
      state.fenceChar = '`';
      state.fenceLen = bt[1].length;
      return true;
    }
    const tilde = line.match(/^ {0,3}(~{3,})/);
    if (tilde) {
      state.fenceChar = '~';
      state.fenceLen = tilde[1].length;
      return true;
    }
    return false;
  }

  const closeRe = state.fenceChar === '`' ? /^ {0,3}(`{3,})[ \t]*$/ : /^ {0,3}(~{3,})[ \t]*$/;
  const closeMatch = line.match(closeRe);
  if (closeMatch && closeMatch[1].length >= state.fenceLen) {
    state.fenceChar = null;
    state.fenceLen = 0;
  }
  return true;
}

/**
 * Parse markdown into sections based on heading hierarchy.
 * Each paragraph carries its REAL start offset in the input string.
 */
function parseSections(content: string): Section[] {
  const state: SectionParseState = {
    sections: [],
    currentHeading: '',
    currentLevel: 0,
    headingStack: [],
    currentParagraphs: [],
    currentParagraph: '',
    currentParaStart: 0,
    sectionStartChar: 0,
    fenceChar: null,
    fenceLen: 0,
  };

  let charPos = 0;
  for (const line of content.split('\n')) {
    const inFence = updateFenceState(state, line);
    const headingMatch = inFence ? null : line.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      applyHeading(state, headingMatch[1].length, headingMatch[2].trim(), charPos);
    } else if (line.trim() === '') {
      flushParagraph(state);
    } else {
      appendLineToParagraph(state, line, charPos);
    }
    charPos += line.length + 1;
  }

  flushSection(state);
  return state.sections;
}

interface TextSpan {
  text: string;
  start: number;
  end: number;
}

function trimSpan(text: string, rawStart: number, rawEnd: number): TextSpan | null {
  let start = rawStart;
  let end = rawEnd;
  while (start < end && /\s/.test(text[start])) start++;
  while (end > start && /\s/.test(text[end - 1])) end--;
  if (start >= end) return null;
  return { text: text.slice(start, end), start, end };
}

/**
 * Split a long text into spans at sentence boundaries while preserving exact
 * offsets and original separators (e.g. `\n` or multi-space) on tail merges.
 */
function splitAtSentences(text: string, maxChars: number): TextSpan[] {
  const sentences = text.match(SENTENCE_RE) || [text];
  const ranges: TextSpan[] = [];
  let pos = 0;
  let curStart = 0;
  let curEnd = 0;

  for (const sentence of sentences) {
    const sStart = pos;
    const sEnd = pos + sentence.length;
    pos = sEnd;

    if (curEnd > curStart && (sEnd - curStart) > maxChars) {
      const span = trimSpan(text, curStart, curEnd);
      if (span) ranges.push(span);
      curStart = sStart;
    }
    curEnd = sEnd;
  }

  const last = trimSpan(text, curStart, curEnd);
  if (last) ranges.push(last);

  if (ranges.length > 1 && ranges[ranges.length - 1].text.length < MIN_CHUNK_CHARS * 2) {
    const tail = ranges.pop()!;
    const prev = ranges[ranges.length - 1];
    ranges[ranges.length - 1] = {
      text: text.slice(prev.start, tail.end),
      start: prev.start,
      end: tail.end,
    };
  }

  return ranges.length > 0 ? ranges : [{ text, start: 0, end: text.length }];
}

/**
 * Generate a short document ID for anchor generation.
 * Uses first 6 chars of the full UUID for brevity.
 */
export function makeDocShortId(fullId: string): string {
  return 'd' + fullId.slice(0, 6);
}
