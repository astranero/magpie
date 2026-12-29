// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RUNTIME_ACTION } from '../../../lib/messages';
import type { ChatMessage } from '../../types';
import {
  buildRuntimeActionMap,
  connectSidepanelLifecyclePort,
  dispatchRuntimeBridgeMessage,
  findStaleResearchProjects,
  markOrphanedStartedPlansFailed,
  pollResearchHealth,
  useRuntimeBridge,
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

describe('connectSidepanelLifecyclePort & unmount cleanup (XC-15-XC-15-02 & FILE-34-FILE34-03)', () => {
  it('does not connect an orphaned port if unmounted before chrome.tabs.query resolves', () => {
    let resolveTabs!: (tabs: Array<{ id?: number }>) => void;
    const connect = vi.fn(() => ({ postMessage: vi.fn(), disconnect: vi.fn() }));
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        tabs: { query: vi.fn((_q: unknown, cb: (tabs: Array<{ id?: number }>) => void) => { resolveTabs = cb; }) },
        runtime: { connect },
      },
    });

    const cleanup = connectSidepanelLifecyclePort();
    // Simulate StrictMode unmount before tabs.query finishes
    cleanup();
    resolveTabs([{ id: 42 }]);

    expect(connect).not.toHaveBeenCalled();
  });

  it('connects and disconnects lifecycle port normally when resolved before unmount', () => {
    const postMessage = vi.fn();
    const disconnect = vi.fn();
    const connect = vi.fn(() => ({ postMessage, disconnect }));
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        tabs: { query: vi.fn((_q: unknown, cb: (tabs: Array<{ id?: number }>) => void) => cb([{ id: 9 }])) },
        runtime: { connect },
      },
    });

    const cleanup = connectSidepanelLifecyclePort();
    expect(connect).toHaveBeenCalledWith({ name: 'sidepanel-lifecycle' });
    expect(postMessage).toHaveBeenCalledWith({ type: 'OPEN', tabId: 9 });
    cleanup();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('XC-01-XC-01-08 & FILE-56-05: reconnects sidepanel-lifecycle port on SW eviction disconnect and cancels retry on unmount', () => {
    vi.useFakeTimers();
    const ports: Array<{
      postMessage: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
      emitDisconnect: () => void;
    }> = [];

    const connect = vi.fn(() => {
      const discListeners: Array<() => void> = [];
      const entry = {
        postMessage: vi.fn(),
        disconnect: vi.fn(),
        onDisconnect: { addListener: vi.fn((fn: () => void) => { discListeners.push(fn); }) },
        emitDisconnect: () => { for (const fn of discListeners) fn(); },
      };
      ports.push(entry);
      return entry;
    });

    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        tabs: { query: vi.fn((_q: unknown, cb: (tabs: Array<{ id?: number }>) => void) => cb([{ id: 77 }])) },
        runtime: { id: EXT_ID, connect },
      },
    });

    const cleanup = connectSidepanelLifecyclePort();
    expect(connect).toHaveBeenCalledTimes(1);
    expect(ports[0].postMessage).toHaveBeenCalledWith({ type: 'OPEN', tabId: 77 });

    // Simulate MV3 SW idle eviction after 10s -> reconnects after 1s backoff
    vi.advanceTimersByTime(10_000);
    ports[0].emitDisconnect();
    expect(connect).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1_000);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(ports[1].postMessage).toHaveBeenCalledWith({ type: 'OPEN', tabId: 77 });

    // Rapid second disconnect backs off to 2s, then unmount cancels the pending timer
    ports[1].emitDisconnect();
    vi.advanceTimersByTime(1_000);
    expect(connect).toHaveBeenCalledTimes(2); // still waiting on 2s backoff
    cleanup();
    vi.advanceTimersByTime(10_000);
    expect(connect).toHaveBeenCalledTimes(2); // no reconnect after unmount
  });

  it('XC-01-XC-01-08: stops reconnecting when extension context is invalidated', () => {
    vi.useFakeTimers();
    let emitDisc!: () => void;
    const connect = vi.fn(() => ({
      postMessage: vi.fn(),
      disconnect: vi.fn(),
      onDisconnect: { addListener: vi.fn((fn: () => void) => { emitDisc = fn; }) },
    }));
    const runtime: { id?: string; connect: typeof connect } = {
      id: EXT_ID,
      connect,
    };
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        tabs: { query: vi.fn((_q: unknown, cb: (tabs: Array<{ id?: number }>) => void) => cb([{ id: 55 }])) },
        runtime,
      },
    });

    const cleanup = connectSidepanelLifecyclePort();
    expect(runtime.connect).toHaveBeenCalledTimes(1);

    // Extension reloaded -> chrome.runtime.id becomes undefined
    runtime.id = undefined;
    emitDisc();
    vi.advanceTimersByTime(60_000);
    expect(runtime.connect).toHaveBeenCalledTimes(1);
    cleanup();
  });

  it('clears pending log flush timer and buffer on unmount so callbacks never fire after unmount', async () => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();

    let registeredListener: ((m: unknown, sender: unknown) => void) | null = null;
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        tabs: { query: vi.fn() },
        runtime: {
          id: EXT_ID,
          connect: vi.fn(),
          sendMessage: (_p: unknown, cb?: (r: unknown) => void) => cb?.({ success: false }),
          onMessage: {
            addListener: vi.fn((fn: (m: unknown, sender: unknown) => void) => { registeredListener = fn; }),
            removeListener: vi.fn(),
          },
          lastError: undefined,
        },
      },
    });

    const h = makeBridgeHarness();
    function Harness() {
      useRuntimeBridge(h.ctx);
      return null;
    }

    const root = createRoot(document.createElement('div'));
    await act(async () => { root.render(React.createElement(Harness)); });

    expect(registeredListener).not.toBeNull();
    registeredListener!(
      { action: RUNTIME_ACTION.DEEP_RESEARCH_LOG, projectId: 'proj-1', status: 'buffered log' },
      { id: EXT_ID }
    );
    expect(vi.getTimerCount()).toBe(1);

    await act(async () => { root.unmount(); });
    expect(vi.getTimerCount()).toBe(0);

    vi.advanceTimersByTime(1000);
    expect(h.ctx.setResearchLogs).not.toHaveBeenCalled();
    expect(h.ctx.setResearching).not.toHaveBeenCalled();
  });

  it('ignores PREFILL_CHAT_INPUT targeted at another tab or when panel is hidden so drafts are never clobbered', () => {
    const h = makeBridgeHarness();
    const onPrefillChat = vi.fn();
    h.ctx.onPrefillChat = onPrefillChat;
    h.refs.panelTabIdRef = { current: 10 };

    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: { sidePanel: { open: vi.fn() } },
    });

    // Different tabId (22 vs 10) on Chromium must be ignored
    dispatchRuntimeBridgeMessage(
      { action: RUNTIME_ACTION.PREFILL_CHAT_INPUT, text: '> Tab 22 quote', tabId: 22 },
      { id: EXT_ID },
      EXT_ID,
      h.actionMap,
      h.refs,
    );
    expect(onPrefillChat).not.toHaveBeenCalled();

    // Hidden panel must also ignore even matching tabId
    const visDesc = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    try {
      dispatchRuntimeBridgeMessage(
        { action: RUNTIME_ACTION.PREFILL_CHAT_INPUT, text: '> Hidden quote', tabId: 10 },
        { id: EXT_ID },
        EXT_ID,
        h.actionMap,
        h.refs,
      );
      expect(onPrefillChat).not.toHaveBeenCalled();
    } finally {
      if (visDesc) Object.defineProperty(document, 'visibilityState', visDesc);
      else delete (document as unknown as Record<string, unknown>).visibilityState;
    }

    // Matching visible tabId prefills cleanly
    dispatchRuntimeBridgeMessage(
      { action: RUNTIME_ACTION.PREFILL_CHAT_INPUT, text: '> Tab 10 quote', tabId: 10 },
      { id: EXT_ID },
      EXT_ID,
      h.actionMap,
      h.refs,
    );
    expect(onPrefillChat).toHaveBeenCalledWith('> Tab 10 quote');
  });
});
