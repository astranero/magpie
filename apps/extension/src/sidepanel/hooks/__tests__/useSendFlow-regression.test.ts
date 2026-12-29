import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TFunction } from 'i18next';
import { runSendMessage, type UseSendFlowArgs } from '../useSendFlow';
import type { ChatMessage } from '../../types';
import type { QueuedChatItem } from '../sidepanelUtils';

const originalChrome = globalThis.chrome;

function makeSendCtx(overrides: Partial<UseSendFlowArgs> = {}) {
  const toasts: Array<{ type: string; text: string }> = [];
  let messages: Record<string, ChatMessage[]> = {};
  const inputRef = { current: '' };
  const pendingImageRef = { current: null as string | null };
  const queuedRef = { current: {} as Record<string, QueuedChatItem[]> };

  const setInput = vi.fn((val: React.SetStateAction<string>) => {
    inputRef.current = typeof val === 'function' ? val(inputRef.current) : val;
  });
  const setPendingImage = vi.fn((val: React.SetStateAction<string | null>) => {
    pendingImageRef.current = typeof val === 'function' ? val(pendingImageRef.current) : val;
  });

  const ctx: UseSendFlowArgs = {
    activeChatId: 'chat-1',
    activeProjectId: 'proj-1',
    get messages() { return messages; },
    setMessages: vi.fn((updater) => {
      messages = typeof updater === 'function' ? updater(messages) : updater;
    }),
    updateMessage: vi.fn(),
    inputRef,
    setInput,
    pendingImageRef,
    setPendingImage,
    imageOutputRef: { current: false },
    includePageContext: true,
    generating: {},
    setGenerating: vi.fn(),
    customCommands: [],
    researching: {},
    queuedRef,
    setActiveDeck: vi.fn(),
    setView: vi.fn(),
    showToast: (type, text) => toasts.push({ type, text }),
    loadDocuments: vi.fn(async () => {}),
    clearChat: vi.fn(async () => {}),
    openLinkPreview: vi.fn(async () => {}),
    maybeAutoNameProject: vi.fn(async () => {}),
    sendCommandOverStream: vi.fn(),
    runChatStream: vi.fn(async () => {}),
    startDeepResearchCommand: vi.fn(async () => {}),
    findDraftPlan: vi.fn(() => undefined),
    refineResearchPlan: vi.fn(async () => {}),
    executeDeepResearch: vi.fn(async () => {}),
    t: ((key: string, opts?: Record<string, unknown>) =>
      opts?.usage ? `Usage: ${String(opts.usage)}` : key) as unknown as TFunction,
    ...overrides,
  };

  return { ctx, toasts, inputRef, pendingImageRef, queuedRef, getMessages: () => messages };
}

afterEach(() => {
  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    writable: true,
    value: originalChrome,
  });
  vi.restoreAllMocks();
});

describe('bare /data usage validation (FILE-25-FILE-25-002)', () => {
  it('shows usage hint toast for bare /data and never sends it to runChatStream', async () => {
    const { ctx, toasts, inputRef } = makeSendCtx();
    inputRef.current = '/data   ';

    await runSendMessage(ctx, new Set());

    expect(toasts).toEqual([{ type: 'error', text: 'Usage: /data <question>' }]);
    expect(ctx.runChatStream).not.toHaveBeenCalled();
  });

  it('forwards /data with a question to runChatStream', async () => {
    const { ctx, inputRef } = makeSendCtx();
    inputRef.current = '/data list pricing tiers';

    await runSendMessage(ctx, new Set());

    expect(ctx.runChatStream).toHaveBeenCalledWith(
      'chat-1',
      'proj-1',
      '/data list pricing tiers',
      false,
      undefined,
      { imageDataUrl: undefined, allowImageOutput: false }
    );
  });
});

describe('synchronous re-entrancy guard & ref clearing (FILE-25-FILE-25-001)', () => {
  it('blocks duplicate sends on rapid double-trigger before React state updates', async () => {
    let releaseStream!: () => void;
    const runChatStream = vi.fn(() => new Promise<void>((r) => { releaseStream = r; }));
    const { ctx, inputRef, pendingImageRef } = makeSendCtx({
      runChatStream,
      // Simulate deferred React state updates (do not clear refs inside setInput/setPendingImage)
      setInput: vi.fn(),
      setPendingImage: vi.fn(),
    });
    inputRef.current = 'Hello world';
    pendingImageRef.current = 'data:image/png;base64,AAA';

    const inFlight = new Set<string>();
    const p1 = runSendMessage(ctx, inFlight);
    const p2 = runSendMessage(ctx, inFlight);

    await new Promise((r) => setTimeout(r, 0));
    expect(runChatStream).toHaveBeenCalledTimes(1);
    expect(inputRef.current).toBe('');
    expect(pendingImageRef.current).toBeNull();

    releaseStream();
    await Promise.all([p1, p2]);
    expect(inFlight.size).toBe(0);
  });

  it('clears inputRef and pendingImageRef synchronously on researching queue path to prevent duplicate queued messages', async () => {
    const { ctx, inputRef, pendingImageRef, queuedRef } = makeSendCtx({
      researching: { 'proj-1': true },
      setInput: vi.fn(),
      setPendingImage: vi.fn(),
    });
    inputRef.current = 'Follow up while researching';
    pendingImageRef.current = 'data:image/png;base64,IMG';

    const inFlight = new Set<string>();
    await runSendMessage(ctx, inFlight);
    await runSendMessage(ctx, inFlight);

    expect(queuedRef.current['chat-1']).toHaveLength(1);
    expect(queuedRef.current['chat-1'][0].imageDataUrl).toBe('data:image/png;base64,IMG');
    expect(inputRef.current).toBe('');
    expect(pendingImageRef.current).toBeNull();
  });

  it('executes override command via runCommand without overwriting draft input and blocks rapid re-triggers', async () => {
    let resolveTeach!: (res: unknown) => void;
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        runtime: {
          sendMessage: (payload: Record<string, unknown>, cb?: (res: unknown) => void) => {
            if (payload.action === 'TEACH') resolveTeach = cb!;
            else cb?.({ success: true });
          },
          lastError: undefined,
        },
      },
    });

    const { ctx, inputRef } = makeSendCtx({ setInput: vi.fn() });
    inputRef.current = 'My unsent draft';

    const inFlight = new Set<string>();
    const p1 = runSendMessage(ctx, inFlight, '/teach');
    const p2 = runSendMessage(ctx, inFlight, '/teach');

    await new Promise((r) => setTimeout(r, 0));
    expect(inputRef.current).toBe('My unsent draft');
    expect(ctx.setInput).not.toHaveBeenCalled();

    resolveTeach({ success: true, title: 'Lesson 1', lessonNumber: 1, body: 'Body' });
    await Promise.all([p1, p2]);

    // Only one /teach turn was appended (1 user + 1 assistant)
    expect(ctx.setMessages).toHaveBeenCalledTimes(2);
    expect(inputRef.current).toBe('My unsent draft');
  });
});
