import { afterEach, describe, expect, it, vi } from 'vitest';
import { RUNTIME_ACTION } from '../../../lib/messages';
import type { ChatMessage } from '../../types';
import {
  buildRuntimeActionMap,
  dispatchRuntimeBridgeMessage,
  findStaleResearchProjects,
  markOrphanedStartedPlansFailed,
  pollResearchHealth,
  type BridgeRuntimeRefs,
  type UseRuntimeBridgeArgs,
} from '../useRuntimeBridge';

const EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';
const originalChrome = globalThis.chrome;

function makeBridgeHarness() {
  let researching: Record<string, boolean> = {};
  let researchLogs: Record<string, string[]> = {};
  let messages: Record<string, ChatMessage[]> = {};
  let syncStatus = '';
  const toasts: Array<{ type: string; text: string }> = [];

  const setResearching: UseRuntimeBridgeArgs['setResearching'] = vi.fn((updater) => {
    researching = typeof updater === 'function' ? updater(researching) : updater;
  });
  const setResearchLogs: UseRuntimeBridgeArgs['setResearchLogs'] = vi.fn((updater) => {
    researchLogs = typeof updater === 'function' ? updater(researchLogs) : updater;
  });
  const setMessages: UseRuntimeBridgeArgs['setMessages'] = vi.fn((updater) => {
    messages = typeof updater === 'function' ? updater(messages) : updater;
  });

  const ctx: UseRuntimeBridgeArgs = {
    get researching() { return researching; },
    setResearching,
    setResearchLogs,
    researchStartedAtRef: { current: {} },
    setMessages,
    setGenerating: vi.fn(),
    setFollowUps: vi.fn(),
    setReasoning: vi.fn(),
    setSyncStatus: vi.fn((v) => { syncStatus = typeof v === 'function' ? v(syncStatus) : v; }),
    loadChatHistory: vi.fn(async () => {}),
    loadDocuments: vi.fn(async () => {}),
    streamingChatsRef: { current: new Set() },
    mirrorStreamRef: { current: {} },
    appendMirrorDelta: vi.fn(),
    finalizeStreamingMessage: vi.fn(),
    resetStreamingMessage: vi.fn(),
    replaceStreamingMessage: vi.fn(),
    drainQueueRef: { current: vi.fn() },
    showToast: (type, text) => { toasts.push({ type, text }); },
    runtimeAction: RUNTIME_ACTION,
  };

  const refs: BridgeRuntimeRefs = {
    ctxRef: { current: ctx },
    logBufferRef: { current: {} },
    logFlushTimerRef: { current: null },
    doneGuardRef: { current: {} },
  };

  return {
    ctx,
    refs,
    actionMap: buildRuntimeActionMap(RUNTIME_ACTION),
    getResearching: () => researching,
    setInitialResearching: (next: Record<string, boolean>) => { researching = next; },
    getResearchLogs: () => researchLogs,
    getMessages: () => messages,
    setInitialMessages: (next: Record<string, ChatMessage[]>) => { messages = next; },
    getSyncStatus: () => syncStatus,
    toasts,
  };
}

afterEach(() => {
  vi.useRealTimers();
  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    writable: true,
    value: originalChrome,
  });
  vi.restoreAllMocks();
});

describe('dispatchRuntimeBridgeMessage sender guard (XC-02-XC02-002)', () => {
  it('drops messages from web-page content scripts and foreign extensions', () => {
    const h = makeBridgeHarness();
    const contentSender = { id: EXT_ID, tab: { id: 5 }, url: 'https://untrusted.example/page' };
    const foreignSender = { id: 'other-extension-id' };

    expect(
      dispatchRuntimeBridgeMessage(
        { action: RUNTIME_ACTION.SYNC_PROGRESS, text: 'spoofed' },
        contentSender,
        EXT_ID,
        h.actionMap,
        h.refs
      )
    ).toBe(false);
    expect(
      dispatchRuntimeBridgeMessage(
        { action: RUNTIME_ACTION.CHAT_DELTA, chatId: 'c1', text: 'injected' },
        contentSender,
        EXT_ID,
        h.actionMap,
        h.refs
      )
    ).toBe(false);
    expect(
      dispatchRuntimeBridgeMessage(
        { action: RUNTIME_ACTION.DEEP_RESEARCH_DONE, projectId: 'p1' },
        foreignSender,
        EXT_ID,
        h.actionMap,
        h.refs
      )
    ).toBe(false);

    expect(h.getSyncStatus()).toBe('');
    expect(h.ctx.appendMirrorDelta).not.toHaveBeenCalled();
    expect(h.toasts).toHaveLength(0);
  });

  it('dispatches messages from the extension service worker and extension-origin pages', () => {
    const h = makeBridgeHarness();
    const swSender = { id: EXT_ID };
    const extTabSender = { id: EXT_ID, tab: { id: 2 }, url: `chrome-extension://${EXT_ID}/sidepanel.html` };

    expect(
      dispatchRuntimeBridgeMessage(
        { action: RUNTIME_ACTION.SYNC_PROGRESS, text: 'Uploading 1/2' },
        swSender,
        EXT_ID,
        h.actionMap,
        h.refs
      )
    ).toBe(true);
    expect(h.getSyncStatus()).toBe('Uploading 1/2');

    expect(
      dispatchRuntimeBridgeMessage(
        { action: RUNTIME_ACTION.CHAT_DELTA, chatId: 'c1', text: 'hello' },
        extTabSender,
        EXT_ID,
        h.actionMap,
        h.refs
      )
    ).toBe(true);
    expect(h.ctx.appendMirrorDelta).toHaveBeenCalledTimes(1);
  });
});

describe('DEEP_RESEARCH_LOG + DEEP_RESEARCH_DONE timer race (FILE-34-02)', () => {
  it('flushes buffered logs before done line and never flips researching back to true after 300ms', () => {
    vi.useFakeTimers();
    const h = makeBridgeHarness();
    h.setInitialResearching({ 'proj-1': true });
    const swSender = { id: EXT_ID };

    dispatchRuntimeBridgeMessage(
      { action: RUNTIME_ACTION.DEEP_RESEARCH_LOG, projectId: 'proj-1', status: '[QUEUE] Stopped — cleared 1 queued run.' },
      swSender,
      EXT_ID,
      h.actionMap,
      h.refs
    );
    vi.advanceTimersByTime(50);
    dispatchRuntimeBridgeMessage(
      { action: RUNTIME_ACTION.DEEP_RESEARCH_DONE, projectId: 'proj-1', cancelled: true },
      swSender,
      EXT_ID,
      h.actionMap,
      h.refs
    );

    expect(h.getResearching()['proj-1']).toBe(false);
    expect(h.refs.logFlushTimerRef.current).toBeNull();

    // Advance well past the 300ms flush timer — researching MUST remain false
    vi.advanceTimersByTime(1000);
    expect(h.getResearching()['proj-1']).toBe(false);
    expect(h.getResearchLogs()['proj-1']).toEqual([
      '[QUEUE] Stopped — cleared 1 queued run.',
      '[STOPPED] Research cancelled.',
    ]);
  });

  it('keeps other projects buffered logs flushing when only one project finishes', () => {
    vi.useFakeTimers();
    const h = makeBridgeHarness();
    h.setInitialResearching({ 'proj-1': true });
    const swSender = { id: EXT_ID };

    dispatchRuntimeBridgeMessage(
      { action: RUNTIME_ACTION.DEEP_RESEARCH_LOG, projectId: 'proj-1', status: 'p1 final log' },
      swSender,
      EXT_ID,
      h.actionMap,
      h.refs
    );
    dispatchRuntimeBridgeMessage(
      { action: RUNTIME_ACTION.DEEP_RESEARCH_LOG, projectId: 'proj-2', status: 'p2 still running' },
      swSender,
      EXT_ID,
      h.actionMap,
      h.refs
    );
    dispatchRuntimeBridgeMessage(
      { action: RUNTIME_ACTION.DEEP_RESEARCH_DONE, projectId: 'proj-1' },
      swSender,
      EXT_ID,
      h.actionMap,
      h.refs
    );

    vi.advanceTimersByTime(500);
    expect(h.getResearching()['proj-1']).toBe(false);
    expect(h.getResearching()['proj-2']).toBe(true);
    expect(h.getResearchLogs()['proj-1']).toEqual([
      'p1 final log',
      '[SUCCESS] Deep research complete — results added to chat.',
    ]);
    expect(h.getResearchLogs()['proj-2']).toEqual(['p2 still running']);
  });
});

describe('pollResearchHealth React 18 deferred batching fix (FILE-34-01)', () => {
  it('marks orphaned started plans failed even when setResearching defers its functional updater', async () => {
    const queuedUpdaters: Array<(prev: Record<string, boolean>) => Record<string, boolean>> = [];
    let messages: Record<string, ChatMessage[]> = {
      'chat-1': [
        {
          id: 'm1',
          role: 'assistant',
          text: '',
          plan: {
            topic: 't',
            effectiveTopic: 't',
            subQuestions: [],
            mode: 'quick',
            status: 'started',
          },
        },
      ],
    };

    const h = makeBridgeHarness();
    h.setInitialResearching({ 'proj-1': true });
    h.ctx.researchStartedAtRef.current['proj-1'] = 1_000;
    // Simulate React 18 automatic batching: do NOT execute updater synchronously!
    h.ctx.setResearching = vi.fn((updater) => {
      if (typeof updater === 'function') queuedUpdaters.push(updater);
    });
    h.ctx.setMessages = vi.fn((updater) => {
      messages = typeof updater === 'function' ? updater(messages) : updater;
    });

    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        runtime: {
          sendMessage: (_payload: unknown, cb: (res: unknown) => void) => {
            cb({ success: true, running: false, job: null });
          },
          lastError: undefined,
        },
      },
    });

    const cleared = await pollResearchHealth(() => h.ctx, () => 200_000);
    expect(cleared).toBe(true);
    // Crucial: setMessages ran BEFORE React flushed queued setResearching updaters!
    expect(h.ctx.setMessages).toHaveBeenCalledWith(markOrphanedStartedPlansFailed);
    expect(messages['chat-1'][0].plan?.status).toBe('failed');
    expect(queuedUpdaters).toHaveLength(1);
    expect(queuedUpdaters[0]({ 'proj-1': true })).toEqual({ 'proj-1': false });
  });

  it('respects the 90s grace period for newly started runs', () => {
    expect(findStaleResearchProjects({ 'proj-1': true }, null, { 'proj-1': 100_000 }, 150_000)).toEqual([]);
    expect(findStaleResearchProjects({ 'proj-1': true }, 'proj-1', { 'proj-1': 0 }, 200_000)).toEqual([]);
    expect(findStaleResearchProjects({ 'proj-1': true }, null, { 'proj-1': 0 }, 200_000)).toEqual(['proj-1']);
  });
});
