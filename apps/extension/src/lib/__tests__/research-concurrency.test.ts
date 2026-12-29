// ─────────────────────────────────────────────
// Concurrency regression guard: research runs serialize via research-runner.ts
// ─────────────────────────────────────────────
// The research JOB checkpoint is a singleton — two runs at once would stomp each
// other's resume state (and double the peak memory of the shared offscreen
// process). research-runner.ts guarantees serialization with a persisted FIFO
// (research-queue) drained behind `researchStartsPending`, `researchControllers`,
// and `queueDraining`. These tests exercise the real `handleDeepResearch` and
// `scheduleQueueDrain` / `drainResearchQueue` flow against the real queue & store.

import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

const runnerMocks = vi.hoisted(() => ({
  runDeepResearch: vi.fn(),
  listDocuments: vi.fn(async () => [] as Array<{ title: string; enabled?: boolean }>),
  chatWithCustom: vi.fn(async (_s: string, _h: unknown[], u: string) => u),
}));

vi.mock('../db', () => ({
  listDocuments: runnerMocks.listDocuments,
  getChatHistory: vi.fn(async () => []),
  saveChatMessage: vi.fn(async () => {}),
  getProject: vi.fn(async () => null),
}));

vi.mock('../vector-store', () => ({
  resetSessionIndex: vi.fn(),
}));

vi.mock('../research-limits', () => ({
  getResearchLimits: vi.fn(async () => ({ rounds: 2 })),
}));

vi.mock('../crash-log', () => ({
  crumb: vi.fn(),
}));

vi.mock('../../background/deep-researcher', () => ({
  runDeepResearch: runnerMocks.runDeepResearch,
  generateSubQuestions: vi.fn(async () => []),
}));

vi.mock('../../background/llm-client', () => ({
  getProviderSettings: vi.fn(async () => ({ model: 'test-model' })),
  chatWithCustom: runnerMocks.chatWithCustom,
  chatWithCustomStream: vi.fn(async () => {}),
}));

vi.mock('../../background/sw/drive-sync', () => ({
  handleSyncToDrive: vi.fn(async () => {}),
}));

import { enqueueResearch, getResearchQueue, clearResearchQueue } from '../research-queue';
import { handleDeepResearch } from '../../background/sw/research-runner';
import { researchControllers, researchStartsPending } from '../../background/sw/state';

const tick = (ms = 5) => new Promise(r => setTimeout(r, ms));

async function waitForRuns(ran: string[], expectedCount: number, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (
      ran.length >= expectedCount &&
      researchControllers.size === 0 &&
      researchStartsPending.size === 0 &&
      (await getResearchQueue()).length === 0
    ) {
      return;
    }
    await tick(5);
  }
  throw new Error(`Timed out waiting for ${expectedCount} runs (got ${ran.length}: ${JSON.stringify(ran)})`);
}

let store: Map<string, any>;

beforeEach(() => {
  vi.clearAllMocks();
  runnerMocks.listDocuments.mockResolvedValue([]);
  runnerMocks.chatWithCustom.mockImplementation(async (_s: string, _h: unknown[], u: string) => u);
  researchControllers.clear();
  researchStartsPending.clear();
  store = new Map();
  (globalThis as any).chrome = {
    storage: {
      local: {
        get: (keys: string | string[]) => {
          const out: Record<string, any> = {};
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) {
            if (store.has(k)) out[k] = store.get(k);
          }
          return Promise.resolve(out);
        },
        set: (items: Record<string, any>) => {
          for (const [k, v] of Object.entries(items)) store.set(k, v);
          return Promise.resolve();
        },
        remove: (keys: string | string[]) => {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) store.delete(k);
          return Promise.resolve();
        },
      },
    },
    runtime: {
      sendMessage: vi.fn(async () => ({})),
      getPlatformInfo: vi.fn(async () => ({ os: 'mac' })),
    },
  };
});

afterEach(async () => {
  await clearResearchQueue().catch(() => {});
  researchControllers.clear();
  researchStartsPending.clear();
  (globalThis as any).chrome = undefined;
});

function installConcurrencyTracker(): { ran: string[]; getMaxActive: () => number } {
  let active = 0;
  let maxActive = 0;
  const ran: string[] = [];
  runnerMocks.runDeepResearch.mockImplementation(async (_projectId: string, topic: string) => {
    active++;
    maxActive = Math.max(maxActive, active);
    await tick(10);
    ran.push(topic);
    active--;
    return { synthesis: `report:${topic}`, sources: [] };
  });
  return { ran, getMaxActive: () => maxActive };
}

describe('research serialization (research-runner.ts)', () => {
  it('drains queued runs in FIFO order, one run at a time', async () => {
    const { ran, getMaxActive } = installConcurrencyTracker();

    // Queue B and C before A finishes; A triggers scheduleQueueDrain() on completion.
    await enqueueResearch({ projectId: 'p', chatId: 'c', topic: 'B', mode: 'deep' });
    await enqueueResearch({ projectId: 'p', chatId: 'c', topic: 'C', mode: 'deep' });

    const resA = await handleDeepResearch({ projectId: 'p', chatId: 'c', topic: 'A', mode: 'deep' });
    expect(resA.success).toBe(true);
    await waitForRuns(ran, 3);

    expect(ran).toEqual(['A', 'B', 'C']);
    expect(getMaxActive()).toBe(1);
    expect(await getResearchQueue()).toEqual([]);
  });

  it('two concurrent handleDeepResearch triggers for a project never double-run (latch holds)', async () => {
    const { ran, getMaxActive } = installConcurrencyTracker();

    // Fire two START messages synchronously — second must hit the pending latch and queue.
    const [r1, r2] = await Promise.all([
      handleDeepResearch({ projectId: 'p', chatId: 'c', topic: 'A', mode: 'deep' }),
      handleDeepResearch({ projectId: 'p', chatId: 'c', topic: 'B', mode: 'deep' }),
    ]);

    expect(r1.success).toBe(true);
    expect(r2.queued).toBe(true);
    await waitForRuns(ran, 2);

    expect(ran).toEqual(['A', 'B']);
    expect(getMaxActive()).toBe(1);
  });

  it('a run enqueued DURING an active run is still picked up by queue drain', async () => {
    let active = 0;
    let maxActive = 0;
    const ran: string[] = [];
    let releaseA!: () => void;
    let startedA!: () => void;
    const aStarted = new Promise<void>(r => { startedA = r; });

    runnerMocks.runDeepResearch.mockImplementation(async (_projectId: string, topic: string) => {
      active++;
      maxActive = Math.max(maxActive, active);
      if (topic === 'A') {
        startedA();
        await new Promise<void>(r => { releaseA = r; });
      } else {
        await tick(5);
      }
      ran.push(topic);
      active--;
      return { synthesis: `report:${topic}`, sources: [] };
    });

    const runA = handleDeepResearch({ projectId: 'p', chatId: 'c', topic: 'A', mode: 'deep' });
    await aStarted;

    // Enqueue B via handleDeepResearch while A is mid-flight.
    const resB = await handleDeepResearch({ projectId: 'p', chatId: 'c', topic: 'B', mode: 'deep' });
    expect(resB.queued).toBe(true);

    releaseA();
    await runA;
    await waitForRuns(ran, 2);

    expect(ran).toEqual(['A', 'B']);
    expect(maxActive).toBe(1);
  });

  it('serializes concurrent starts across DIFFERENT projectIds even during async topic resolution', async () => {
    const { ran, getMaxActive } = installConcurrencyTracker();
    let releaseTopicResolution!: () => void;
    let topicResolutionEntered!: () => void;
    const enteredPromise = new Promise<void>(r => { topicResolutionEntered = r; });

    runnerMocks.listDocuments.mockResolvedValue([{ title: 'Workspace Spec', enabled: true }]);
    runnerMocks.chatWithCustom.mockImplementation(async (_s: string, _h: unknown[], userPrompt: string) => {
      if (userPrompt.includes('Topic P1')) {
        topicResolutionEntered();
        await new Promise<void>(r => { releaseTopicResolution = r; });
        return 'Topic P1';
      }
      return 'Topic P2';
    });

    // Start project-1; it pauses inside resolveResearchTopic BEFORE markJobActive() runs.
    const runP1 = handleDeepResearch({ projectId: 'project-1', chatId: 'c1', topic: 'Topic P1', mode: 'deep' });
    await enteredPromise;

    // A concurrent start for a DIFFERENT projectId must see global pending latch and queue.
    const resP2 = await handleDeepResearch({ projectId: 'project-2', chatId: 'c2', topic: 'Topic P2', mode: 'deep' });
    expect(resP2.queued).toBe(true);

    releaseTopicResolution();
    const resP1 = await runP1;
    expect(resP1.success).toBe(true);

    await waitForRuns(ran, 2);
    expect(ran).toEqual(['Topic P1', 'Topic P2']);
    expect(getMaxActive()).toBe(1);
    expect(await getResearchQueue()).toEqual([]);
  });
});
