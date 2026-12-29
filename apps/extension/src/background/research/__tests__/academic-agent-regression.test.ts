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
vi.mock('../runtime-state', () => ({
  getActiveAcademicDepth: () => 'full',
  getActiveLimits: () => ({ s2Limit: 10, hfLimit: 10, totalSourcesCap: 20, crossrefRows: 0 }),
  getActiveQuality: () => 'standard',
  throwIfAborted: vi.fn(),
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
    listDocuments.mockResolvedValue([]);
    findExistingDocumentByUrl.mockResolvedValue(undefined);
    listPages.mockResolvedValue([]);
    savePage.mockResolvedValue(undefined);
    searchCrossRef.mockResolvedValue([]);
    searchHuggingFacePapers.mockResolvedValue([]);
    searchOpenAlex.mockResolvedValue([]);
    searchPubMed.mockResolvedValue([]);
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
});
