import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  synthesizeStageBrief: vi.fn(),
  reflectOnStage: vi.fn(),
  indexResearchDoc: vi.fn(async () => 'brief-doc'),
  updateJob: vi.fn(async () => {}),
  resetSessionIndex: vi.fn(),
  recreateOffscreenSafe: vi.fn(async () => {}),
}));

vi.mock('../../../lib/vector-store', () => ({
  searchSessionChunks: vi.fn(async () => []),
  resetSessionIndex: mocks.resetSessionIndex,
}));
vi.mock('../../../lib/research-store', () => ({
  updateJob: mocks.updateJob,
  listPages: vi.fn(async () => []),
}));
vi.mock('../../../lib/offscreen-client', () => ({
  recreateOffscreenSafe: mocks.recreateOffscreenSafe,
}));
vi.mock('../section-synthesis', () => ({
  synthesizeStageBrief: mocks.synthesizeStageBrief,
}));
vi.mock('../refine-queries', () => ({
  reflectOnStage: mocks.reflectOnStage,
}));
vi.mock('../indexing', () => ({
  indexResearchDoc: mocks.indexResearchDoc,
}));
vi.mock('../academic-agent', () => ({
  runAcademicAgent: vi.fn(),
}));
vi.mock('../mcp-and-refs', () => ({
  followReferences: vi.fn(),
  runMcpAgent: vi.fn(),
}));
vi.mock('../web-gathering', () => ({
  runNewsAgent: vi.fn(),
  runWebAgent: vi.fn(),
}));

import { reclaimStageMemory, runStageSynthesisAndReflect, type DeepRunState } from '../deeper-stage';

function makeState(signal?: AbortSignal): { state: DeepRunState; progress: string[] } {
  const progress: string[] = [];
  const state: DeepRunState = {
    opts: {
      projectId: 'proj-1',
      topic: 'Abort propagation test topic',
      llmChatFn: vi.fn(async () => 'ok'),
      onProgress: (s: string) => { progress.push(s); },
      signal,
    },
    priorJob: null,
    rounds: 2,
    resumeFromStage: 1,
    subQuestions: ['Q1', 'Q2'],
    specPreamble: '',
    stageBriefs: [],
    stageQueries: ['q1'],
    handoffContext: '',
    outline: null,
    gatheredDocIds: new Set<string>(),
    agents: [],
    labelByDoc: new Map(),
    qualityByDoc: new Map(),
    gatherStartedAt: Date.now(),
  };
  return { state, progress };
}

describe('deeper-stage runStageSynthesisAndReflect abort propagation (FILE-22-FILE-22-1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rethrows AbortError when synthesizeStageBrief rejects because signal aborted', async () => {
    const controller = new AbortController();
    const abortErr = Object.assign(new Error('Aborted'), { name: 'AbortError' });
    mocks.synthesizeStageBrief.mockImplementation(async () => {
      controller.abort(abortErr);
      throw abortErr;
    });

    const { state, progress } = makeState(controller.signal);
    await expect(runStageSynthesisAndReflect(2, ['doc-1'], state)).rejects.toThrow('Aborted');
    expect(progress.some(p => p.includes('Brief synthesis failed'))).toBe(false);
    expect(mocks.reflectOnStage).not.toHaveBeenCalled();
    expect(mocks.indexResearchDoc).not.toHaveBeenCalled();
  });

  it('rethrows non-AbortError rejection when signal is aborted during brief synthesis', async () => {
    const controller = new AbortController();
    const cancelReason = new Error('User cancelled research');
    mocks.synthesizeStageBrief.mockImplementation(async () => {
      controller.abort(cancelReason);
      throw cancelReason;
    });

    const { state } = makeState(controller.signal);
    await expect(runStageSynthesisAndReflect(1, ['doc-1'], state)).rejects.toThrow('User cancelled research');
    expect(mocks.reflectOnStage).not.toHaveBeenCalled();
  });

  it('rethrows when signal aborts during reflectOnStage', async () => {
    const controller = new AbortController();
    const abortErr = Object.assign(new Error('Cancelled in reflect'), { name: 'AbortError' });
    mocks.synthesizeStageBrief.mockResolvedValue('Stage brief content with enough words.');
    mocks.reflectOnStage.mockImplementation(async () => {
      controller.abort(abortErr);
      return null;
    });

    const { state } = makeState(controller.signal);
    await expect(runStageSynthesisAndReflect(1, ['doc-1'], state)).rejects.toThrow('Cancelled in reflect');
    expect(mocks.indexResearchDoc).not.toHaveBeenCalled();
  });

  it('still degrades gracefully to false on non-abort synthesis errors and records gatheredDocIds + resets phase (FILE-22-FILE-22-2)', async () => {
    const controller = new AbortController();
    mocks.synthesizeStageBrief.mockRejectedValue(new Error('HTTP 502 Bad Gateway'));

    const { state, progress } = makeState(controller.signal);
    const stoppedEarly = await runStageSynthesisAndReflect(1, ['doc-1', 'doc-2', 'doc-1'], state);
    expect(stoppedEarly).toBe(false);
    expect(progress.some(p => p.includes('Brief synthesis failed: HTTP 502 Bad Gateway'))).toBe(true);
    expect(progress.some(p => p.includes('No brief generated'))).toBe(true);
    expect(Array.from(state.gatheredDocIds)).toEqual(['doc-1', 'doc-2']);
    expect(mocks.updateJob).toHaveBeenLastCalledWith(expect.objectContaining({
      phase: 'gathering',
      currentStage: 1,
      gatheredDocIds: ['doc-1', 'doc-2'],
    }));
  });

  it('persists gatheredDocIds and restores phase=gathering when brief returns empty string (FILE-22-FILE-22-2)', async () => {
    mocks.synthesizeStageBrief.mockResolvedValue('');

    const { state } = makeState();
    state.gatheredDocIds.add('prior-doc');
    const stoppedEarly = await runStageSynthesisAndReflect(2, ['stage2-doc'], state);

    expect(stoppedEarly).toBe(false);
    expect(Array.from(state.gatheredDocIds)).toEqual(['prior-doc', 'stage2-doc']);
    expect(mocks.updateJob).toHaveBeenLastCalledWith(expect.objectContaining({
      phase: 'gathering',
      currentStage: 2,
      gatheredDocIds: ['prior-doc', 'stage2-doc'],
    }));
  });

  it('C3-V2: reclaimStageMemory resets the session index and delegates to recreateOffscreenSafe', async () => {
    const { state } = makeState();
    await reclaimStageMemory(1, state);
    expect(mocks.resetSessionIndex).toHaveBeenCalledWith('proj-1');
    expect(mocks.recreateOffscreenSafe).toHaveBeenCalledTimes(1);
  });
});
