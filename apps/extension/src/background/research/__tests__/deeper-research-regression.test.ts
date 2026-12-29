import { describe, it, expect, vi, beforeEach } from 'vitest';
import { buildFrontmatter } from '../../../lib/frontmatter';
import { assembleReportBody } from '../sources';
import type { DeepRunState } from '../deeper-stage';
import type { SourceRecord } from '../types';

const getDocument = vi.fn();
const getJob = vi.fn();
const updateJob = vi.fn();
const runStageGather = vi.fn();
const harvestAndFollowStageRefs = vi.fn();
const runStageSynthesisAndReflect = vi.fn();
const reclaimStageMemory = vi.fn();
const evaluateAndRefine = vi.fn();
const saveSynthesisReport = vi.fn();
const synthesizeSectionedPaper = vi.fn();
const synthesizeFinalPaper = vi.fn();
const synthesizeDirectFallback = vi.fn();
const generateResearchSpec = vi.fn();
const generateSearchQueries = vi.fn();
const generateSubQuestions = vi.fn();
const realThrowIfAborted = vi.fn((signal?: AbortSignal) => {
  if (signal?.aborted) throw ((signal as any).reason || new Error('AbortError'));
});

vi.mock('../../../lib/db', () => ({
  getDocument: (...a: unknown[]) => getDocument(...a),
}));
vi.mock('../../../lib/research-store', () => ({
  getJob: (...a: unknown[]) => getJob(...a),
  updateJob: (...a: unknown[]) => updateJob(...a),
}));
vi.mock('../../../lib/crash-log', () => ({
  crumb: vi.fn(),
}));
vi.mock('../deeper-stage', () => ({
  planStageAgents: vi.fn(),
  runStageGather: (...a: unknown[]) => runStageGather(...a),
  harvestAndFollowStageRefs: (...a: unknown[]) => harvestAndFollowStageRefs(...a),
  runStageSynthesisAndReflect: (...a: unknown[]) => runStageSynthesisAndReflect(...a),
  reclaimStageMemory: (...a: unknown[]) => reclaimStageMemory(...a),
}));
vi.mock('../evaluation', () => ({
  evaluateAndRefine: (...a: unknown[]) => evaluateAndRefine(...a),
}));
vi.mock('../indexing', () => ({
  saveSynthesisReport: (...a: unknown[]) => saveSynthesisReport(...a),
}));
vi.mock('../refine-queries', () => ({
  applySpecPriorityOrder: (qs: string[]) => qs,
  formatSpecPreamble: () => '',
  generateResearchSpec: (...a: unknown[]) => generateResearchSpec(...a),
  generateSearchQueries: (...a: unknown[]) => generateSearchQueries(...a),
  generateSubQuestions: (...a: unknown[]) => generateSubQuestions(...a),
}));
vi.mock('../runtime-state', () => ({
  getActiveLimits: () => ({ rounds: 3, webQueries: 2 }),
  getActiveSourceMode: () => 'auto',
  guardHeapOrReload: vi.fn().mockResolvedValue(false),
  throwIfAborted: (...a: unknown[]) => realThrowIfAborted(...(a as [AbortSignal | undefined])),
}));
vi.mock('../section-synthesis', () => ({
  synthesizeDirectFallback: (...a: unknown[]) => synthesizeDirectFallback(...a),
  synthesizeFinalPaper: (...a: unknown[]) => synthesizeFinalPaper(...a),
  synthesizeSectionedPaper: (...a: unknown[]) => synthesizeSectionedPaper(...a),
}));

const { runDeeperResearch } = await import('../deeper-research');

describe('deeper-research.ts resume checkpoint regressions', () => {
  const storedDocs = new Map<string, Record<string, unknown>>();

  beforeEach(() => {
    vi.clearAllMocks();
    storedDocs.clear();
    updateJob.mockResolvedValue(undefined);
    generateResearchSpec.mockResolvedValue('spec');
    generateSearchQueries.mockResolvedValue(['q1']);
    generateSubQuestions.mockResolvedValue(['sq1']);
    harvestAndFollowStageRefs.mockResolvedValue(undefined);
    reclaimStageMemory.mockResolvedValue(undefined);
    saveSynthesisReport.mockResolvedValue(undefined);
    evaluateAndRefine.mockImplementation(async ({ synthesis }: { synthesis: string }) => synthesis);
    getDocument.mockImplementation(async (id: string) => storedDocs.get(id));

    storedDocs.set('prev01-id', {
      id: 'prev01-id',
      title: 'Prior Academic Paper',
      url: 'https://arxiv.org/abs/2401.11111',
      content: buildFrontmatter({
        title: 'Prior Academic Paper',
        type: 'academic',
        source: 'https://arxiv.org/abs/2401.11111',
        tags: ['research-source', 'academic'],
      }) + '# Prior Academic Paper\n\n**Authors:** Jane Doe (2024)\n**Citations:** 25\n\n## Abstract\nEvidence.',
      capturedAt: '2026-01-01T00:00:00Z',
      wordCount: 50,
      syncedToDrive: false,
      enabled: true,
    });
    storedDocs.set('prev02-id', {
      id: 'prev02-id',
      title: 'Prior Web Article',
      url: 'https://blog.example.com/prior',
      content: buildFrontmatter({
        title: 'Prior Web Article',
        type: 'web-capture',
        source: 'https://blog.example.com/prior',
        tags: ['research-source', 'web'],
      }) + 'Web findings.',
      capturedAt: '2026-01-01T00:01:00Z',
      wordCount: 30,
      syncedToDrive: false,
      enabled: true,
    });
  });

  it('unions pre-resume gatheredDocIds with post-resume docIds and reconstructs prior SourceRecords', async () => {
    getJob.mockResolvedValue({
      subQuestions: ['Q1', 'Q2'],
      webQueries: ['query-stage-2'],
      researchSpec: 'spec',
      currentStage: 1,
      stageBriefs: ['Stage 1 brief [dprev01.s1.p1]'],
      gatheredDocIds: ['prev01-id', 'prev02-id'],
      outline: {
        version: 1,
        sections: [{ id: 's1', heading: 'Findings', goal: 'g', keyTerms: [], evidenceNotes: [], status: 'adequate' }],
      },
      handoffContext: 'stage 1 handoff',
    });

    runStageGather.mockImplementation(async (_stage: number, state: DeepRunState) => {
      state.agents.push({
        label: 'WEB',
        docIds: ['new03-id'],
        sources: [{
          docId: 'new03-id',
          url: 'https://new.example.com/post-resume',
          title: 'Post-Resume Article',
          label: 'WEB',
          tier: 'standard',
        }],
      });
      return ['new03-id'];
    });
    runStageSynthesisAndReflect.mockImplementation(async (_stage: number, docIds: string[], state: DeepRunState) => {
      state.stageBriefs[1] = 'Stage 2 brief [dnew03-.s1.p1]';
      docIds.forEach(d => state.gatheredDocIds.add(d));
      return false;
    });

    synthesizeSectionedPaper.mockResolvedValue(
      '## Findings\n\nPre-restart evidence [dprev01.s1.p1] and post-restart evidence [dnew03-.s1.p1].'
    );

    const result = await runDeeperResearch({
      projectId: 'proj-1',
      topic: 'resumed topic',
      llmChatFn: vi.fn().mockResolvedValue('ok'),
      onProgress: vi.fn(),
    });

    // FILE-53-FILE-53-03 & XC-05-XC-05-03: final synthesis receives union of prior + new docIds
    expect(synthesizeSectionedPaper).toHaveBeenCalledTimes(1);
    const synthArgs = synthesizeSectionedPaper.mock.calls[0][0] as { allDocIds: string[] };
    expect(new Set(synthArgs.allDocIds)).toEqual(new Set(['prev01-id', 'prev02-id', 'new03-id']));

    // FILE-53-FILE-53-02: saveSynthesisReport receives reconstructed prior sources + live sources
    expect(saveSynthesisReport).toHaveBeenCalledTimes(1);
    const savedSources = saveSynthesisReport.mock.calls[0][3] as SourceRecord[];
    expect(savedSources.map(s => s.docId)).toEqual(['prev01-id', 'prev02-id', 'new03-id']);
    const restoredAcademic = savedSources.find(s => s.docId === 'prev01-id')!;
    expect(restoredAcademic.label).toBe('ACADEMIC');
    expect(restoredAcademic.tier).toBe('high');
    expect(restoredAcademic.citations).toBe(25);

    // Citations from pre-restart sources resolve cleanly instead of being stripped
    const assembled = assembleReportBody(result.synthesis, 'resumed topic', savedSources);
    expect(assembled.body).toContain('[[1](#cite:dprev01.s1.p1)]');
    expect(assembled.body).toContain('[Prior Academic Paper](https://arxiv.org/abs/2401.11111)');
    expect(result.sources).toHaveLength(3);
  });

  it('reconstructs all SourceRecords when resuming after every gather stage already completed', async () => {
    getJob.mockResolvedValue({
      subQuestions: ['Q1'],
      webQueries: ['q1'],
      researchSpec: 'spec',
      currentStage: 3, // equals rounds=3 -> all gather stages skipped, state.agents === []
      stageBriefs: ['Brief 1', 'Brief 2'],
      gatheredDocIds: ['prev01-id'],
      outline: null,
      handoffContext: 'handoff',
    });

    synthesizeFinalPaper.mockResolvedValue('Summary citing [dprev01.s1.p1].');

    const result = await runDeeperResearch({
      projectId: 'proj-1',
      topic: 'post-gather resume',
      llmChatFn: vi.fn().mockResolvedValue('ok'),
      onProgress: vi.fn(),
    });

    expect(runStageGather).not.toHaveBeenCalled();
    expect(saveSynthesisReport).toHaveBeenCalledTimes(1);
    const savedSources = saveSynthesisReport.mock.calls[0][3] as SourceRecord[];
    expect(savedSources).toHaveLength(1);
    expect(savedSources[0].docId).toBe('prev01-id');
    expect(savedSources[0].url).toBe('https://arxiv.org/abs/2401.11111');
    expect(result.sources).toEqual(['[Prior Academic Paper](https://arxiv.org/abs/2401.11111)']);
  });

  it('restores checkpointed subQuestions and skips gather loop when resuming after early dynamic stop (FILE-53-FILE-53-04)', async () => {
    getJob.mockResolvedValue({
      phase: 'gathering',
      subQuestions: ['Checkpointed Q1', 'Checkpointed Q2'],
      webQueries: [], // dynamic stop persisted empty webQueries at stage 1 of 3
      researchSpec: 'spec',
      currentStage: 1,
      stageBriefs: ['Stage 1 brief [dprev01.s1.p1]'],
      gatheredDocIds: ['prev01-id'],
      outline: null,
      handoffContext: 'stage 1 handoff',
    });

    synthesizeFinalPaper.mockResolvedValue('Final synthesis from stage 1 [dprev01.s1.p1].');

    const result = await runDeeperResearch({
      projectId: 'proj-1',
      topic: 'dynamic stop resume',
      llmChatFn: vi.fn().mockResolvedValue('ok'),
      onProgress: vi.fn(),
    });

    expect(generateSubQuestions).not.toHaveBeenCalled();
    expect(generateSearchQueries).not.toHaveBeenCalled();
    expect(runStageGather).not.toHaveBeenCalled();
    expect(updateJob).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'synthesizing',
      subQuestions: ['Checkpointed Q1', 'Checkpointed Q2'],
      webQueries: [],
    }));
    expect(synthesizeFinalPaper).toHaveBeenCalledWith(expect.objectContaining({
      subQuestions: ['Checkpointed Q1', 'Checkpointed Q2'],
    }));
    expect(result.synthesis).toContain('Final synthesis from stage 1');
  });

  it('skips gather stages when resuming a job already in phase=synthesizing with checkpointed briefs (FILE-53-FILE-53-04)', async () => {
    getJob.mockResolvedValue({
      phase: 'synthesizing',
      subQuestions: ['Q1'],
      webQueries: ['stale-query'],
      researchSpec: 'spec',
      currentStage: 1,
      stageBriefs: ['Stage 1 brief [dprev01.s1.p1]'],
      gatheredDocIds: ['prev01-id'],
      outline: null,
      handoffContext: 'handoff',
    });

    synthesizeFinalPaper.mockResolvedValue('Synthesized report.');

    await runDeeperResearch({
      projectId: 'proj-1',
      topic: 'synthesizing resume',
      llmChatFn: vi.fn().mockResolvedValue('ok'),
      onProgress: vi.fn(),
    });

    expect(generateSubQuestions).not.toHaveBeenCalled();
    expect(generateSearchQueries).not.toHaveBeenCalled();
    expect(runStageGather).not.toHaveBeenCalled();
  });

  it('passes signal to evaluateAndRefine and skips saveSynthesisReport when aborted during evaluation (XC-05-XC-05-10)', async () => {
    const ac = new AbortController();
    const abortErr = Object.assign(new Error('Cancelled during eval'), { name: 'AbortError' });

    getJob.mockResolvedValue({
      phase: 'synthesizing',
      subQuestions: ['Q1'],
      webQueries: [],
      researchSpec: 'spec',
      currentStage: 1,
      stageBriefs: ['Stage 1 brief'],
      gatheredDocIds: ['prev01-id'],
      outline: null,
      handoffContext: '',
    });

    synthesizeFinalPaper.mockResolvedValue('Draft report.');
    evaluateAndRefine.mockImplementation(async ({ signal }: { signal?: AbortSignal }) => {
      expect(signal).toBe(ac.signal);
      ac.abort(abortErr);
      throw abortErr;
    });

    await expect(runDeeperResearch({
      projectId: 'proj-1',
      topic: 'cancel during eval',
      llmChatFn: vi.fn().mockResolvedValue('ok'),
      onProgress: vi.fn(),
      signal: ac.signal,
    })).rejects.toThrow('Cancelled during eval');

    expect(saveSynthesisReport).not.toHaveBeenCalled();
  });
});
