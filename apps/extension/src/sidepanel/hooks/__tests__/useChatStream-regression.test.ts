// @vitest-environment jsdom
import React, { useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import i18n from '../../../i18n';
import type { ChatStreamPortMessage, GroundingSource } from '../../../lib/messages';
import type { ChatMessage } from '../../types';
import { useChatStream } from '../useChatStream';
import { findPersistedMessageId, reconcileUserMessageIds } from '../useChatStream-helpers';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

interface FakePort {
  name: string;
  posted: unknown[];
  disconnected: boolean;
  onMessage: { addListener: (fn: (m: ChatStreamPortMessage) => void) => void };
  onDisconnect: { addListener: (fn: () => void) => void };
  postMessage: (msg: unknown) => void;
  disconnect: Mock<[], void>;
  emit: (msg: ChatStreamPortMessage) => void;
  triggerRemoteDisconnect: () => void;
}

function createFakePort(name: string): FakePort {
  const msgListeners: Array<(m: ChatStreamPortMessage) => void> = [];
  const disconnectListeners: Array<() => void> = [];
  const port: FakePort = {
    name,
    posted: [],
    disconnected: false,
    onMessage: { addListener: (fn) => { msgListeners.push(fn); } },
    onDisconnect: { addListener: (fn) => { disconnectListeners.push(fn); } },
    postMessage: (m) => { port.posted.push(m); },
    // Matches real Chrome extension semantics: calling disconnect() locally does NOT fire onDisconnect.
    disconnect: vi.fn(() => { port.disconnected = true; }),
    emit: (m) => { for (const fn of msgListeners) fn(m); },
    triggerRemoteDisconnect: () => {
      port.disconnected = true;
      for (const fn of disconnectListeners) fn();
    },
  };
  return port;
}

interface HarnessApi {
  stream: ReturnType<typeof useChatStream>;
  messages: Record<string, ChatMessage[]>;
  setMessages: React.Dispatch<React.SetStateAction<Record<string, ChatMessage[]>>>;
  setActiveChatId: React.Dispatch<React.SetStateAction<string>>;
  setResearching: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
}

function createHarness(showToast: ReturnType<typeof vi.fn>) {
  const apiRef: { current: HarnessApi | null } = { current: null };

  const Harness: React.FC<{ initialChatId?: string }> = ({ initialChatId = 'chat-1' }) => {
    const [activeChatId, setActiveChatId] = useState(initialChatId);
    const [messages, setMessages] = useState<Record<string, ChatMessage[]>>({});
    const [researching, setResearching] = useState<Record<string, boolean>>({});

    const stream = useChatStream({
      activeChatId,
      activeProjectId: 'proj-1',
      includePageContext: false,
      sourceMode: 'auto',
      messages,
      setMessages,
      researching,
      setResearching,
      showToast,
      streamPortName: 'chat-stream',
    });

    apiRef.current = { stream, messages, setMessages, setActiveChatId, setResearching };
    return null;
  };

  return { Harness, apiRef };
}

describe('useChatStream regression tests', () => {
  let container: HTMLDivElement;
  let root: Root;
  let ports: FakePort[];
  let rafQueue: Map<number, FrameRequestCallback>;
  let nextRafId: number;
  let runtimeResponder: (req: Record<string, unknown>) => Record<string, unknown>;
  let sentRuntimeMessages: Array<Record<string, unknown>>;
  let showToast: ReturnType<typeof vi.fn>;
  let origChrome: unknown;
  let origRaf: typeof requestAnimationFrame;
  let origCancelRaf: typeof cancelAnimationFrame;

  const flushRaf = () => {
    const pending = Array.from(rafQueue.values());
    rafQueue.clear();
    act(() => {
      for (const cb of pending) cb(performance.now());
    });
  };

  beforeEach(() => {
    ports = [];
    rafQueue = new Map();
    nextRafId = 1;
    sentRuntimeMessages = [];
    showToast = vi.fn();
    runtimeResponder = () => ({ success: true });

    origRaf = globalThis.requestAnimationFrame;
    origCancelRaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    });
    globalThis.cancelAnimationFrame = vi.fn((id: number) => {
      rafQueue.delete(id);
    });

    origChrome = (globalThis as Record<string, unknown>).chrome;
    (globalThis as Record<string, unknown>).chrome = {
      runtime: {
        lastError: null,
        connect: vi.fn(({ name }: { name: string }) => {
          const p = createFakePort(name);
          ports.push(p);
          return p;
        }),
        sendMessage: vi.fn((req: Record<string, unknown>, cb?: (res: Record<string, unknown>) => void) => {
          sentRuntimeMessages.push(req);
          const res = runtimeResponder(req);
          Promise.resolve().then(() => cb?.(res));
        }),
      },
    };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    container.remove();
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancelRaf;
    (globalThis as Record<string, unknown>).chrome = origChrome;
  });

  it('FILE-06-001: preserves grounding SOURCES emitted before first DELTA and images on fast DONE before RAF flushes', async () => {
    const { Harness, apiRef } = createHarness(showToast);
    act(() => { root.render(React.createElement(Harness)); });

    const sources: GroundingSource[] = [{ docId: 'doc-1', docTitle: 'Spec Guide', url: 'https://example.com' }];
    let streamDone: Promise<void> | undefined;

    act(() => {
      streamDone = apiRef.current!.stream.runChatStream('chat-1', 'proj-1', 'Tell me about it', false);
    });

    const port = ports[0];
    expect(port).toBeDefined();

    // Emit SOURCES before any DELTA -> should not create an empty ghost assistant bubble yet
    act(() => {
      port.emit({ type: 'SOURCES', sources });
    });
    expect(apiRef.current!.messages['chat-1']).toHaveLength(1);
    expect(apiRef.current!.messages['chat-1'][0].role).toBe('user');

    // Emit DELTA (buffered in RAF, NOT flushed yet) and immediately emit DONE with images
    act(() => {
      port.emit({ type: 'DELTA', text: 'Here is the chart.' });
      port.emit({ type: 'DONE', fullText: 'Here is the chart.', images: ['data:image/png;base64,AAA'] });
    });

    await act(async () => { await streamDone; });

    const msgs = apiRef.current!.messages['chat-1'];
    expect(msgs).toHaveLength(2);
    expect(msgs[1].role).toBe('assistant');
    expect(msgs[1].text).toBe('Here is the chart.');
    expect(msgs[1].streaming).toBe(false);
    expect(msgs[1].sources).toEqual(sources);
    expect(msgs[1].images).toEqual(['data:image/png;base64,AAA']);
  });

  it('FILE-06-001: attaches pending SOURCES on REPLACE and image-only DONE, without leaving ghost bubbles on ERROR', async () => {
    const { Harness, apiRef } = createHarness(showToast);
    act(() => { root.render(React.createElement(Harness)); });

    const sources: GroundingSource[] = [{ docId: 'doc-2', docTitle: 'Notes' }];

    // Case A: SOURCES -> REPLACE -> DONE
    let p1: Promise<void> | undefined;
    act(() => { p1 = apiRef.current!.stream.runChatStream('chat-1', 'proj-1', 'Q1', false); });
    act(() => {
      ports[0].emit({ type: 'SOURCES', sources });
      ports[0].emit({ type: 'REPLACE', text: 'Replaced full answer' });
      ports[0].emit({ type: 'DONE', fullText: 'Replaced full answer' });
    });
    await act(async () => { await p1; });
    expect(apiRef.current!.messages['chat-1'][1].sources).toEqual(sources);
    expect(apiRef.current!.messages['chat-1'][1].text).toBe('Replaced full answer');

    // Case B: SOURCES -> image-only DONE (zero deltas)
    let p2: Promise<void> | undefined;
    act(() => { p2 = apiRef.current!.stream.runChatStream('chat-1', 'proj-1', 'Q2', false); });
    act(() => {
      ports[1].emit({ type: 'SOURCES', sources });
      ports[1].emit({ type: 'DONE', fullText: '', images: ['data:image/png;base64,IMG'] });
    });
    await act(async () => { await p2; });
    const imgMsg = apiRef.current!.messages['chat-1'][3];
    expect(imgMsg.role).toBe('assistant');
    expect(imgMsg.images).toEqual(['data:image/png;base64,IMG']);
    expect(imgMsg.sources).toEqual(sources);
    expect(imgMsg.streaming).toBe(false);

    // Case C: SOURCES -> ERROR (zero deltas) -> no empty assistant bubble created
    let p3: Promise<void> | undefined;
    act(() => { p3 = apiRef.current!.stream.runChatStream('chat-1', 'proj-1', 'Q3', false); });
    act(() => {
      ports[2].emit({ type: 'SOURCES', sources });
      ports[2].emit({ type: 'ERROR', error: 'Boom' });
    });
    await act(async () => { await p3; });
    const tail = apiRef.current!.messages['chat-1'].slice(4);
    expect(tail.map((m) => m.role)).toEqual(['user', 'system']);
    expect(tail[1].error).toBe('Boom');
  });

  it('FILE-06-003: preserves buffered deltas across concurrent streams in different chats', async () => {
    const { Harness, apiRef } = createHarness(showToast);
    act(() => { root.render(React.createElement(Harness)); });

    let p1: Promise<void> | undefined;
    let p2: Promise<void> | undefined;
    act(() => {
      p1 = apiRef.current!.stream.runChatStream('chat-1', 'proj-1', 'First chat', false);
      p2 = apiRef.current!.stream.runChatStream('chat-2', 'proj-1', 'Second chat', false);
    });

    // Interleave deltas from both streams before RAF runs
    act(() => {
      ports[0].emit({ type: 'DELTA', text: 'Alpha ' });
      ports[1].emit({ type: 'DELTA', text: 'Beta ' });
      ports[0].emit({ type: 'DELTA', text: 'One' });
      ports[1].emit({ type: 'DELTA', text: 'Two' });
    });

    flushRaf();

    expect(apiRef.current!.messages['chat-1'][1].text).toBe('Alpha One');
    expect(apiRef.current!.messages['chat-2'][1].text).toBe('Beta Two');

    act(() => {
      ports[0].emit({ type: 'DONE', fullText: 'Alpha One' });
      ports[1].emit({ type: 'DONE', fullText: 'Beta Two' });
    });
    await act(async () => { await Promise.all([p1, p2]); });
  });

  it('FILE-06-004: cancelTask disconnects only the active chat port without aborting concurrent streams', async () => {
    const { Harness, apiRef } = createHarness(showToast);
    act(() => { root.render(React.createElement(Harness, { initialChatId: 'chat-1' })); });

    let p1: Promise<void> | undefined;
    let p2: Promise<void> | undefined;
    act(() => {
      p1 = apiRef.current!.stream.runChatStream('chat-1', 'proj-1', 'Q1', false);
    });

    act(() => { apiRef.current!.setActiveChatId('chat-2'); });
    act(() => {
      p2 = apiRef.current!.stream.runChatStream('chat-2', 'proj-1', 'Q2', false);
    });

    // Switch back to chat-1 and cancel -> must disconnect ports[0], NOT ports[1]
    act(() => { apiRef.current!.setActiveChatId('chat-1'); });
    await act(async () => { await apiRef.current!.stream.cancelTask(); });

    expect(ports[0].disconnect).toHaveBeenCalledTimes(1);
    expect(ports[1].disconnect).not.toHaveBeenCalled();
    expect(apiRef.current!.stream.generating['chat-1']).toBe(false);
    expect(apiRef.current!.stream.generating['chat-2']).toBe(true);

    // chat-2 continues streaming and completes cleanly
    act(() => {
      ports[1].emit({ type: 'DELTA', text: 'Still alive' });
      ports[1].emit({ type: 'DONE', fullText: 'Still alive' });
    });
    await act(async () => { await Promise.all([p1, p2]); });
    expect(apiRef.current!.messages['chat-2'][1].text).toBe('Still alive');
    expect(apiRef.current!.messages['chat-2'][1].streaming).toBe(false);
  });

  it('XC-06-003: cancelTask invokes finish(), clears streaming/thinkingStatus/streamingChatsRef, and unblocks drainQueue', async () => {
    const { Harness, apiRef } = createHarness(showToast);
    act(() => { root.render(React.createElement(Harness, { initialChatId: 'chat-1' })); });

    // Queue two items and trigger drainQueueRef
    act(() => {
      apiRef.current!.setMessages({
        'chat-1': [
          { id: 'q-1', role: 'user', text: 'First queued', queued: true },
          { id: 'q-2', role: 'user', text: 'Second queued', queued: true },
        ],
      });
      apiRef.current!.stream.queuedRef.current['chat-1'] = [
        { id: 'q-1', text: 'First queued', forcePageContext: false, projectId: 'proj-1' },
        { id: 'q-2', text: 'Second queued', forcePageContext: false, projectId: 'proj-1' },
      ];
      apiRef.current!.stream.drainQueueRef.current('proj-1');
    });

    expect(ports).toHaveLength(1);
    act(() => {
      ports[0].emit({ type: 'STATUS', text: 'Thinking hard…' });
      ports[0].emit({ type: 'DELTA', text: 'Partial answer' });
    });
    flushRaf();

    expect(apiRef.current!.stream.thinkingStatus['chat-1']).toBe('');
    act(() => { ports[0].emit({ type: 'STATUS', text: 'Searching web…' }); });
    expect(apiRef.current!.stream.thinkingStatus['chat-1']).toBe('Searching web…');
    expect(apiRef.current!.stream.streamingChatsRef.current.has('chat-1')).toBe(true);
    expect(apiRef.current!.messages['chat-1'].find((m) => m.role === 'assistant')?.streaming).toBe(true);

    // Cancel first queued turn -> must finalize streaming, clear thinkingStatus & streamingChatsRef,
    // AND resolve startPortStream's promise so drainQueue advances to the second queued turn!
    await act(async () => {
      await apiRef.current!.stream.cancelTask();
    });

    const firstAssistant = apiRef.current!.messages['chat-1'].find((m) => m.role === 'assistant');
    expect(firstAssistant?.streaming).toBe(false);
    expect(apiRef.current!.stream.thinkingStatus['chat-1']).toBe('');

    // Because finish() resolved startPortStream's promise, drainQueue started the second queued turn (ports[1])
    expect(ports).toHaveLength(2);
    act(() => {
      ports[1].emit({ type: 'DELTA', text: 'Second answer' });
      ports[1].emit({ type: 'DONE', fullText: 'Second answer' });
    });
    await act(async () => { await Promise.resolve(); });
    expect(apiRef.current!.stream.streamingChatsRef.current.has('chat-1')).toBe(false);
    expect(apiRef.current!.stream.generating['chat-1']).toBe(false);
  });

  it('FILE-06-002: reconciles user message IDs on DONE and resolves persisted IDs for regenerate, editAndRerun, retryLast, and cancelAndEdit', async () => {
    const persistedDb: ChatMessage[] = [];
    let dbSeq = 1;

    runtimeResponder = (req) => {
      if (req.action === 'GET_CHAT_HISTORY') {
        return { success: true, messages: persistedDb.map((m) => ({ ...m })) };
      }
      if (req.action === 'TRUNCATE_CHAT_FROM') {
        const idx = persistedDb.findIndex((m) => m.id === req.messageId);
        if (idx === -1) return { success: true, found: false, removed: -1 };
        const removed = persistedDb.splice(idx).length;
        return { success: true, found: true, removed };
      }
      return { success: true };
    };

    const { Harness, apiRef } = createHarness(showToast);
    act(() => { root.render(React.createElement(Harness, { initialChatId: 'chat-1' })); });

    // 1. Send turn 1 -> SW persists with its own IndexedDB IDs (db-1, db-2)
    let p1: Promise<void> | undefined;
    act(() => { p1 = apiRef.current!.stream.runChatStream('chat-1', 'proj-1', 'Explain gravity', false); });
    persistedDb.push(
      { id: `db-${dbSeq++}`, role: 'user', text: 'Explain gravity' },
      { id: `db-${dbSeq++}`, role: 'assistant', text: 'Mass curves spacetime.' },
    );
    act(() => {
      ports[0].emit({ type: 'DELTA', text: 'Mass curves spacetime.' });
      ports[0].emit({ type: 'DONE', fullText: 'Mass curves spacetime.' });
    });
    await act(async () => {
      await p1;
      await Promise.resolve();
      await Promise.resolve();
    });

    // User message ID in React state should already be reconciled to 'db-1'
    expect(apiRef.current!.messages['chat-1'][0].id).toBe('db-1');

    // 2. Regenerate answer -> TRUNCATE_CHAT_FROM succeeds with db-1, no error toast!
    let regenPromise: Promise<void> | undefined;
    const assistantId = apiRef.current!.messages['chat-1'][1].id;
    act(() => { regenPromise = apiRef.current!.stream.regenerateAnswer(assistantId); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(showToast).not.toHaveBeenCalled();
    expect(persistedDb).toHaveLength(0);
    expect(ports).toHaveLength(2);

    // Finish regenerated turn (db-3, db-4)
    persistedDb.push(
      { id: `db-${dbSeq++}`, role: 'user', text: 'Explain gravity' },
      { id: `db-${dbSeq++}`, role: 'assistant', text: 'Gravity v2' },
    );
    act(() => {
      ports[1].emit({ type: 'DELTA', text: 'Gravity v2' });
      ports[1].emit({ type: 'DONE', fullText: 'Gravity v2' });
    });
    await act(async () => {
      await regenPromise;
      await Promise.resolve();
      await Promise.resolve();
    });

    // 3. Start a new /page turn (client uid() mismatch) and immediately call cancelAndEdit mid-stream
    act(() => {
      void apiRef.current!.stream.runChatStream('chat-1', 'proj-1', 'Summarize page', true);
    });
    const activeUserMsg = apiRef.current!.messages['chat-1'][2];
    expect(activeUserMsg.id.startsWith('m')).toBe(true);
    expect(activeUserMsg.text).toBe('[📄 Current Page] Summarize page');

    // SW already saved user msg with DB ID 'db-5' (without [📄 Current Page] prefix)
    persistedDb.push({ id: `db-${dbSeq++}`, role: 'user', text: 'Summarize page' });

    await act(async () => {
      await apiRef.current!.stream.cancelAndEdit(activeUserMsg.id);
    });

    // DB must have truncated 'db-5' (leaving only db-3 and db-4), UI truncated, input restored
    expect(persistedDb.map((m) => m.id)).toEqual(['db-3', 'db-4']);
    expect(apiRef.current!.messages['chat-1']).toHaveLength(2);
    expect(apiRef.current!.stream.input).toBe('Summarize page');
    expect(sentRuntimeMessages.some((m) => m.action === 'TRUNCATE_CHAT_FROM' && m.messageId === 'db-5')).toBe(true);

    // 4. Stale/missing message still shows stale-history toast on editAndRerun
    await act(async () => {
      await apiRef.current!.stream.editAndRerun('nonexistent-id', 'Updated question');
    });
    expect(showToast).toHaveBeenCalledWith('error', expect.stringContaining('no longer in the saved history'));
  });

  it('FILE-06-002: retryLast and editAndRerun resolve un-reconciled client uid() via GET_CHAT_HISTORY', async () => {
    const persistedDb: ChatMessage[] = [
      { id: 'db-10', role: 'user', text: 'First Q' },
      { id: 'db-11', role: 'assistant', text: 'First A' },
      { id: 'db-12', role: 'user', text: 'Second Q' },
      { id: 'db-13', role: 'system', text: '⚠️ Network down', error: 'Network down' },
    ];

    runtimeResponder = (req) => {
      if (req.action === 'GET_CHAT_HISTORY') {
        return { success: true, messages: persistedDb.map((m) => ({ ...m })) };
      }
      if (req.action === 'TRUNCATE_CHAT_FROM') {
        const idx = persistedDb.findIndex((m) => m.id === req.messageId);
        if (idx === -1) return { success: true, found: false, removed: -1 };
        const removed = persistedDb.splice(idx).length;
        return { success: true, found: true, removed };
      }
      return { success: true };
    };

    const { Harness, apiRef } = createHarness(showToast);
    act(() => { root.render(React.createElement(Harness, { initialChatId: 'chat-1' })); });

    // Seed React state with client-generated uid() IDs that do NOT match IndexedDB IDs yet
    act(() => {
      apiRef.current!.setMessages({
        'chat-1': [
          { id: 'm-local-1', role: 'user', text: 'First Q' },
          { id: 'm-local-2', role: 'assistant', text: 'First A' },
          { id: 'm-local-3', role: 'user', text: 'Second Q' },
          { id: 'm-local-4', role: 'system', text: 'Network down', error: 'Network down' },
        ],
      });
    });

    // retryLast() should resolve m-local-3 -> db-12, truncate db-12..db-13, and start a fresh stream
    let retryPromise: Promise<void> | undefined;
    act(() => { retryPromise = apiRef.current!.stream.retryLast(); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(showToast).not.toHaveBeenCalled();
    expect(persistedDb.map((m) => m.id)).toEqual(['db-10', 'db-11']);
    expect(ports).toHaveLength(1);

    act(() => {
      ports[0].emit({ type: 'DELTA', text: 'Retried A' });
      ports[0].emit({ type: 'DONE', fullText: 'Retried A' });
    });
    await act(async () => { await retryPromise; await Promise.resolve(); });

    // editAndRerun() on the first message (even if still m-local-1 or reconciled db-10) truncates cleanly
    const firstMsgId = apiRef.current!.messages['chat-1'][0].id;
    let editPromise: Promise<void> | undefined;
    act(() => { editPromise = apiRef.current!.stream.editAndRerun(firstMsgId, 'Edited First Q'); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(showToast).not.toHaveBeenCalled();
    expect(persistedDb).toHaveLength(0);
    expect(ports).toHaveLength(2);
    act(() => {
      ports[1].emit({ type: 'DONE', fullText: 'Edited A' });
    });
    await act(async () => { await editPromise; });
  });

  it('FILE-06-004 + XC-06-003: cancelling a mirrored chat cleans up mirror state without disconnecting another chat port', async () => {
    const { Harness, apiRef } = createHarness(showToast);
    act(() => { root.render(React.createElement(Harness, { initialChatId: 'chat-2' })); });

    // Start local stream in chat-2
    let p2: Promise<void> | undefined;
    act(() => { p2 = apiRef.current!.stream.runChatStream('chat-2', 'proj-1', 'Local stream', false); });

    // Simulate chat-1 being mirrored from another tab (no local port)
    act(() => {
      apiRef.current!.stream.mirrorStreamRef.current['chat-1'] = 'mirror-a1';
      apiRef.current!.stream.appendMirrorDelta('chat-1', 'mirror-a1', 'Mirrored partial');
      apiRef.current!.stream.setGenerating((prev) => ({ ...prev, 'chat-1': true }));
      apiRef.current!.setActiveChatId('chat-1');
    });

    await act(async () => { await apiRef.current!.stream.cancelTask(); });

    // chat-2's local port must NOT be disconnected
    expect(ports[0].disconnect).not.toHaveBeenCalled();
    expect(apiRef.current!.stream.generating['chat-2']).toBe(true);
    // chat-1 mirror state must be finalized and cleaned up
    expect(apiRef.current!.stream.generating['chat-1']).toBe(false);
    expect(apiRef.current!.stream.mirrorStreamRef.current['chat-1']).toBeUndefined();
    expect(apiRef.current!.messages['chat-1'][0].streaming).toBe(false);

    act(() => { ports[0].emit({ type: 'DONE', fullText: 'Done' }); });
    await act(async () => { await p2; });
  });

  it('FILE-06-002 helper edge cases: handles duplicate prompts without truncating earlier saved turns', () => {
    const local: ChatMessage[] = [
      { id: 'db-1', role: 'user', text: 'Why?' },
      { id: 'm-unsaved', role: 'user', text: 'Why?' },
    ];
    const persisted: ChatMessage[] = [{ id: 'db-1', role: 'user', text: 'Why?' }];

    // Unsaved duplicate must NOT match the earlier already-claimed db-1
    expect(findPersistedMessageId(local, 'm-unsaved', persisted)).toBeNull();

    // Once the 2nd turn IS persisted as db-2, it resolves to db-2
    const persistedWithSecond: ChatMessage[] = [
      { id: 'db-1', role: 'user', text: 'Why?' },
      { id: 'db-2', role: 'user', text: 'Why?' },
    ];
    expect(findPersistedMessageId(local, 'm-unsaved', persistedWithSecond)).toBe('db-2');

    // Reconciling skips queued messages and updates only unmatched non-queued user messages
    const withQueued: ChatMessage[] = [
      { id: 'm-1', role: 'user', text: '[📄 Current Page] Why?' },
      { id: 'm-q', role: 'user', text: 'Why?', queued: true },
    ];
    const reconciled = reconcileUserMessageIds(withQueued, persistedWithSecond);
    expect(reconciled?.[0].id).toBe('db-1');
    expect(reconciled?.[1].id).toBe('m-q');
  });

  it('FILE-06-005: cleans up generating/streamingChatsRef and resolves when connect() or postMessage() throws synchronously', async () => {
    const { Harness, apiRef } = createHarness(showToast);
    act(() => { root.render(React.createElement(Harness, { initialChatId: 'chat-1' })); });

    const runtime = (globalThis as unknown as { chrome: { runtime: { connect: Mock } } }).chrome.runtime;

    // Case 1: chrome.runtime.connect() throws synchronously
    runtime.connect.mockImplementationOnce(() => {
      throw new Error('Extension context invalidated');
    });
    await act(async () => {
      await apiRef.current!.stream.runChatStream('chat-1', 'proj-1', 'Hello', false);
    });
    expect(apiRef.current!.stream.generating['chat-1']).toBe(false);
    expect(apiRef.current!.stream.streamingChatsRef.current.has('chat-1')).toBe(false);
    const msgsAfterConnectErr = apiRef.current!.messages['chat-1'];
    expect(msgsAfterConnectErr[msgsAfterConnectErr.length - 1]).toMatchObject({
      role: 'system',
      error: 'Extension context invalidated',
    });

    // Case 2: port.postMessage() throws synchronously
    runtime.connect.mockImplementationOnce(({ name }: { name: string }) => {
      const p = createFakePort(name);
      p.postMessage = () => {
        throw new Error('Attempting to use a disconnected port object');
      };
      ports.push(p);
      return p;
    });
    await act(async () => {
      await apiRef.current!.stream.runChatStream('chat-1', 'proj-1', 'Hello again', false);
    });
    expect(apiRef.current!.stream.generating['chat-1']).toBe(false);
    expect(apiRef.current!.stream.streamingChatsRef.current.has('chat-1')).toBe(false);
    expect(ports[ports.length - 1].disconnect).toHaveBeenCalledTimes(1);
    const msgsAfterPostErr = apiRef.current!.messages['chat-1'];
    expect(msgsAfterPostErr[msgsAfterPostErr.length - 1]).toMatchObject({
      role: 'system',
      error: 'Attempting to use a disconnected port object',
    });
  });

  it('FILE-06-008: aborts runRerunFrom and runCancelAndEdit without mutating state when TRUNCATE_CHAT_FROM fails', async () => {
    runtimeResponder = (req) => {
      if (req.action === 'TRUNCATE_CHAT_FROM') {
        return { success: false, error: 'IndexedDB transaction aborted' };
      }
      return { success: true };
    };

    const { Harness, apiRef } = createHarness(showToast);
    act(() => { root.render(React.createElement(Harness, { initialChatId: 'chat-1' })); });

    const initial: ChatMessage[] = [
      { id: 'u-1', role: 'user', text: 'Original question' },
      { id: 'a-1', role: 'assistant', text: 'Original answer' },
    ];
    act(() => { apiRef.current!.setMessages({ 'chat-1': initial }); });

    // editAndRerun -> runRerunFrom must NOT truncate local messages or open a port
    await act(async () => {
      await apiRef.current!.stream.editAndRerun('u-1', 'Edited question');
    });
    expect(apiRef.current!.messages['chat-1']).toEqual(initial);
    expect(ports).toHaveLength(0);
    expect(showToast).toHaveBeenCalledWith('error', 'IndexedDB transaction aborted');

    showToast.mockClear();

    // cancelAndEdit must NOT truncate local messages or overwrite input on worker failure
    await act(async () => {
      await apiRef.current!.stream.cancelAndEdit('u-1');
    });
    expect(apiRef.current!.messages['chat-1']).toEqual(initial);
    expect(apiRef.current!.stream.input).toBe('');
    expect(showToast).toHaveBeenCalledWith('error', 'IndexedDB transaction aborted');
  });

  it('FILE-06-007: retryLast and regenerateAnswer strip [Current Page] prefix, restore forcePageContext, and forward images', async () => {
    runtimeResponder = (req) => {
      if (req.action === 'TRUNCATE_CHAT_FROM') return { success: true, found: true, removed: 2 };
      return { success: true };
    };

    const { Harness, apiRef } = createHarness(showToast);
    act(() => { root.render(React.createElement(Harness, { initialChatId: 'chat-1' })); });

    const imgUrl = 'data:image/jpeg;base64,IMGDATA';
    act(() => {
      apiRef.current!.setMessages({
        'chat-1': [
          { id: 'u-1', role: 'user', text: '[📄 Current Page] Summarize this chart', images: [imgUrl] },
          { id: 'a-1', role: 'assistant', text: 'Initial answer' },
        ],
      });
    });

    // 1. regenerateAnswer
    let regenPromise: Promise<void> | undefined;
    act(() => { regenPromise = apiRef.current!.stream.regenerateAnswer('a-1'); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(ports).toHaveLength(1);
    expect(ports[0].posted[0]).toMatchObject({
      type: 'START',
      prompt: 'Summarize this chart',
      includePageContext: true,
      imageDataUrl: imgUrl,
    });
    expect(apiRef.current!.messages['chat-1'][0].text).toBe('[📄 Current Page] Summarize this chart');
    expect(apiRef.current!.messages['chat-1'][0].images).toEqual([imgUrl]);

    act(() => {
      ports[0].emit({ type: 'DELTA', text: 'Regenerated answer' });
      ports[0].emit({ type: 'DONE', fullText: 'Regenerated answer' });
    });
    await act(async () => { await regenPromise; });

    // 2. retryLast
    let retryPromise: Promise<void> | undefined;
    act(() => { retryPromise = apiRef.current!.stream.retryLast(); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(ports).toHaveLength(2);
    expect(ports[1].posted[0]).toMatchObject({
      type: 'START',
      prompt: 'Summarize this chart',
      includePageContext: true,
      imageDataUrl: imgUrl,
    });
    expect(apiRef.current!.messages['chat-1'][0].text).toBe('[📄 Current Page] Summarize this chart');
    expect(apiRef.current!.messages['chat-1'][0].images).toEqual([imgUrl]);

    act(() => { ports[1].emit({ type: 'DONE', fullText: 'Retried answer' }); });
    await act(async () => { await retryPromise; });
  });

  it('FILE-06-006: loadChatHistory preserves in-flight streaming and queued messages alongside pending plans without duplication', async () => {
    runtimeResponder = (req) => {
      if (req.action === 'GET_CHAT_HISTORY') {
        return {
          success: true,
          messages: [
            { id: 'db-1', role: 'user', text: 'Persisted Q' },
            { id: 'db-2', role: 'assistant', text: 'Persisted A' },
            { id: 'db-3', role: 'user', text: 'In-flight Q' },
          ],
        };
      }
      return { success: true };
    };

    const { Harness, apiRef } = createHarness(showToast);
    act(() => { root.render(React.createElement(Harness, { initialChatId: 'chat-1' })); });

    const streamingMsg: ChatMessage = { id: 'a-live', role: 'assistant', text: 'Partial live reply', streaming: true };
    const queuedMsg: ChatMessage = { id: 'q-next', role: 'user', text: 'Queued follow-up', queued: true };
    const dupPersisted: ChatMessage = { id: 'db-2', role: 'assistant', text: 'Stale copy', streaming: true };
    const planMsg: ChatMessage = {
      id: 'plan-1',
      role: 'assistant',
      text: 'Draft plan',
      plan: { topic: 'T', effectiveTopic: 'T', subQuestions: [], mode: 'quick', status: 'draft' },
    };

    act(() => {
      apiRef.current!.setMessages({
        'chat-1': [dupPersisted, streamingMsg, queuedMsg, planMsg],
      });
    });

    await act(async () => {
      await apiRef.current!.stream.loadChatHistory('chat-1');
    });

    const ids = apiRef.current!.messages['chat-1'].map((m) => m.id);
    expect(ids).toEqual(['db-1', 'db-2', 'db-3', 'a-live', 'q-next', 'plan-1']);
    expect(apiRef.current!.messages['chat-1'].find((m) => m.id === 'db-2')?.text).toBe('Persisted A');
  });

  it('XC-15-06 verification: cancels pending requestAnimationFrame on unmount', () => {
    const { Harness, apiRef } = createHarness(showToast);
    act(() => { root.render(React.createElement(Harness, { initialChatId: 'chat-1' })); });

    act(() => {
      apiRef.current!.stream.pushDelta('chat-1', 'a-unmount', 'Buffered text');
    });
    expect(rafQueue.size).toBe(1);

    act(() => { root.unmount(); });
    expect(globalThis.cancelAnimationFrame).toHaveBeenCalledTimes(1);
    expect(rafQueue.size).toBe(0);

    // Re-create root so afterEach unmount stays clean
    root = createRoot(container);
  });

  it('XC-12-04: translates chat.* STATUS keys via active i18n locale and passes through dynamic text', async () => {
    const { Harness, apiRef } = createHarness(showToast);
    act(() => { root.render(React.createElement(Harness)); });

    let streamPromise: Promise<void> | undefined;
    act(() => {
      streamPromise = apiRef.current!.stream.runChatStream('chat-1', 'proj-1', 'Test status i18n', false);
    });

    try {
      await i18n.changeLanguage('en');
      act(() => { ports[0].emit({ type: 'STATUS', text: 'chat.searchingSources' }); });
      expect(apiRef.current!.stream.thinkingStatus['chat-1']).toBe('Searching your sources…');

      act(() => { ports[0].emit({ type: 'STATUS', text: 'chat.readingPage' }); });
      expect(apiRef.current!.stream.thinkingStatus['chat-1']).toBe('Reading the page…');

      await i18n.changeLanguage('fi');
      act(() => { ports[0].emit({ type: 'STATUS', text: 'chat.searchingWeb' }); });
      expect(apiRef.current!.stream.thinkingStatus['chat-1']).toBe('Haetaan verkosta…');

      act(() => { ports[0].emit({ type: 'STATUS', text: 'chat.writingAnswer' }); });
      expect(apiRef.current!.stream.thinkingStatus['chat-1']).toBe('Kirjoitetaan vastausta…');

      act(() => { ports[0].emit({ type: 'STATUS', text: 'Checking example.com…' }); });
      expect(apiRef.current!.stream.thinkingStatus['chat-1']).toBe('Checking example.com…');

      act(() => { ports[0].emit({ type: 'DONE', fullText: 'Done' }); });
      await act(async () => { await streamPromise; });
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});
