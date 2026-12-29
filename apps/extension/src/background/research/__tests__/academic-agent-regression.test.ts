import { describe, it, expect, vi, beforeEach } from 'vitest';
import { buildCleanedPdfDoc } from '../pdf-quality';

const listDocuments = vi.fn();
const findExistingDocumentByUrl = vi.fn();
const linkDocumentToProject = vi.fn();
const listPages = vi.fn();
const savePage = vi.fn();
const pdfUrlToBody = vi.fn();
const indexResearchDoc = vi.fn();

const fetchArxivFullText = vi.fn();
const resolveOpenAccessPdfUrl = vi.fn();
const searchCrossRef = vi.fn();
const searchHuggingFacePapers = vi.fn();
const searchOpenAlex = vi.fn();
const searchPubMed = vi.fn();
const searchSemanticScholar = vi.fn();

vi.mock('../../../lib/db', () => ({
  listDocuments: (...a: unknown[]) => listDocuments(...a),
  findExistingDocumentByUrl: (...a: unknown[]) => findExistingDocumentByUrl(...a),
  linkDocumentToProject: (...a: unknown[]) => linkDocumentToProject(...a),
}));
vi.mock('../../../lib/research-store', () => ({
  listPages: (...a: unknown[]) => listPages(...a),
  savePage: (...a: unknown[]) => savePage(...a),
}));
vi.mock('../../../lib/pdf-parser', () => ({
  pdfUrlToBody: (...a: unknown[]) => pdfUrlToBody(...a),
}));
vi.mock('../academic-api', () => ({
  fetchArxivFullText: (...a: unknown[]) => fetchArxivFullText(...a),
  resolveOpenAccessPdfUrl: (...a: unknown[]) => resolveOpenAccessPdfUrl(...a),
  searchCrossRef: (...a: unknown[]) => searchCrossRef(...a),
  searchHuggingFacePapers: (...a: unknown[]) => searchHuggingFacePapers(...a),
  searchOpenAlex: (...a: unknown[]) => searchOpenAlex(...a),
  searchPubMed: (...a: unknown[]) => searchPubMed(...a),
  searchSemanticScholar: (...a: unknown[]) => searchSemanticScholar(...a),
}));
vi.mock('../indexing', () => ({
  indexResearchDoc: (...a: unknown[]) => indexResearchDoc(...a),
}));
const getActiveAcademicDepthMock = vi.fn((): 'abstract' | 'full' => 'full');
const getActiveLimitsMock = vi.fn(() => ({ s2Limit: 10, hfLimit: 10, totalSourcesCap: 20, crossrefRows: 0 }));

vi.mock('../runtime-state', () => ({
  getActiveAcademicDepth: () => getActiveAcademicDepthMock(),
  getActiveLimits: () => getActiveLimitsMock(),
  getActiveQuality: () => 'standard',
  throwIfAborted: (signal?: AbortSignal) => {
    if (signal?.aborted) throw ((signal as any).reason || new Error('AbortError'));
  },
  yieldToEventLoop: vi.fn().mockResolvedValue(undefined),
}));

const { runAcademicAgent } = await import('../academic-agent');

function makeLongGarbledPdf(tailSentinel: string): string {
  // Trigger >= 2 garbled signals: letter-spaced words (>=3) + repeated running headers (>=4)
  const garbledPrefix = [
    'T A B L E   O N E   R E S U L T S',
    'F I G U R E   T W O   M O D E L',
    'S E C T I O N   T H R E E   D A T A',
    'Journal of Running Header Example 2026',
    'Journal of Running Header Example 2026',
    'Journal of Running Header Example 2026',
    'Journal of Running Header Example 2026',
  ].join('\n');
  const filler = 'Experimental measurements and ablation discussion across benchmarks. '.repeat(260);
  return `${garbledPrefix}\n\n${filler}\n\n${tailSentinel}`;
}

describe('academic-agent.ts open-access PDF cleaning regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getActiveAcademicDepthMock.mockReturnValue('full');
    getActiveLimitsMock.mockReturnValue({ s2Limit: 10, hfLimit: 10, totalSourcesCap: 20, crossrefRows: 0 });
    listDocuments.mockResolvedValue([]);
    findExistingDocumentByUrl.mockResolvedValue(undefined);
    linkDocumentToProject.mockResolvedValue(undefined);
    listPages.mockResolvedValue([]);
    savePage.mockResolvedValue(undefined);
    searchCrossRef.mockResolvedValue([]);
    searchHuggingFacePapers.mockResolvedValue([]);
    searchOpenAlex.mockResolvedValue([]);
    searchPubMed.mockResolvedValue([]);
    searchSemanticScholar.mockResolvedValue([]);
    fetchArxivFullText.mockResolvedValue(null);
    resolveOpenAccessPdfUrl.mockResolvedValue(null);
    indexResearchDoc.mockResolvedValue('indexed-doc-1');
  });

  it('preserves full raw text past 14,000 chars via buildCleanedPdfDoc for garbled open-access PDFs', async () => {
    const tailSentinel = 'TAIL_CONTENT_PAST_14000_CHARS_MUST_SURVIVE';
    const rawPdf = makeLongGarbledPdf(tailSentinel);
    expect(rawPdf.length).toBeGreaterThan(15_000);

    searchSemanticScholar.mockResolvedValue([{
      title: 'Open Access Study',
      abstract: 'An abstract of the open access study.',
      year: '2026',
      authors: 'Alice Researcher',
      url: 'https://doi.org/10.1000/test.2026.01',
      doi: '10.1000/test.2026.01',
      citations: 15,
    }]);
    resolveOpenAccessPdfUrl.mockResolvedValue({ pdfUrl: 'https://oa.example.org/paper.pdf' });
    pdfUrlToBody.mockResolvedValue(rawPdf);

    const cleanedExcerpt = 'Cleaned readable markdown summary of the opening 14k characters. '.repeat(6);
    const llmChatFn = vi.fn().mockResolvedValue(cleanedExcerpt);
    const progress: string[] = [];

    await runAcademicAgent({
      projectId: 'proj-1',
      topic: 'open access study',
      onProgress: (s) => progress.push(s),
      llmChatFn,
      restoreCache: false,
    });

    expect(llmChatFn).toHaveBeenCalled();
    expect(indexResearchDoc).toHaveBeenCalledTimes(1);
    const indexedMarkdown = indexResearchDoc.mock.calls[0][3] as string;
    expect(indexedMarkdown).toContain(cleanedExcerpt.trim());
    expect(indexedMarkdown).toContain('## Raw PDF extraction (reference only — not indexed)');
    expect(indexedMarkdown).toContain(tailSentinel);
    expect(progress.some(line => line.includes('(cleaned)'))).toBe(true);
  });

  it('reports "(cleaned)" for arXiv papers using the markdown Raw PDF extraction marker instead of <details>', async () => {
    searchSemanticScholar.mockResolvedValue([{
      title: 'ArXiv Paper',
      abstract: 'Abstract text.',
      year: '2026',
      authors: 'Bob Author',
      url: 'https://arxiv.org/abs/2601.12345',
      citations: 20,
    }]);
    fetchArxivFullText.mockResolvedValue(buildCleanedPdfDoc('Cleaned arXiv text.', 'Raw arXiv extraction text.'));

    const progress: string[] = [];
    await runAcademicAgent({
      projectId: 'proj-1',
      topic: 'arxiv study',
      onProgress: (s) => progress.push(s),
      llmChatFn: vi.fn(),
      restoreCache: false,
    });

    expect(progress.some(line => line.includes('Full text captured (cleaned)'))).toBe(true);
  });

  it('FILE-27-2: propagates AbortSignal cancellation during restoreAcademicCache without querying providers', async () => {
    const ac = new AbortController();
    const err = Object.assign(new Error('Run cancelled'), { name: 'AbortError' });
    listPages.mockResolvedValue([
      { url: 'https://arxiv.org/abs/2601.00001', title: 'Cached 1', markdown: '# Cached 1', label: 'ACADEMIC' },
      { url: 'https://arxiv.org/abs/2601.00002', title: 'Cached 2', markdown: '# Cached 2', label: 'ACADEMIC' },
    ]);
    indexResearchDoc.mockImplementationOnce(async () => {
      ac.abort(err);
      return 'doc-c1';
    });

    await expect(
      runAcademicAgent({
        projectId: 'proj-1',
        topic: 'abort test',
        onProgress: vi.fn(),
        signal: ac.signal,
        queries: ['q1', 'q2', 'q3'],
      })
    ).rejects.toThrow('Run cancelled');

    expect(searchSemanticScholar).not.toHaveBeenCalled();
  });

  it('FILE-27-3: enforces maxSources across cache restore + API queries and skips API when budget is met', async () => {
    getActiveLimitsMock.mockReturnValue({ s2Limit: 20, hfLimit: 15, totalSourcesCap: 40, crossrefRows: 0 });
    listPages.mockResolvedValue(
      Array.from({ length: 12 }, (_, i) => ({
        url: `https://arxiv.org/abs/2601.000${String(i).padStart(2, '0')}`,
        title: `Cached Paper ${i}`,
        markdown: `# Cached Paper ${i}`,
        label: 'ACADEMIC',
      }))
    );
    let seq = 0;
    indexResearchDoc.mockImplementation(async () => `cached-doc-${++seq}`);

    const outcome = await runAcademicAgent({
      projectId: 'proj-1',
      topic: 'budget cap test',
      onProgress: vi.fn(),
      maxSources: 5,
    });

    expect(outcome.docIds).toHaveLength(5);
    expect(searchSemanticScholar).not.toHaveBeenCalled();

    // When cache has 3 items and maxSources is 5, at most 2 new papers are indexed.
    vi.clearAllMocks();
    getActiveLimitsMock.mockReturnValue({ s2Limit: 20, hfLimit: 15, totalSourcesCap: 40, crossrefRows: 0 });
    listDocuments.mockResolvedValue([]);
    listPages.mockResolvedValue(
      Array.from({ length: 3 }, (_, i) => ({
        url: `https://arxiv.org/abs/2602.0000${i}`,
        title: `Partial Cache ${i}`,
        markdown: `# Partial Cache ${i}`,
        label: 'ACADEMIC',
      }))
    );
    searchSemanticScholar.mockResolvedValue(
      Array.from({ length: 8 }, (_, i) => ({
        title: `Fresh Paper ${i}`,
        abstract: 'Abstract.',
        year: '2026',
        authors: 'Author',
        url: `https://arxiv.org/abs/2603.0000${i}`,
        citations: 10 + i,
      }))
    );
    searchHuggingFacePapers.mockResolvedValue([]);
    searchOpenAlex.mockResolvedValue([]);
    searchPubMed.mockResolvedValue([]);
    searchCrossRef.mockResolvedValue([]);
    fetchArxivFullText.mockResolvedValue(null);
    indexResearchDoc.mockImplementation(async () => `doc-${++seq}`);

    const partial = await runAcademicAgent({
      projectId: 'proj-1',
      topic: 'partial cache cap',
      onProgress: vi.fn(),
      maxSources: 5,
    });
    expect(partial.docIds).toHaveLength(5);
  });

  it('FILE-27-4: avoids pushing duplicate docIds and SourceRecords when distinct titles resolve to the same paper', async () => {
    searchSemanticScholar.mockResolvedValue([
      {
        title: 'Attention Is All You Need',
        abstract: 'A1',
        year: '2017',
        authors: 'Vaswani',
        url: 'https://arxiv.org/abs/1706.03762',
        citations: 100,
      },
      {
        title: 'Attention Is All You Need: A Subtitle Variant',
        abstract: 'A2',
        year: '2017',
        authors: 'Vaswani',
        url: 'https://arxiv.org/pdf/1706.03762',
        citations: 95,
      },
    ]);
    findExistingDocumentByUrl.mockResolvedValue({
      id: 'existing-attn-doc',
      title: 'Attention Is All You Need',
      content: '## Abstract\n\nA1\n\n## Full Paper\n\nFull text',
    });

    const outcome = await runAcademicAgent({
      projectId: 'proj-1',
      topic: 'transformers',
      onProgress: vi.fn(),
      restoreCache: false,
    });

    expect(outcome.docIds).toEqual(['existing-attn-doc']);
    expect(outcome.sources).toHaveLength(1);

    // Also cover the ingestSinglePaper guard when two distinct URLs resolve to the same existingDoc.id
    vi.clearAllMocks();
    getActiveAcademicDepthMock.mockReturnValue('full');
    getActiveLimitsMock.mockReturnValue({ s2Limit: 10, hfLimit: 10, totalSourcesCap: 20, crossrefRows: 0 });
    listDocuments.mockResolvedValue([]);
    listPages.mockResolvedValue([]);
    linkDocumentToProject.mockResolvedValue(undefined);
    searchHuggingFacePapers.mockResolvedValue([]);
    searchOpenAlex.mockResolvedValue([]);
    searchPubMed.mockResolvedValue([]);
    searchCrossRef.mockResolvedValue([]);
    searchSemanticScholar.mockResolvedValue([
      { title: 'Mirror Copy A', abstract: 'A', year: '2025', authors: 'X', url: 'https://mirror-a.example.org/p1', citations: 20 },
      { title: 'Mirror Copy B', abstract: 'B', year: '2025', authors: 'X', url: 'https://mirror-b.example.org/p1', citations: 18 },
    ]);
    findExistingDocumentByUrl.mockResolvedValue({
      id: 'shared-doc-id',
      title: 'Canonical Paper',
      content: '## Abstract\n\nA\n\n## Full Paper\n\nBody',
    });

    const mirrorOutcome = await runAcademicAgent({
      projectId: 'proj-1',
      topic: 'mirror dedup',
      onProgress: vi.fn(),
      restoreCache: false,
    });
    expect(mirrorOutcome.docIds).toEqual(['shared-doc-id']);
    expect(mirrorOutcome.sources).toHaveLength(1);
  });

  it('FILE-27-5: reports actual full-text capture count instead of counting arXiv URLs', async () => {
    getActiveAcademicDepthMock.mockReturnValue('abstract');
    searchSemanticScholar.mockResolvedValue([
      {
        title: 'ArXiv Abstract Only 1',
        abstract: 'A1',
        year: '2026',
        authors: 'A',
        url: 'https://arxiv.org/abs/2604.00001',
        citations: 10,
      },
      {
        title: 'ArXiv Abstract Only 2',
        abstract: 'A2',
        year: '2026',
        authors: 'B',
        url: 'https://arxiv.org/abs/2604.00002',
        citations: 12,
      },
    ]);
    let seq = 0;
    indexResearchDoc.mockImplementation(async () => `abs-doc-${++seq}`);

    const abstractProgress: string[] = [];
    await runAcademicAgent({
      projectId: 'proj-1',
      topic: 'abstract mode test',
      onProgress: (s) => abstractProgress.push(s),
      restoreCache: false,
    });

    expect(abstractProgress).toContain('[ACADEMIC] Indexed 2 paper(s) (0 with full text)');

    // Full mode: arXiv full-text fails (0), non-arXiv OA PDF succeeds (1) -> reports 1 with full text.
    getActiveAcademicDepthMock.mockReturnValue('full');
    searchSemanticScholar.mockResolvedValue([
      {
        title: 'ArXiv Failed PDF',
        abstract: 'A1',
        year: '2026',
        authors: 'A',
        url: 'https://arxiv.org/abs/2604.00003',
        citations: 10,
      },
      {
        title: 'Non-ArXiv OA Paper',
        abstract: 'A2',
        year: '2026',
        authors: 'B',
        url: 'https://doi.org/10.1000/oa.2026.99',
        doi: '10.1000/oa.2026.99',
        citations: 15,
      },
    ]);
    fetchArxivFullText.mockResolvedValueOnce(null);
    resolveOpenAccessPdfUrl.mockResolvedValueOnce({ pdfUrl: 'https://oa.example.org/full.pdf' });
    pdfUrlToBody.mockResolvedValueOnce('Full paper body text. '.repeat(25));

    const mixedProgress: string[] = [];
    await runAcademicAgent({
      projectId: 'proj-1',
      topic: 'mixed full text test',
      onProgress: (s) => mixedProgress.push(s),
      restoreCache: false,
    });

    expect(mixedProgress).toContain('[ACADEMIC] Indexed 2 paper(s) (1 with full text)');
  });

  it('C3-V2: rethrows AbortError from tryOpenAccessPdfBody and aborts after resolvePaperFullText without indexing abstract', async () => {
    // Case 1: resolveOpenAccessPdfUrl throws AbortError -> must propagate, not fall back to abstract
    const ac1 = new AbortController();
    const abortErr1 = Object.assign(new Error('OA aborted'), { name: 'AbortError' });
    searchSemanticScholar.mockResolvedValue([{
      title: 'Aborted OA Paper',
      abstract: 'Abstract should not be indexed on abort.',
      year: '2026',
      authors: 'Author',
      url: 'https://doi.org/10.1000/abort.oa.1',
      doi: '10.1000/abort.oa.1',
      citations: 10,
    }]);
    resolveOpenAccessPdfUrl.mockImplementationOnce(async () => {
      ac1.abort(abortErr1);
      throw abortErr1;
    });

    await expect(
      runAcademicAgent({
        projectId: 'proj-1',
        topic: 'abort oa',
        onProgress: vi.fn(),
        signal: ac1.signal,
        restoreCache: false,
      })
    ).rejects.toThrow('OA aborted');
    expect(indexResearchDoc).not.toHaveBeenCalled();

    // Case 2: signal aborts while fetchArxivFullText returns null -> ingestSinglePaper aborts before indexing
    vi.clearAllMocks();
    getActiveAcademicDepthMock.mockReturnValue('full');
    getActiveLimitsMock.mockReturnValue({ s2Limit: 10, hfLimit: 10, totalSourcesCap: 20, crossrefRows: 0 });
    listDocuments.mockResolvedValue([]);
    findExistingDocumentByUrl.mockResolvedValue(undefined);
    listPages.mockResolvedValue([]);
    searchHuggingFacePapers.mockResolvedValue([]);
    searchOpenAlex.mockResolvedValue([]);
    searchPubMed.mockResolvedValue([]);
    searchCrossRef.mockResolvedValue([]);

    const ac2 = new AbortController();
    const abortErr2 = Object.assign(new Error('Cancelled during fulltext'), { name: 'AbortError' });
    searchSemanticScholar.mockResolvedValue([{
      title: 'Aborted ArXiv Paper',
      abstract: 'Abstract.',
      year: '2026',
      authors: 'Author',
      url: 'https://arxiv.org/abs/2604.99999',
      citations: 10,
    }]);
    fetchArxivFullText.mockImplementationOnce(async () => {
      ac2.abort(abortErr2);
      return null;
    });

    await expect(
      runAcademicAgent({
        projectId: 'proj-1',
        topic: 'abort post-fulltext',
        onProgress: vi.fn(),
        signal: ac2.signal,
        restoreCache: false,
      })
    ).rejects.toThrow('Cancelled during fulltext');
    expect(indexResearchDoc).not.toHaveBeenCalled();
  });
});
