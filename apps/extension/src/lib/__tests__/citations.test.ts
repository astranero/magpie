import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  stripCitations,
  buildCitationContext,
  CITATION_SYSTEM_PROMPT,
  normalizeCitations,
  stripCitationsForCopy,
  parseResponseCitations,
  extractAnchorOrder,
  buildAnchorNumberMap,
  linkifyAnchorMarkers,
} from '../citations';
import type { Chunk, StoredDocument } from '../db';

const { getChunkByAnchorMock, getDocumentMock } = vi.hoisted(() => ({
  getChunkByAnchorMock: vi.fn(),
  getDocumentMock: vi.fn(),
}));

vi.mock('../db', () => ({
  getChunkByAnchor: getChunkByAnchorMock,
  getDocument: getDocumentMock,
}));

// ─── helpers ────────────────────────────────────────────────────────────────

/** Build a minimal Chunk fixture — only the fields used by buildCitationContext. */
function makeChunk(overrides: Partial<Chunk> & { docId: string; anchorId: string; text: string }): Chunk {
  return {
    id: 'test-id',
    chunkIndex: 0,
    heading: '',
    sectionPath: 'Document',
    paragraphIndex: 0,
    charStart: 0,
    charEnd: overrides.text.length,
    ...overrides,
  };
}

// ─── stripCitations — existing tests ─────────────────────────────────────────

describe('citations', () => {
  it('should strip citation markers', () => {
    const text = 'This is a claim [d1.s1.p1]. Another claim [d1.s2.p2].';
    expect(stripCitations(text)).toBe('This is a claim. Another claim.');
  });

  it('should ignore malformed markers', () => {
    const text = 'This is [not-a-citation] and [d1.s0].';
    expect(stripCitations(text)).toBe('This is [not-a-citation] and [d1.s0].');
  });

  it('should handle complex marker formatting', () => {
    const text = 'Sentence [d1.s1.p1.0] continued.';
    expect(stripCitations(text)).toBe('Sentence continued.');
  });
});

// ─── stripCitations — extended coverage ──────────────────────────────────────

describe('stripCitations — extended', () => {
  it('strips multiple adjacent citations leaving no gap before the period', () => {
    const text = 'claim [d1.s0.p0][d2.s1.p1].';
    expect(stripCitations(text)).toBe('claim.');
  });

  it('strips a citation at the very start of a sentence', () => {
    const text = '[d1.s0.p0] introduces the concept.';
    expect(stripCitations(text)).toBe('introduces the concept.');
  });

  it('strips a citation with no surrounding spaces', () => {
    // Marker sits between two words without spaces — both words remain adjacent
    const text = 'abc[d1.s0.p0]def';
    expect(stripCitations(text)).toBe('abcdef');
  });

  it('leaves text unchanged when there are no citation markers', () => {
    const text = 'Plain text with no citations at all.';
    expect(stripCitations(text)).toBe(text);
  });

  it('does not strip an anchor whose doc-part exceeds 9 characters total', () => {
    // CITATION_REGEX allows [a-z]\w{1,8} = 2–9 chars total for the doc id part
    // 'd' + 9 chars = 10 chars total → exceeds the limit → not matched
    const text = 'Some claim [dverylongi.s0.p0] here.';
    expect(stripCitations(text)).toBe('Some claim [dverylongi.s0.p0] here.');
  });

  it('strips an anchor whose doc-part is exactly 9 characters total (max valid)', () => {
    // 'd' + 8 chars = 9 total → matches \w{1,8} exactly
    const text = 'Some claim [dverylong.s0.p0] here.';
    expect(stripCitations(text)).toBe('Some claim here.');
  });

  it('strips sub-chunk anchors with four-part format (docId.sN.pN.subIdx)', () => {
    const text = 'Fact [d1.s0.p1.2].';
    expect(stripCitations(text)).toBe('Fact.');
  });
});

// ─── buildCitationContext ─────────────────────────────────────────────────────

describe('buildCitationContext', () => {
  it('renders a [Source Document:] header and [anchorId] tag for a single chunk', () => {
    const chunks = [makeChunk({ docId: 'd1', anchorId: 'd1.s0.p0', text: 'Hello world.' })];
    const titles = new Map([['d1', 'Doc A']]);
    const ctx = buildCitationContext(chunks, titles);

    expect(ctx).toContain('[Source Document: Doc A]');
    expect(ctx).toContain('[d1.s0.p0]');
    expect(ctx).toContain('Hello world.');
  });

  it('emits only one [Source Document:] header for multiple chunks from the same document', () => {
    const chunks = [
      makeChunk({ docId: 'd1', anchorId: 'd1.s0.p0', text: 'First chunk.', chunkIndex: 0 }),
      makeChunk({ docId: 'd1', anchorId: 'd1.s0.p1', text: 'Second chunk.', chunkIndex: 1 }),
    ];
    const ctx = buildCitationContext(chunks, new Map([['d1', 'Doc A']]));
    const headerCount = (ctx.match(/\[Source Document:/g) ?? []).length;
    expect(headerCount).toBe(1);
  });

  it('emits separate [Source Document:] headers for each distinct document in order', () => {
    const chunks = [
      makeChunk({ docId: 'd1', anchorId: 'd1.s0.p0', text: 'From doc 1.' }),
      makeChunk({ docId: 'd2', anchorId: 'd2.s0.p0', text: 'From doc 2.' }),
    ];
    const ctx = buildCitationContext(chunks, new Map([['d1', 'Doc A'], ['d2', 'Doc B']]));
    const headerCount = (ctx.match(/\[Source Document:/g) ?? []).length;
    expect(headerCount).toBe(2);
    expect(ctx.indexOf('[Source Document: Doc A]')).toBeLessThan(ctx.indexOf('[Source Document: Doc B]'));
  });

  it('falls back to "Unknown" for a docId not present in the titles map', () => {
    const chunks = [makeChunk({ docId: 'mystery', anchorId: 'mystery.s0.p0', text: 'Text.' })];
    const ctx = buildCitationContext(chunks, new Map());
    expect(ctx).toContain('[Source Document: Unknown]');
  });

  it('stops adding chunks once maxChars is exceeded', () => {
    // 10 chunks, each with 20-char text; maxChars=50 means only the first 1-2 should appear
    const chunks = Array.from({ length: 10 }, (_, i) =>
      makeChunk({ docId: 'd1', anchorId: `d1.s0.p${i}`, text: 'x'.repeat(20), chunkIndex: i })
    );
    const ctx = buildCitationContext(chunks, new Map([['d1', 'D']]), 50);
    const anchorsRendered = (ctx.match(/\[d1\.s0\.p\d+\]/g) ?? []).length;
    expect(anchorsRendered).toBeGreaterThan(0);
    expect(anchorsRendered).toBeLessThan(10);
  });

  it('returns an empty string for an empty chunk list', () => {
    expect(buildCitationContext([], new Map())).toBe('');
  });
});

// ─── CITATION_SYSTEM_PROMPT contract ─────────────────────────────────────────

describe('CITATION_SYSTEM_PROMPT', () => {
  it('instructs the model to answer only from provided sources', () => {
    expect(CITATION_SYSTEM_PROMPT).toContain('Answer ONLY using the excerpts provided in the --- SOURCES --- section below.');
  });

  it('shows a concrete anchor ID example so the model knows the format', () => {
    expect(CITATION_SYSTEM_PROMPT).toContain('d3ab01.s1.p2');
  });

  it('tells the model never to fabricate citations', () => {
    expect(CITATION_SYSTEM_PROMPT.toLowerCase()).toContain('never fabricate');
  });

  it('instructs the model to admit when information is not in sources', () => {
    // Language-independent sentinel (the refusal net works in any language).
    expect(CITATION_SYSTEM_PROMPT).toContain('NO_SOURCES_IN_WORKSPACE');
  });
});

// ─── normalizeCitations & stripCitationsForCopy ──────────────────────────────

describe('normalizeCitations', () => {
  it('splits grouped anchor brackets into individual citation brackets', () => {
    expect(normalizeCitations('Claim [d1.s0.p1, d2.s1.p3].')).toBe('Claim [d1.s0.p1][d2.s1.p3].');
    expect(normalizeCitations('Subchunks [d3ab01.s0.p1.0, d3ab01.s0.p2.1, d9.s2.p0].'))
      .toBe('Subchunks [d3ab01.s0.p1.0][d3ab01.s0.p2.1][d9.s2.p0].');
  });

  it('preserves ordinary numbers in prose such as Python 3, Section 5, and GPT 4', () => {
    const prose = 'Python 3 and GPT 4 improved benchmarks in Section 5. See Table 2 and version 12 release.';
    expect(normalizeCitations(prose)).toBe(prose);
  });

  it('leaves fenced code blocks and inline code untouched', () => {
    const md = 'Use `arr[d1.s0.p1, d2.s0.p2]` in code:\n```\nconst x = [d1.s0.p1, d2.s0.p2];\n```\n~~~\n[d3.s0.p1, d4.s0.p2]\n~~~\nAnd prose [d1.s0.p1, d2.s0.p2].';
    expect(normalizeCitations(md)).toBe(
      'Use `arr[d1.s0.p1, d2.s0.p2]` in code:\n```\nconst x = [d1.s0.p1, d2.s0.p2];\n```\n~~~\n[d3.s0.p1, d4.s0.p2]\n~~~\nAnd prose [d1.s0.p1][d2.s0.p2].'
    );
  });
});

describe('stripCitations grouped normalization and code-fence guard (XC-07-XC07-007)', () => {
  it('strips grouped citations [a, b] in prose while preserving code spans and fences', () => {
    const input = 'Corroborated [d1.s0.p1, d2.s1.p3]. Keep `[d1.s0.p1, d2.s1.p3]` and ```\n[d3.s0.p1]\n``` intact.';
    expect(stripCitations(input)).toBe(
      'Corroborated. Keep `[d1.s0.p1, d2.s1.p3]` and ```\n[d3.s0.p1]\n``` intact.'
    );
  });
});

describe('parseResponseCitations grouped normalization and code-fence guard (XC-07-XC07-007)', () => {
  beforeEach(() => {
    getChunkByAnchorMock.mockReset();
    getDocumentMock.mockReset();
  });

  it('normalizes grouped citations [a, b], resolves every anchor, and skips code spans/fences', async () => {
    const chunks = new Map<string, Chunk>([
      ['d1.s0.p1', makeChunk({ docId: 'doc-1', anchorId: 'd1.s0.p1', text: 'First evidence.' })],
      ['d2.s1.p3', makeChunk({ docId: 'doc-2', anchorId: 'd2.s1.p3', text: 'Second evidence.' })],
    ]);
    const docs = new Map<string, Partial<StoredDocument>>([
      ['doc-1', { id: 'doc-1', title: 'Paper One', url: 'https://example.com/1' }],
      ['doc-2', { id: 'doc-2', title: 'Paper Two', url: 'https://example.com/2' }],
    ]);
    getChunkByAnchorMock.mockImplementation(async (anchor: string) => chunks.get(anchor));
    getDocumentMock.mockImplementation(async (docId: string) => docs.get(docId));

    const raw = 'Code `[d9.s0.p1, d8.s0.p1]` and\n```\n[d7.s0.p1]\n```\nProse [d1.s0.p1, d2.s1.p3].';
    const parsed = await parseResponseCitations(raw);

    expect(parsed.rawText).toBe(raw);
    expect(parsed.citations.map(c => c.anchorId)).toEqual(['d1.s0.p1', 'd2.s1.p3']);
    expect(parsed.citations.map(c => c.docTitle)).toEqual(['Paper One', 'Paper Two']);
    expect(getChunkByAnchorMock).toHaveBeenCalledTimes(2);
    expect(getChunkByAnchorMock).not.toHaveBeenCalledWith('d9.s0.p1');
    expect(getChunkByAnchorMock).not.toHaveBeenCalledWith('d7.s0.p1');

    const citedSegments = parsed.segments.filter(s => s.citation);
    expect(citedSegments.map(s => s.text)).toEqual(['[d1.s0.p1]', '[d2.s1.p3]']);
    expect(parsed.segments[0].text).toBe('Code `[d9.s0.p1, d8.s0.p1]` and\n```\n[d7.s0.p1]\n```\nProse ');
  });
});

describe('extractAnchorOrder, buildAnchorNumberMap, and linkifyAnchorMarkers (FILE-21-002 / XC-07-006 / XC-07-007)', () => {
  it('handles grouped citations, code guards, and pre-linkified formats without badge collisions', () => {
    const md = [
      'Code `[d9.s0.p1]` and `[[9](#cite:d8.s0.p1)]` and',
      '~~~',
      '[d7.s0.p1, d6.s0.p1]',
      '[[8](https://example.com/code)]',
      '~~~',
      'Raw group [docB.s0.p1, docC.s0.p1], pre-linked [[1](#cite:docA.s0.p1)], alt [[2]](#cite:docD.s0.p1).',
    ].join('\n');

    const order = extractAnchorOrder(md);
    expect(order).toEqual(['docB.s0.p1', 'docC.s0.p1', 'docA.s0.p1', 'docD.s0.p1']);

    const numbers = buildAnchorNumberMap(md, order);
    expect(numbers.get('docA.s0.p1')).toBe(1);
    expect(numbers.get('docD.s0.p1')).toBe(2);
    expect(numbers.get('docB.s0.p1')).toBe(3);
    expect(numbers.get('docC.s0.p1')).toBe(4);

    const linked = linkifyAnchorMarkers(md, order, numbers);
    expect(linked).toContain('`[d9.s0.p1]`');
    expect(linked).toContain('`[[9](#cite:d8.s0.p1)]`');
    expect(linked).toContain('~~~\n[d7.s0.p1, d6.s0.p1]\n[[8](https://example.com/code)]\n~~~');
    expect(linked).toContain('Raw group [3](#cite:docB.s0.p1)[4](#cite:docC.s0.p1), pre-linked [[1](#cite:docA.s0.p1)], alt [[2]](#cite:docD.s0.p1).');
  });
});

describe('stripCitationsForCopy', () => {
  it('strips both raw anchor markers and pre-linkified #cite markdown links', () => {
    const md = 'Finding one [d1.s0.p1] and finding two [[2]](#cite:d2.s1.p3) [3](#cite:d3.s0.p0).';
    expect(stripCitationsForCopy(md)).toBe('Finding one and finding two.');
  });

  it('strips double-bracket report citations [[n](#cite:...)] without leaving empty []', () => {
    const md = 'Report claim [[1](#cite:d1.s0.p1)] and second claim [[2](#cite:d2.s1.p3)][[3](#cite:d3.s0.p0)].';
    expect(stripCitationsForCopy(md)).toBe('Report claim and second claim.');
  });

  it('strips grouped raw anchor citations such as [d1.s0.p1, d2.s1.p3]', () => {
    const md = 'Grouped finding [d1.s0.p1, d2.s1.p3] and subchunk [d3ab01.s0.p1.0, d9.s2.p4].';
    expect(stripCitationsForCopy(md)).toBe('Grouped finding and subchunk.');
  });

  it('preserves fenced code block indentation and anchor-like literals inside code blocks and inline code', () => {
    const md = [
      'Use `arr[d1.s0.p1]` and `  spaced  ` here [d1.s0.p1, d2.s1.p3]:',
      '```python',
      'def parse():',
      '    anchor = "[d1.s0.p1]"',
      '    link = "[[1](#cite:d1.s0.p1)]"',
      '    return anchor, link',
      '```',
      'Summary [[1](#cite:d1.s0.p1)].',
    ].join('\n');

    expect(stripCitationsForCopy(md)).toBe([
      'Use `arr[d1.s0.p1]` and `  spaced  ` here:',
      '```python',
      'def parse():',
      '    anchor = "[d1.s0.p1]"',
      '    link = "[[1](#cite:d1.s0.p1)]"',
      '    return anchor, link',
      '```',
      'Summary.',
    ].join('\n'));
  });

  it('preserves leading spaces before dotfiles and extensions like .env or .pdf', () => {
    const md = '## .env setup\n\nDrop .pdf or .md files into Vesper [d1.s0.p1].';
    expect(stripCitationsForCopy(md)).toBe('## .env setup\n\nDrop .pdf or .md files into Vesper.');
  });
});
