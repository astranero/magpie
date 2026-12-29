import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ResearchOutline } from '../../../lib/outline';

const mocks = vi.hoisted(() => ({
  searchSessionChunks: vi.fn(),
  updateJob: vi.fn(),
  getReportLengthSpec: vi.fn(),
  getSynthesisCharBudget: vi.fn(),
  docTitleMap: vi.fn(),
}));

vi.mock('../../../lib/vector-store', () => ({
  searchSessionChunks: mocks.searchSessionChunks,
}));
vi.mock('../../../lib/research-store', () => ({
  updateJob: mocks.updateJob,
}));
vi.mock('../../../lib/research-limits', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/research-limits')>();
  return {
    ...actual,
    getReportLengthSpec: mocks.getReportLengthSpec,
    getSynthesisCharBudget: mocks.getSynthesisCharBudget,
  };
});
vi.mock('../../../lib/crash-log', () => ({
  crumb: vi.fn(),
}));
vi.mock('../indexing', () => ({
  docTitleMap: mocks.docTitleMap,
}));

import { synthesizeSectionedPaper } from '../section-synthesis';

const LONG_PROSE = 'Detailed analytical evidence grounded in empirical observations across production benchmarks [d111111.s1.p1]. '.repeat(4);

function makeOutline(headings: string[]): ResearchOutline {
  return {
    version: 1,
    sections: headings.map((heading, idx) => ({
      id: `s${idx + 1}`,
      heading,
      goal: `Cover ${heading}`,
      keyTerms: [heading.toLowerCase()],
      evidenceNotes: [`Note for ${heading} [d111111.s1.p1]`],
      status: 'adequate',
    })),
  };
}

describe('section-synthesis regressions (FILE-09-FILE-09-01 & FILE-09-FILE-09-02)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.updateJob.mockResolvedValue(undefined);
    mocks.getReportLengthSpec.mockResolvedValue({ total: '2000-3000', sectionWords: '400-600', quick: '1000' });
    mocks.getSynthesisCharBudget.mockResolvedValue(12000);
    mocks.docTitleMap.mockResolvedValue(new Map([['doc-1', 'Source One']]));
    let chunkSeq = 0;
    mocks.searchSessionChunks.mockImplementation(async () => {
      const n = ++chunkSeq;
      return [
        { id: `c${n}`, docId: 'doc-1', anchorId: `d111111.s1.p${n}`, heading: 'Findings', text: `Empirical evidence ${n}.` },
      ];
    });
  });

  it('does not retry after abort and propagates abort when 0 sections were written (FILE-09-FILE-09-01)', async () => {
    const ac = new AbortController();
    const abortErr = Object.assign(new Error('Aborted on section 1'), { name: 'AbortError' });
    const llmChatFn = vi.fn();
    const synthesisFn = vi.fn(async () => {
      ac.abort(abortErr);
      throw abortErr;
    });

    await expect(synthesizeSectionedPaper({
      projectId: 'p1',
      topic: 'test topic',
      outline: makeOutline(['Alpha', 'Beta', 'Gamma']),
      stageBriefs: ['Brief mentioning alpha beta gamma [d111111.s1.p1]'],
      allDocIds: ['doc-1'],
      handoffContext: '',
      qualityBoost: () => 0,
      priorDrafts: {},
      llmChatFn,
      synthesisFn,
      onProgress: vi.fn(),
      signal: ac.signal,
    })).rejects.toThrow('Aborted on section 1');

    // Retry fallback via llmChatFn must NOT have been called after abort
    expect(synthesisFn).toHaveBeenCalledTimes(1);
    expect(llmChatFn).not.toHaveBeenCalled();
  });

  it('salvages written sections with incomplete banner when aborted during the final section (FILE-09-FILE-09-01)', async () => {
    const ac = new AbortController();
    const abortErr = Object.assign(new Error('Aborted on final section'), { name: 'AbortError' });
    const llmChatFn = vi.fn();
    const synthesisFn = vi.fn()
      .mockResolvedValueOnce(`## Alpha\n\n${LONG_PROSE}`)
      .mockResolvedValueOnce(`## Beta\n\n${LONG_PROSE}`)
      .mockImplementationOnce(async () => {
        ac.abort(abortErr);
        throw abortErr;
      });

    const report = await synthesizeSectionedPaper({
      projectId: 'p1',
      topic: 'test topic',
      outline: makeOutline(['Alpha', 'Beta', 'Gamma']),
      stageBriefs: ['Brief mentioning alpha beta gamma [d111111.s1.p1]'],
      allDocIds: ['doc-1'],
      handoffContext: '',
      qualityBoost: () => 0,
      priorDrafts: {},
      llmChatFn,
      synthesisFn,
      onProgress: vi.fn(),
      signal: ac.signal,
    });

    expect(report).not.toBeNull();
    expect(report!).toContain('> ⚠ **Incomplete report** — the run was stopped after 2 of 3 planned sections');
    expect(report!).toContain('## Alpha');
    expect(report!).toContain('## Beta');
    // Capstone and retry must NOT have been called after final-section abort
    expect(synthesisFn).toHaveBeenCalledTimes(3);
    expect(llmChatFn).not.toHaveBeenCalled();
  });

  it('does not falsely match prefix-similar headings in buildSectionSkeleton (FILE-09-FILE-09-02)', async () => {
    const capturedPrompts: string[] = [];
    const synthesisFn = vi.fn(async (sys: string) => {
      capturedPrompts.push(sys);
      if (sys.includes('Heading: "Pricing"')) {
        // Force section 1 ("Pricing") to fail both primary and retry
        return 'too short';
      }
      if (sys.includes('Heading: "Pricing Models"')) {
        return `## Pricing Models\n\nPricing Models opening paragraph explaining tiered billing. ${LONG_PROSE}`;
      }
      if (sys.includes('Heading: "Deployment"')) {
        return `## Deployment\n\nDeployment findings. ${LONG_PROSE}`;
      }
      return 'Executive overview.\n---CONTRADICTIONS---\nNone.\n---VERDICT---\nShip it.';
    });
    const llmChatFn = vi.fn(async () => 'too short');

    await synthesizeSectionedPaper({
      projectId: 'p1',
      topic: 'SaaS architecture',
      outline: makeOutline(['Pricing', 'Pricing Models', 'Deployment']),
      stageBriefs: ['Brief about pricing, pricing models, and deployment [d111111.s1.p1]'],
      allDocIds: ['doc-1'],
      handoffContext: '',
      qualityBoost: () => 0,
      priorDrafts: {},
      llmChatFn,
      synthesisFn,
      onProgress: vi.fn(),
    });

    const deploymentPrompt = capturedPrompts.find(p => p.includes('Heading: "Deployment"'));
    expect(deploymentPrompt).toBeDefined();
    // "1. Pricing" failed and must NOT be marked ✓ with "Pricing Models" opening!
    expect(deploymentPrompt!).toContain('1. Pricing\n');
    expect(deploymentPrompt!).not.toMatch(/1\. Pricing ✓/);
    expect(deploymentPrompt!).toContain('2. Pricing Models ✓ — opened: "Pricing Models opening paragraph');
  });
});
