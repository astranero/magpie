import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage, ResearchPlan } from '../../types';
import { runExecuteDeepResearch, type ResearchCtx } from '../useResearchPlans';

const originalChrome = globalThis.chrome;

function makePlan(): ResearchPlan {
  return {
    topic: 'Quantum error correction',
    effectiveTopic: 'Quantum error correction overview',
    subQuestions: ['What are surface codes?'],
    mode: 'deep',
    sourceMode: 'auto',
    status: 'draft',
  };
}

function makeHarness() {
  let researching: Record<string, boolean> = {};
  let researchLogs: Record<string, string[]> = {};
  let messages: Record<string, ChatMessage[]> = {
    'chat-1': [
      { id: 'plan-1', role: 'assistant', text: '', plan: makePlan() },
    ],
  };

  const ctx: ResearchCtx = {
    activeProjectId: 'proj-1',
    activeChatId: 'chat-1',
    get messages() { return messages; },
    setMessages: vi.fn((updater) => {
      messages = typeof updater === 'function' ? updater(messages) : updater;
    }),
    updateMessage: vi.fn((chatId, msgId, updater) => {
      const list = messages[chatId] || [];
      messages = {
        ...messages,
        [chatId]: list.map((m) => (m.id === msgId ? updater(m) : m)),
      };
    }),
    maybeAutoNameProject: vi.fn(async () => {}),
    setResearching: vi.fn((updater) => {
      researching = typeof updater === 'function' ? updater(researching) : updater;
    }),
    setResearchLogs: vi.fn((updater) => {
      researchLogs = typeof updater === 'function' ? updater(researchLogs) : updater;
    }),
    researchStartedAtRef: { current: {} },
  };

  return {
    ctx,
    getResearching: () => researching,
    getResearchLogs: () => researchLogs,
    getPlan: () => messages['chat-1'][0].plan!,
  };
}

afterEach(() => {
  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    writable: true,
    value: originalChrome,
  });
  vi.restoreAllMocks();
});

describe('runExecuteDeepResearch failure handling (FILE-70-FILE-70-01)', () => {
  it('resets researching and marks plan failed when START_DEEP_RESEARCH returns success: false', async () => {
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        runtime: {
          sendMessage: (_payload: unknown, cb: (res: unknown) => void) => {
            cb({ success: false, error: 'Service worker disconnected' });
          },
          lastError: undefined,
        },
      },
    });

    const h = makeHarness();
    await runExecuteDeepResearch(h.ctx, 'plan-1', makePlan());

    expect(h.getResearching()['proj-1']).toBe(false);
    expect(h.getPlan().status).toBe('failed');
    expect(h.getPlan().error).toBe('Service worker disconnected');
  });

  it('keeps researching true and plan started when START_DEEP_RESEARCH succeeds', async () => {
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        runtime: {
          sendMessage: (_payload: unknown, cb: (res: unknown) => void) => {
            cb({ success: true, queued: false });
          },
          lastError: undefined,
        },
      },
    });

    const h = makeHarness();
    await runExecuteDeepResearch(h.ctx, 'plan-1', makePlan());

    expect(h.getResearching()['proj-1']).toBe(true);
    expect(h.getPlan().status).toBe('started');
    expect(h.getPlan().error).toBeUndefined();
  });
});
