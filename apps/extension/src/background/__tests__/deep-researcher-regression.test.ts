import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RESEARCH_LIMITS } from '../../lib/research-limits';

const searchSessionChunks = vi.fn();
const getJob = vi.fn();
const updateJob = vi.fn();
const recreateOffscreenSafe = vi.fn();
const getResearchLimits = vi.fn();
const getResearchDepth = vi.fn();
const getSourceQuality = vi.fn();
const getAcademicDepth = vi.fn();
const getReportLengthSpec = vi.fn();
const runWebAgent = vi.fn();
const runAcademicAgent = vi.fn();
const runDeeperResearch = vi.fn();
const evaluateAndRefine = vi.fn();
const docTitleMap = vi.fn();
const saveSynthesisReport = vi.fn();
const generateSearchQueries = vi.fn();

vi.mock('../../lib/vector-store', () => ({
  searchSessionChunks: (...a: unknown[]) => searchSessionChunks(...a),
}));
vi.mock('../../lib/research-store', () => ({
  getJob: (...a: unknown[]) => getJob(...a),
  updateJob: (...a: unknown[]) => updateJob(...a),
}));
vi.mock('../../lib/offscreen-client', () => ({
  recreateOffscreenSafe: (...a: unknown[]) => recreateOffscreenSafe(...a),
}));
vi.mock('../../lib/research-limits', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/research-limits')>();
  return {
    ...actual,
    getResearchLimits: (...a: unknown[]) => getResearchLimits(...a),
    getResearchDepth: (...a: unknown[]) => getResearchDepth(...a),
    getSourceQuality: (...a: unknown[]) => getSourceQuality(...a),
    getAcademicDepth: (...a: unknown[]) => getAcademicDepth(...a),
    getReportLengthSpec: (...a: unknown[]) => getReportLengthSpec(...a),
  };
});
vi.mock('../research/web-gathering', () => ({
  runWebAgent: (...a: unknown[]) => runWebAgent(...a),
  scrapeUrl: vi.fn(),
  gatherWebSnippets: vi.fn(),
}));
vi.mock('../research/academic-agent', () => ({
  runAcademicAgent: (...a: unknown[]) => runAcademicAgent(...a),
}));
vi.mock('../research/deeper-research', () => ({
  runDeeperResearch: (...a: unknown[]) => runDeeperResearch(...a),
  planStageAgents: vi.fn(),
}));
vi.mock('../research/evaluation', () => ({
  evaluateAndRefine: (...a: unknown[]) => evaluateAndRefine(...a),
  weightedEvalScore: vi.fn(),
  formatEvaluationBlock: vi.fn(),
}));
vi.mock('../research/indexing', () => ({
  docTitleMap: (...a: unknown[]) => docTitleMap(...a),
  saveSynthesisReport: (...a: unknown[]) => saveSynthesisReport(...a),
}));
vi.mock('../research/refine-queries', () => ({
  generateSearchQueries: (...a: unknown[]) => generateSearchQueries(...a),
  generateSubQuestions: vi.fn(),
  reflectOnStage: vi.fn(),
}));

const { runDeepResearch } = await import('../deep-researcher');

describe('deep-researcher quick-mode abort & planning regressions', () => {
  const llmChat = vi.fn(async () => 'Draft synthesis with enough detail.');

  beforeEach(() => {
    vi.clearAllMocks();
    getJob.mockResolvedValue(null);
    updateJob.mockResolvedValue(undefined);
    recreateOffscreenSafe.mockResolvedValue(undefined);
    getResearchLimits.mockResolvedValue(RESEARCH_LIMITS.standard);
    getResearchDepth.mockResolvedValue('standard');
    getSourceQuality.mockResolvedValue('all');
    getAcademicDepth.mockResolvedValue('abstract');
    getReportLengthSpec.mockResolvedValue({ quick: '600-900', deep: '1500-2500' });
    generateSearchQueries.mockResolvedValue(['query one']);
    docTitleMap.mockResolvedValue(new Map([['doc-1', 'Source One']]));
    searchSessionChunks.mockResolvedValue([
      {
        docId: 'doc-1',
        anchorId: 'ddoc1.s0.p0',
        heading: 'Findings',
        text: 'Detailed source text exceeding one hundred characters so synthesis can proceed without failing the readable content guard.',
      },
    ]);
    evaluateAndRefine.mockImplementation(async ({ synthesis }: { synthesis: string }) => synthesis);
    saveSynthesisReport.mockResolvedValue(undefined);
    runDeeperResearch.mockResolvedValue({ synthesis: 'deep', sources: [] });
  });

  it('FILE-50-001: aborts immediately after runWebAgent instead of falling back to academic or throwing DuckDuckGo hint', async () => {
    const controller = new AbortController();
    runWebAgent.mockImplementation(async () => {
      controller.abort(new DOMException('Cancelled by user', 'AbortError'));
      return { docIds: [], sources: [] };
    });

    await expect(
      runDeepResearch('proj-1', 'quantum error correction', llmChat, vi.fn(), controller.signal, 'quick')
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(runAcademicAgent).not.toHaveBeenCalled();
    expect(saveSynthesisReport).not.toHaveBeenCalled();
  });

  it('FILE-50-001: rethrows AbortError from academic fallback instead of masking it as DuckDuckGo scraping error', async () => {
    const controller = new AbortController();
    runWebAgent.mockResolvedValue({ docIds: [], sources: [] });
    runAcademicAgent.mockImplementation(async () => {
      const abortErr = new Error('AbortError');
      abortErr.name = 'AbortError';
      controller.abort(abortErr);
      throw abortErr;
    });

    let caught: unknown;
    try {
      await runDeepResearch(
        'proj-1',
        'quantum error correction',
        llmChat,
        vi.fn(),
        controller.signal,
        'quick'
      );
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(Error);
    const err = caught as Error;
    expect(err.message).not.toMatch(/DuckDuckGo/i);
    expect(err.name === 'AbortError' || err.message === 'AbortError').toBe(true);
  });

  it('FILE-50-002: skips synthesis, evaluation, and saving when aborted right after gathering', async () => {
    const controller = new AbortController();
    runWebAgent.mockImplementation(async () => {
      controller.abort(new DOMException('Cancelled', 'AbortError'));
      return {
        docIds: ['doc-1'],
        sources: [{ docId: 'doc-1', url: 'https://example.com', title: 'Source One', label: 'WEB', tier: 'standard' }],
      };
    });

    await expect(
      runDeepResearch('proj-1', 'distributed systems', llmChat, vi.fn(), controller.signal, 'quick')
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(searchSessionChunks).not.toHaveBeenCalled();
    expect(evaluateAndRefine).not.toHaveBeenCalled();
    expect(saveSynthesisReport).not.toHaveBeenCalled();
  });

  it('FILE-50-002: aborts instead of saving when cancelled during quick-mode evaluation', async () => {
    const controller = new AbortController();
    runWebAgent.mockResolvedValue({
      docIds: ['doc-1'],
      sources: [{ docId: 'doc-1', url: 'https://example.com', title: 'Source One', label: 'WEB', tier: 'standard' }],
    });
    // Simulate evaluateReport swallowing AbortError and returning the previous draft
    evaluateAndRefine.mockImplementation(async ({ synthesis }: { synthesis: string }) => {
      controller.abort(new DOMException('Cancelled during audit', 'AbortError'));
      return synthesis;
    });

    await expect(
      runDeepResearch('proj-1', 'distributed systems', llmChat, vi.fn(), controller.signal, 'quick')
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(saveSynthesisReport).not.toHaveBeenCalled();
  });

  it('FILE-50-004: does not log adaptive stages in quick mode when researchDepth is exhaustive', async () => {
    getResearchDepth.mockResolvedValue('exhaustive');
    getResearchLimits.mockResolvedValue(RESEARCH_LIMITS.exhaustive);
    runWebAgent.mockResolvedValue({
      docIds: ['doc-1'],
      sources: [{ docId: 'doc-1', url: 'https://example.com', title: 'Source One', label: 'WEB', tier: 'standard' }],
    });
    const quickLogs: string[] = [];

    await runDeepResearch('proj-1', 'distributed systems', llmChat, (s) => quickLogs.push(s), undefined, 'quick');

    expect(quickLogs.some((l) => /adaptive stages/i.test(l))).toBe(false);
    expect(quickLogs.some((l) => /Quick run/i.test(l))).toBe(true);

    const deepLogs: string[] = [];
    await runDeepResearch('proj-1', 'distributed systems', llmChat, (s) => deepLogs.push(s), undefined, 'deep');
    expect(deepLogs.some((l) => /adaptive stages/i.test(l))).toBe(true);
  });

  it('FILE-50-FILE-50-003 & XC-05-XC-05-10: routes offscreen recreation through recreateOffscreenSafe and passes signal into evaluateAndRefine', async () => {
    const controller = new AbortController();
    runWebAgent.mockResolvedValue({
      docIds: ['doc-1'],
      sources: [{ docId: 'doc-1', url: 'https://example.com', title: 'Source One', label: 'WEB', tier: 'standard' }],
    });

    await runDeepResearch('proj-1', 'distributed systems', llmChat, vi.fn(), controller.signal, 'quick');

    expect(recreateOffscreenSafe).toHaveBeenCalledTimes(1);
    expect(evaluateAndRefine).toHaveBeenCalledWith(expect.objectContaining({
      signal: controller.signal,
    }));
  });
});
