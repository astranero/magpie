import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listDocuments: vi.fn<[], Promise<Array<{ title: string; enabled?: boolean }>>>(async () => []),
  getChatHistory: vi.fn<[], Promise<Array<{ role: string; text: string }>>>(async () => []),
  saveChatMessage: vi.fn(async () => {}),
  getProject: vi.fn(async () => null),
  resetSessionIndex: vi.fn(),
  getResearchLimits: vi.fn(async () => ({ rounds: 3 })),
  crumb: vi.fn(),
  runDeepResearch: vi.fn(),
  generateSubQuestions: vi.fn(async () => []),
  getProviderSettings: vi.fn(async () => ({ model: 'test-model' })),
  chatWithCustom: vi.fn<[string, unknown[], string, AbortSignal?], Promise<string>>(async () => 'resolved topic'),
  chatWithCustomStream: vi.fn(async () => {}),
  handleSyncToDrive: vi.fn(async () => {}),
}));

vi.mock('../../../lib/db', () => ({
  listDocuments: mocks.listDocuments,
  getChatHistory: mocks.getChatHistory,
  saveChatMessage: mocks.saveChatMessage,
  getProject: mocks.getProject,
}));

vi.mock('../../../lib/vector-store', () => ({
  resetSessionIndex: mocks.resetSessionIndex,
}));

vi.mock('../../../lib/research-limits', () => ({
  getResearchLimits: mocks.getResearchLimits,
}));

vi.mock('../../../lib/crash-log', () => ({
  crumb: mocks.crumb,
}));

vi.mock('../../deep-researcher', () => ({
  runDeepResearch: mocks.runDeepResearch,
  generateSubQuestions: mocks.generateSubQuestions,
}));

vi.mock('../../llm-client', () => ({
  getProviderSettings: mocks.getProviderSettings,
  chatWithCustom: mocks.chatWithCustom,
  chatWithCustomStream: mocks.chatWithCustomStream,
}));

vi.mock('../drive-sync', () => ({
  handleSyncToDrive: mocks.handleSyncToDrive,
}));

import { JOB_KEY, getJob, startJob, markJobActive, type ResearchJob } from '../../../lib/research-store';
import { enqueueResearch, getResearchQueue } from '../../../lib/research-queue';
import { abortControllers, INTENT_LLM_TIMEOUT_MS, researchControllers, researchStartsPending } from '../state';
import {
  drainResearchQueue,
  executeResearch,
  handleCancelTask,
  handleDeepResearch,
  resolveResearchErrorMessage,
  shouldResumeJob,
} from '../research-runner';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('research-runner regression guards', () => {
  const g = globalThis as Record<string, unknown>;
  const originalChrome = g.chrome;
  const originalBroadcastChannel = g.BroadcastChannel;
  let store: Map<string, unknown>;
  let runtimeMessages: Record<string, unknown>[];

  beforeEach(() => {
    vi.clearAllMocks();
    store = new Map();
    runtimeMessages = [];
    abortControllers.clear();
    researchControllers.clear();
    researchStartsPending.clear();

    g.BroadcastChannel = class {
      postMessage() {}
      close() {}
    };
    g.chrome = {
      runtime: {
        sendMessage: vi.fn(async (msg: Record<string, unknown>) => {
          runtimeMessages.push(msg);
          return {};
        }),
        getPlatformInfo: vi.fn(async () => ({})),
      },
      storage: {
        local: {
          get: vi.fn(async (keys: string | string[]) => {
            const list = Array.isArray(keys) ? keys : [keys];
            const out: Record<string, unknown> = {};
            for (const k of list) {
              if (store.has(k)) out[k] = store.get(k);
            }
            return out;
          }),
          set: vi.fn(async (items: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(items)) store.set(k, v);
          }),
          remove: vi.fn(async (keys: string | string[]) => {
            const list = Array.isArray(keys) ? keys : [keys];
            for (const k of list) store.delete(k);
          }),
        },
      },
    };
  });

  afterEach(() => {
    g.chrome = originalChrome;
    g.BroadcastChannel = originalBroadcastChannel;
    abortControllers.clear();
    researchControllers.clear();
    researchStartsPending.clear();
  });

  describe('resolveResearchErrorMessage (FILE-10-FILE-10-1, XC-05-XC-05-01)', () => {
    it('classifies standard DOMException AbortError from controller.abort() as Cancelled', () => {
      const controller = new AbortController();
      controller.abort();
      const domErr = new DOMException('signal is aborted without reason', 'AbortError');
      expect(resolveResearchErrorMessage(domErr, controller)).toBe('Cancelled');
    });

    it('classifies watchdog abort Error("watchdog") as stalled timeout message', () => {
      const controller = new AbortController();
      const watchdogErr = new Error('watchdog');
      controller.abort(watchdogErr);
      expect(resolveResearchErrorMessage(watchdogErr, controller)).toBe(
        'Research stalled — no progress for 8 minutes.'
      );
      // Even when a child signal rejects with DOMException AbortError, inspects parent reason
      const childDomErr = new DOMException('The operation was aborted.', 'AbortError');
      expect(resolveResearchErrorMessage(childDomErr, controller)).toBe(
        'Research stalled — no progress for 8 minutes.'
      );
    });

    it('preserves regular failure messages when controller was not aborted', () => {
      const controller = new AbortController();
      expect(resolveResearchErrorMessage(new Error('Provider HTTP 500'), controller)).toBe('Provider HTTP 500');
      expect(resolveResearchErrorMessage(new Error('deadline'), controller)).toBe('deadline');
    });

    it('executeResearch reports Cancelled cleanly and saves cancellation notice when cancelled', async () => {
      const gate = deferred<void>();
      mocks.runDeepResearch.mockImplementation(async (_pid, _topic, _chat, _onProgress, signal: AbortSignal) => {
        gate.resolve();
        await new Promise((_res, rej) => {
          signal.addEventListener('abort', () => {
            rej(new DOMException('signal is aborted without reason', 'AbortError'));
          });
        });
      });

      const runPromise = executeResearch({
        projectId: 'proj-a',
        chatId: 'chat-a',
        topic: 'quantum error correction',
        effectiveTopic: 'quantum error correction',
        mode: 'quick',
      });

      await gate.promise;
      await handleCancelTask({ projectId: 'proj-a' });
      const result = await runPromise;

      expect(result).toEqual({ success: false, error: 'Cancelled' });
      expect(mocks.saveChatMessage).toHaveBeenCalledWith(
        expect.objectContaining({ chatId: 'chat-a', role: 'system', text: 'Research cancelled.' })
      );
      const doneMessages = runtimeMessages.filter((m) => m.action === 'DEEP_RESEARCH_DONE');
      expect(doneMessages).toHaveLength(1);
      expect(doneMessages[0]).toMatchObject({
        action: 'DEEP_RESEARCH_DONE',
        projectId: 'proj-a',
        chatId: 'chat-a',
        cancelled: true,
        error: undefined,
      });
    });
  });

  describe('global singleton claim and pending leak guard (FILE-10-FILE-10-3)', () => {
    it('queues Project B while Project A is still resolving its topic before markJobActive', async () => {
      const topicGate = deferred<string>();
      const topicStarted = deferred<void>();
      mocks.listDocuments.mockResolvedValue([{ title: 'Existing Doc', enabled: true }]);
      mocks.chatWithCustom.mockImplementation(async () => {
        topicStarted.resolve();
        return topicGate.promise;
      });
      mocks.runDeepResearch.mockResolvedValue({ synthesis: 'Done A', sources: [] });

      const runA = handleDeepResearch({
        projectId: 'proj-a',
        chatId: 'chat-a',
        topic: 'analyze this model',
        mode: 'quick',
      });

      await topicStarted.promise;
      // Project A is inside resolveResearchTopic: JOB_KEY is not active yet and researchControllers is empty
      expect(researchControllers.size).toBe(0);
      expect(researchStartsPending.has('proj-a')).toBe(true);

      const resB = await handleDeepResearch({
        projectId: 'proj-b',
        chatId: 'chat-b',
        topic: 'second project topic',
        mode: 'quick',
      });

      expect(resB).toEqual({ success: true, queued: true, position: 1 });
      const queue = await getResearchQueue();
      expect(queue).toHaveLength(1);
      expect(queue[0].projectId).toBe('proj-b');

      topicGate.resolve('analyze transformer model');
      const resA = await runA;
      expect(resA).toMatchObject({ success: true, synthesis: 'Done A' });
    });

    it('cleans up researchStartsPending if persistResearchCommand fails so future runs are not deadlocked', async () => {
      mocks.saveChatMessage.mockRejectedValueOnce(new Error('IndexedDB write failed'));
      mocks.runDeepResearch.mockResolvedValue({ synthesis: 'Recovered', sources: [] });

      await expect(
        handleDeepResearch({
          projectId: 'proj-a',
          chatId: 'chat-a',
          topic: 'failing persist',
          mode: 'quick',
          preResolved: true,
        })
      ).rejects.toThrow('IndexedDB write failed');

      expect(researchStartsPending.size).toBe(0);

      // Next run must start immediately rather than thinking proj-a is permanently pending
      const res = await handleDeepResearch({
        projectId: 'proj-a',
        chatId: 'chat-a',
        topic: 'second attempt',
        mode: 'quick',
        preResolved: true,
      });
      expect(res).toMatchObject({ success: true, synthesis: 'Recovered' });
    });
  });

  describe('project-scoped cancel and safe controller unwind (FILE-10-FILE-10-2)', () => {
    it('cancelling Project B does not abort Project A, wipe its job record, or clear its queued runs', async () => {
      const startedA = deferred<void>();
      const releaseA = deferred<void>();

      await startJob({
        projectId: 'proj-a',
        chatId: 'chat-a',
        topic: 'topic A',
        effectiveTopic: 'topic A',
        mode: 'deep',
      });
      await markJobActive();
      await enqueueResearch({ projectId: 'proj-a', chatId: 'chat-a', topic: 'queued A', mode: 'quick' });
      await enqueueResearch({ projectId: 'proj-b', chatId: 'chat-b', topic: 'queued B', mode: 'quick' });

      mocks.runDeepResearch.mockImplementation(async (_pid, _topic, _chat, _onProgress, signal: AbortSignal) => {
        startedA.resolve();
        await releaseA.promise;
        expect(signal.aborted).toBe(false);
        return { synthesis: 'Still running A', sources: [] };
      });

      const runA = executeResearch({
        projectId: 'proj-a',
        chatId: 'chat-a',
        topic: 'topic A',
        effectiveTopic: 'topic A',
        mode: 'deep',
      });
      await startedA.promise;

      await handleCancelTask({ projectId: 'proj-b' });

      // Project A's controller, stored job, and queued run must remain intact
      expect(researchControllers.get('proj-a')?.signal.aborted).toBe(false);
      expect((await getJob())?.projectId).toBe('proj-a');
      const remainingQueue = await getResearchQueue();
      expect(remainingQueue.map((q) => q.projectId)).toEqual(['proj-a']);

      releaseA.resolve();
      const resA = await runA;
      expect(resA).toMatchObject({ success: true, synthesis: 'Still running A' });
    });

    it('does not delete active controller prematurely before executeResearch unwinds', async () => {
      const started = deferred<void>();
      const allowReject = deferred<void>();

      mocks.runDeepResearch.mockImplementation(async (_pid, _topic, _chat, _onProgress, signal: AbortSignal) => {
        started.resolve();
        await new Promise<void>((res) => signal.addEventListener('abort', () => res(), { once: true }));
        await allowReject.promise;
        throw new DOMException('signal is aborted without reason', 'AbortError');
      });

      const runPromise = executeResearch({
        projectId: 'proj-a',
        chatId: 'chat-a',
        topic: 'slow unwind',
        effectiveTopic: 'slow unwind',
        mode: 'quick',
      });
      await started.promise;

      await handleCancelTask({ projectId: 'proj-a' });

      // Controller must still be registered (and aborted) until executeResearch's finally runs
      expect(researchControllers.has('proj-a')).toBe(true);
      expect(researchControllers.get('proj-a')?.signal.aborted).toBe(true);
      expect(runtimeMessages.filter((m) => m.action === 'DEEP_RESEARCH_DONE')).toHaveLength(0);

      allowReject.resolve();
      const res = await runPromise;

      expect(res).toEqual({ success: false, error: 'Cancelled' });
      expect(researchControllers.has('proj-a')).toBe(false);
      expect(runtimeMessages.filter((m) => m.action === 'DEEP_RESEARCH_DONE')).toHaveLength(1);
    });
  });

  describe('resume race and pending topic-resolution cancellation (XC-01-XC-01-05)', () => {
    it('shouldResumeJob does not wipe an inactive JOB_KEY while a new start is pending', async () => {
      await startJob({
        projectId: 'proj-a',
        chatId: 'chat-a',
        topic: 'brand new job',
        effectiveTopic: 'brand new job',
        mode: 'deep',
      });
      // startJob writes active: false before markJobActive() runs
      const job = (await getJob()) as ResearchJob;
      expect(job.active).toBe(false);

      researchStartsPending.add('proj-a');
      const shouldResume = await shouldResumeJob(job);

      expect(shouldResume).toBe(false);
      // Brand-new JOB_KEY must NOT have been wiped
      expect(store.has(JOB_KEY)).toBe(true);
    });

    it('shouldResumeJob still clears a genuinely stale inactive job when nothing is starting or active', async () => {
      await startJob({
        projectId: 'proj-stale',
        chatId: 'chat-stale',
        topic: 'stale inactive',
        effectiveTopic: 'stale inactive',
        mode: 'quick',
      });
      const job = (await getJob()) as ResearchJob;

      const shouldResume = await shouldResumeJob(job);

      expect(shouldResume).toBe(false);
      expect(store.has(JOB_KEY)).toBe(false);
    });

    it('handleCancelTask aborts pending resolveResearchTopic and prevents launching executeResearch', async () => {
      const topicStarted = deferred<void>();
      let capturedSignal: AbortSignal | undefined;

      mocks.listDocuments.mockResolvedValue([{ title: 'Workspace Doc', enabled: true }]);
      mocks.chatWithCustom.mockImplementation(async (_sys: string, _hist: unknown[], _user: string, signal?: AbortSignal) => {
        capturedSignal = signal;
        topicStarted.resolve();
        return await new Promise<string>((_res, rej) => {
          signal?.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      });

      const runPromise = handleDeepResearch({
        projectId: 'proj-a',
        chatId: 'chat-a',
        topic: 'compare these papers',
        mode: 'deep',
      });

      await topicStarted.promise;
      expect(researchStartsPending.has('proj-a')).toBe(true);

      await handleCancelTask({ projectId: 'proj-a' });
      const result = await runPromise;

      expect(capturedSignal?.aborted).toBe(true);
      expect(result).toEqual({ success: false, error: 'Cancelled' });
      expect(mocks.runDeepResearch).not.toHaveBeenCalled();
      expect(await getJob()).toBeNull();
      expect(researchStartsPending.size).toBe(0);
      // XC-02-XC02-005: pending-start cancel must include chatId on DEEP_RESEARCH_DONE
      const doneMsgs = runtimeMessages.filter((m) => m.action === 'DEEP_RESEARCH_DONE');
      expect(doneMsgs).toHaveLength(1);
      expect(doneMsgs[0]).toMatchObject({
        action: 'DEEP_RESEARCH_DONE',
        projectId: 'proj-a',
        chatId: 'chat-a',
        cancelled: true,
      });
    });
  });

  describe('startup topic timeout, queue drain TOCTOU, and aborted synthesis guard', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('times out stalled resolveResearchTopic in startResearchRun and falls back to raw topic (FILE-10-FILE-10-5)', async () => {
      vi.useFakeTimers();
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      let capturedSignal: AbortSignal | undefined;

      try {
        mocks.listDocuments.mockResolvedValue([{ title: 'Workspace Doc', enabled: true }]);
        mocks.chatWithCustom.mockImplementation((_sys, _hist, _user, signal) => {
          capturedSignal = signal;
          return new Promise<string>(() => {});
        });
        mocks.runDeepResearch.mockResolvedValue({ synthesis: 'Completed with raw topic', sources: [] });

        const runPromise = handleDeepResearch({
          projectId: 'proj-timeout',
          chatId: 'chat-timeout',
          topic: 'raw fallback topic',
          mode: 'quick',
        });

        await vi.advanceTimersByTimeAsync(INTENT_LLM_TIMEOUT_MS + 50);
        const res = await runPromise;

        expect(capturedSignal?.aborted).toBe(true);
        expect(res).toMatchObject({ success: true, synthesis: 'Completed with raw topic' });
        expect(mocks.runDeepResearch).toHaveBeenCalledWith(
          'proj-timeout',
          'raw fallback topic',
          expect.any(Function),
          expect.any(Function),
          expect.any(AbortSignal),
          'quick',
          expect.any(Function),
          undefined,
          'auto'
        );
        expect(researchStartsPending.size).toBe(0);
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('prevents drainResearchQueue TOCTOU race with concurrent handleDeepResearch (FILE-10-FILE-10-4)', async () => {
      await enqueueResearch({
        projectId: 'proj-queued',
        chatId: 'chat-queued',
        topic: 'queued topic',
        mode: 'quick',
        preResolved: true,
      });

      const queueReadStarted = deferred<void>();
      const releaseQueueRead = deferred<void>();
      let pausedOnce = false;
      const storageLocal = (g.chrome as {
        storage: { local: { get: (keys: string | string[]) => Promise<Record<string, unknown>> } };
      }).storage.local;
      const origGet = storageLocal.get;

      storageLocal.get = vi.fn(
        async (keys: string | string[]) => {
          const list = Array.isArray(keys) ? keys : [keys];
          if (!pausedOnce && list.includes('researchQueue')) {
            pausedOnce = true;
            queueReadStarted.resolve();
            await releaseQueueRead.promise;
          }
          return origGet(keys);
        }
      );

      let activeRuns = 0;
      let maxConcurrentRuns = 0;
      const runLiveGate = deferred<void>();
      const runLiveStarted = deferred<void>();
      mocks.runDeepResearch.mockImplementation(async (pid: string) => {
        activeRuns++;
        maxConcurrentRuns = Math.max(maxConcurrentRuns, activeRuns);
        if (pid === 'proj-live') {
          runLiveStarted.resolve();
          await runLiveGate.promise;
        }
        activeRuns--;
        return { synthesis: `done ${pid}`, sources: [] };
      });

      const drainPromise = drainResearchQueue();
      await queueReadStarted.promise;

      // While drainResearchQueue is suspended inside dequeueResearch(), handleDeepResearch starts proj-live
      const livePromise = handleDeepResearch({
        projectId: 'proj-live',
        chatId: 'chat-live',
        topic: 'live topic',
        mode: 'quick',
        preResolved: true,
      });
      await runLiveStarted.promise;

      // Release drainResearchQueue's storage read — it must NOT launch proj-queued concurrently
      releaseQueueRead.resolve();
      await drainPromise;

      expect(maxConcurrentRuns).toBe(1);
      // proj-queued must be re-enqueued, not dropped
      const queueWhileRunning = await getResearchQueue();
      expect(queueWhileRunning.map((q) => q.projectId)).toEqual(['proj-queued']);

      runLiveGate.resolve();
      await livePromise;
      expect(maxConcurrentRuns).toBe(1);
    });

    it('rejects immediately in synthesisFn without calling chatWithCustomStream when signal is already aborted (FILE-10-FILE-10-6)', async () => {
      mocks.runDeepResearch.mockImplementation(
        async (_pid, _topic, _chat, _onProgress, signal: AbortSignal, _mode, synthesisFn: (s: string, u: string) => Promise<string>) => {
          const ctl = researchControllers.get('proj-synth');
          ctl?.abort();
          expect(signal.aborted).toBe(true);
          await synthesisFn('sys', 'user');
          return { synthesis: 'should not happen', sources: [] };
        }
      );

      const res = await executeResearch({
        projectId: 'proj-synth',
        chatId: 'chat-synth',
        topic: 'synthesis abort test',
        effectiveTopic: 'synthesis abort test',
        mode: 'quick',
      });

      expect(mocks.chatWithCustomStream).not.toHaveBeenCalled();
      expect(res).toEqual({ success: false, error: 'Cancelled' });
    });
  });
});
