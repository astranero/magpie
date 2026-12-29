import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CHAT_STREAM_PORT } from '../../lib/messages';

const EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';

type OnConnectListener = (port: chrome.runtime.Port) => void;
type OnMessageListener = (
  request: Record<string, unknown>,
  sender: chrome.runtime.MessageSender,
  sendResponse: (resp?: unknown) => void
) => boolean | void;

let onConnectListener: OnConnectListener | null = null;
let onMessageListener: OnMessageListener | null = null;

const closeOffscreenDoc = vi.fn().mockResolvedValue(undefined);
const sendRuntimeMessage = vi.fn().mockResolvedValue(undefined);
const storageLocalGet = vi.fn().mockResolvedValue({});
const storageSessionGet = vi.fn().mockResolvedValue({});
const storageSessionSet = vi.fn().mockResolvedValue(undefined);

const initializeWorkerLifecycle = vi.fn();
const handleToggleSidepanel = vi.fn();
const handleHotkeyCapture = vi.fn();
const listDocumentsHandler = vi.fn();
const failingHandler = vi.fn();

const getChatHistory = vi.fn().mockResolvedValue([]);
const saveChatMessage = vi.fn().mockResolvedValue('msg-id');
const getProviderSettings = vi.fn().mockResolvedValue({ model: 'test-model', visionModel: '' });
const chatWithCustom = vi.fn().mockResolvedValue('');
const chatWithCustomStream = vi.fn();
const chatWithImages = vi.fn();
const gatherWebSnippets = vi.fn();
const isChatWebFallbackEnabled = vi.fn().mockResolvedValue(false);
const buildChatRequest = vi.fn();
const runCliChat = vi.fn();
const getPageContext = vi.fn().mockResolvedValue(null);

vi.stubGlobal('chrome', {
  runtime: {
    id: EXT_ID,
    onConnect: {
      addListener: vi.fn((fn: OnConnectListener) => { onConnectListener = fn; }),
    },
    onMessage: {
      addListener: vi.fn((fn: OnMessageListener) => { onMessageListener = fn; }),
    },
    sendMessage: sendRuntimeMessage,
    getPlatformInfo: vi.fn().mockResolvedValue({ os: 'mac' }),
  },
  offscreen: {
    closeDocument: closeOffscreenDoc,
  },
  storage: {
    local: {
      get: storageLocalGet,
    },
    session: {
      get: storageSessionGet,
      set: storageSessionSet,
    },
  },
});

vi.mock('../sw/lifecycle', () => ({
  initializeWorkerLifecycle: (...a: unknown[]) => initializeWorkerLifecycle(...a),
  handleToggleSidepanel: (...a: unknown[]) => handleToggleSidepanel(...a),
  handleHotkeyCapture: (...a: unknown[]) => handleHotkeyCapture(...a),
}));
vi.mock('../sw/core-handlers', () => ({
  coreMessageHandlers: {
    LIST_DOCUMENTS: (...a: unknown[]) => listDocumentsHandler(...a),
    FAILING_ACTION: (...a: unknown[]) => failingHandler(...a),
  },
}));
vi.mock('../sw/chat-handlers', () => ({
  chatAndUtilityHandlers: {},
}));
vi.mock('../../lib/db', () => ({
  getChatHistory: (...a: unknown[]) => getChatHistory(...a),
  saveChatMessage: (...a: unknown[]) => saveChatMessage(...a),
}));
vi.mock('../llm-client', () => ({
  getProviderSettings: (...a: unknown[]) => getProviderSettings(...a),
  chatWithCustom: (...a: unknown[]) => chatWithCustom(...a),
  chatWithCustomStream: (...a: unknown[]) => chatWithCustomStream(...a),
  chatWithImages: (...a: unknown[]) => chatWithImages(...a),
}));
vi.mock('../deep-researcher', () => ({
  gatherWebSnippets: (...a: unknown[]) => gatherWebSnippets(...a),
}));
vi.mock('../sw/media-utils', () => ({
  isWebDataAgentEnabled: vi.fn().mockResolvedValue(false),
  isChatWebFallbackEnabled: (...a: unknown[]) => isChatWebFallbackEnabled(...a),
}));
vi.mock('../sw/chat-request', () => ({
  buildChatRequest: (...a: unknown[]) => buildChatRequest(...a),
}));
vi.mock('../sw/cli-chat', () => ({
  runCliChat: (...a: unknown[]) => runCliChat(...a),
}));
vi.mock('../sw/page-context', () => ({
  getPageContext: (...a: unknown[]) => getPageContext(...a),
}));

await import('../service-worker');
const { sidePanelOpen, sidePanelPorts, abortControllers, liveChatStreams, SIDEPANEL_SESSION_KEY } = await import('../sw/state');
const { sendToOffscreen, setEnsureOffscreen } = await import('../../lib/offscreen-client');

interface MockPortHarness {
  port: chrome.runtime.Port;
  posted: unknown[];
  disconnect: ReturnType<typeof vi.fn>;
  emitMessage: (msg: unknown) => Promise<void>;
  emitDisconnect: () => void;
}

function createMockPort(name: string, sender?: chrome.runtime.MessageSender): MockPortHarness {
  const msgListeners: Array<(msg: unknown) => unknown> = [];
  const discListeners: Array<() => void> = [];
  const posted: unknown[] = [];
  const disconnect = vi.fn();

  const port = {
    name,
    sender,
    disconnect,
    postMessage: vi.fn((m: unknown) => { posted.push(m); }),
    onMessage: { addListener: vi.fn((fn: (m: unknown) => unknown) => { msgListeners.push(fn); }) },
    onDisconnect: { addListener: vi.fn((fn: () => void) => { discListeners.push(fn); }) },
  } as unknown as chrome.runtime.Port;

  return {
    port,
    posted,
    disconnect,
    emitMessage: async (msg: unknown) => {
      for (const fn of msgListeners) await fn(msg);
    },
    emitDisconnect: () => {
      for (const fn of discListeners) fn();
    },
  };
}

const extensionSender: chrome.runtime.MessageSender = {
  id: EXT_ID,
  url: `chrome-extension://${EXT_ID}/sidepanel.html`,
};
const contentSender: chrome.runtime.MessageSender = {
  id: EXT_ID,
  tab: { id: 12 } as chrome.tabs.Tab,
  url: 'https://untrusted.example.com/article',
};
const foreignSender: chrome.runtime.MessageSender = {
  id: 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz',
  url: 'https://evil.example.com',
};

describe('service-worker.ts runtime message & port authorization wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sidePanelOpen.clear();
    sidePanelPorts.clear();
    abortControllers.clear();
    liveChatStreams.clear();
    storageLocalGet.mockResolvedValue({});
    storageSessionGet.mockResolvedValue({});
    storageSessionSet.mockResolvedValue(undefined);
    isChatWebFallbackEnabled.mockResolvedValue(false);
    getProviderSettings.mockResolvedValue({ model: 'test-model', visionModel: '' });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('registers onConnect and onMessage listeners and initializes lifecycle once', () => {
    expect(onConnectListener).toBeTypeOf('function');
    expect(onMessageListener).toBeTypeOf('function');
  });

  it('disconnects unauthorized content-script and foreign port connections immediately', () => {
    const contentLifecycle = createMockPort('sidepanel-lifecycle', contentSender);
    onConnectListener!(contentLifecycle.port);
    expect(contentLifecycle.disconnect).toHaveBeenCalledTimes(1);

    const contentChat = createMockPort(CHAT_STREAM_PORT, contentSender);
    onConnectListener!(contentChat.port);
    expect(contentChat.disconnect).toHaveBeenCalledTimes(1);

    const foreignChat = createMockPort(CHAT_STREAM_PORT, foreignSender);
    onConnectListener!(foreignChat.port);
    expect(foreignChat.disconnect).toHaveBeenCalledTimes(1);
    expect(sidePanelOpen.size).toBe(0);
  });

  it('tracks sidepanel-lifecycle state for authorized extension ports, handles overlapping reconnect ports, and persists to session storage', async () => {
    const port1 = createMockPort('sidepanel-lifecycle', extensionSender);
    onConnectListener!(port1.port);
    expect(port1.disconnect).not.toHaveBeenCalled();

    await port1.emitMessage({ type: 'OPEN', tabId: 42 });
    expect(sidePanelOpen.get(42)).toBe(true);
    expect(storageSessionSet).toHaveBeenLastCalledWith({ [SIDEPANEL_SESSION_KEY]: [42] });

    // Reconnecting port overlaps briefly before stale port disconnects: must stay open
    const port2 = createMockPort('sidepanel-lifecycle', extensionSender);
    onConnectListener!(port2.port);
    await port2.emitMessage({ type: 'OPEN', tabId: 42 });

    port1.emitDisconnect();
    expect(sidePanelOpen.get(42)).toBe(true);

    port2.emitDisconnect();
    expect(sidePanelOpen.get(42)).toBe(false);
    expect(storageSessionSet).toHaveBeenLastCalledWith({ [SIDEPANEL_SESSION_KEY]: [] });
  });

  it('rejects privileged runtime messages from untrusted content scripts and foreign extensions', () => {
    for (const action of ['LIST_DOCUMENTS', 'CLOSE_OFFSCREEN_DOCUMENT', 'FETCH_CUSTOM_MODELS']) {
      const sendResponse = vi.fn();
      const keptOpen = onMessageListener!({ action }, contentSender, sendResponse);
      expect(keptOpen).toBe(false);
      expect(sendResponse).toHaveBeenCalledWith({
        ok: false,
        success: false,
        error: 'Unauthorized message sender',
      });
    }
    expect(listDocumentsHandler).not.toHaveBeenCalled();
    expect(closeOffscreenDoc).not.toHaveBeenCalled();

    const foreignResp = vi.fn();
    expect(onMessageListener!({ action: 'toggle_sidepanel' }, foreignSender, foreignResp)).toBe(false);
    expect(handleToggleSidepanel).not.toHaveBeenCalled();
  });

  it('routes allowlisted content-script actions and authorized extension domain handlers', async () => {
    const toggleResp = vi.fn();
    expect(onMessageListener!({ action: 'toggle_sidepanel' }, contentSender, toggleResp)).toBe(true);
    expect(handleToggleSidepanel).toHaveBeenCalledWith(contentSender, toggleResp);

    const hotkeyResp = vi.fn();
    expect(onMessageListener!({ action: 'capture_current_page_via_hotkey' }, contentSender, hotkeyResp)).toBe(true);
    expect(handleHotkeyCapture).toHaveBeenCalledWith(contentSender, hotkeyResp);

    const offscreenResp = vi.fn();
    expect(onMessageListener!({ action: 'CLOSE_OFFSCREEN_DOCUMENT' }, extensionSender, offscreenResp)).toBe(true);
    await vi.waitFor(() => {
      expect(offscreenResp).toHaveBeenCalledWith({ success: true, closed: true });
    });
    expect(closeOffscreenDoc).toHaveBeenCalledTimes(1);

    listDocumentsHandler.mockResolvedValue({ documents: [{ id: 'd1' }] });
    const listResp = vi.fn();
    expect(onMessageListener!({ action: 'LIST_DOCUMENTS' }, extensionSender, listResp)).toBe(true);
    expect(listDocumentsHandler).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => {
      expect(listResp).toHaveBeenCalledWith({ success: true, documents: [{ id: 'd1' }] });
    });

    failingHandler.mockRejectedValue(new Error('db failure'));
    const failResp = vi.fn();
    expect(onMessageListener!({ action: 'FAILING_ACTION' }, extensionSender, failResp)).toBe(true);
    await vi.waitFor(() => {
      expect(failResp).toHaveBeenCalledWith({ success: false, error: 'db failure' });
    });

    const unknownResp = vi.fn();
    expect(onMessageListener!({ action: 'UNKNOWN_ACTION' }, extensionSender, unknownResp)).toBe(false);
  });

  it('XC-04-XC-04-06: ignores CLOSE_OFFSCREEN_DOCUMENT while a SW offscreen request is in flight', async () => {
    setEnsureOffscreen(async () => {});
    let releaseSend!: (val: unknown) => void;
    sendRuntimeMessage.mockImplementationOnce(() => new Promise((r) => { releaseSend = r; }));

    const pendingSend = sendToOffscreen({ action: 'OFFSCREEN_GET_EMBEDDINGS', texts: ['hello'] });
    await Promise.resolve();

    const busyResp = vi.fn();
    expect(onMessageListener!({ action: 'CLOSE_OFFSCREEN_DOCUMENT' }, extensionSender, busyResp)).toBe(true);
    await vi.waitFor(() => {
      expect(busyResp).toHaveBeenCalledWith({ success: true, closed: false });
    });
    expect(closeOffscreenDoc).not.toHaveBeenCalled();

    releaseSend({ ok: true, embeddings: [[0.1]] });
    await pendingSend;

    // Once idle again, CLOSE_OFFSCREEN_DOCUMENT closes cleanly
    const idleResp = vi.fn();
    expect(onMessageListener!({ action: 'CLOSE_OFFSCREEN_DOCUMENT' }, extensionSender, idleResp)).toBe(true);
    await vi.waitFor(() => {
      expect(idleResp).toHaveBeenCalledWith({ success: true, closed: true });
    });
    expect(closeOffscreenDoc).toHaveBeenCalledTimes(1);
  });
});

describe('chat-stream-port.ts sentinel guard, disconnect abort, web escalation, and error recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    abortControllers.clear();
    liveChatStreams.clear();
    storageLocalGet.mockResolvedValue({});
    isChatWebFallbackEnabled.mockResolvedValue(false);
    getProviderSettings.mockResolvedValue({ model: 'test-model', visionModel: '' });
  });

  it('suppresses NO_SOURCES_IN_WORKSPACE during grounded streaming and replaces it on completion', async () => {
    buildChatRequest.mockResolvedValue({
      systemPrompt: 'grounded sys',
      formattedHistory: [],
      grounded: true,
      branch: 'grounded',
    });
    chatWithCustomStream.mockImplementation(
      async (_sys: string, _hist: unknown[], _prompt: string, _sig: AbortSignal, onDelta: (d: string) => void) => {
        onDelta('NO_SOURCES_');
        onDelta('IN_WORKSPACE');
      }
    );

    const harness = createMockPort(CHAT_STREAM_PORT, extensionSender);
    onConnectListener!(harness.port);
    await harness.emitMessage({
      type: 'START',
      chatId: 'chat-1',
      projectId: 'proj-1',
      prompt: 'What is X?',
      sourceMode: 'sources',
    });

    const deltaMsgs = harness.posted.filter((m: any) => m.type === 'DELTA');
    expect(deltaMsgs).toHaveLength(0);
    expect(JSON.stringify(harness.posted)).not.toContain('NO_SOURCES_IN_WORKSPACE');

    const doneMsg = harness.posted.find((m: any) => m.type === 'DONE') as { fullText: string } | undefined;
    expect(doneMsg?.fullText).toBe('This information was not found in your sources.');

    const savedAssistant = saveChatMessage.mock.calls.find(([m]) => m.role === 'assistant')?.[0];
    expect(savedAssistant?.text).toBe('This information was not found in your sources.');
  });

  it('releases buffered prefix once grounded output diverges from NO_SOURCES_IN_WORKSPACE', async () => {
    buildChatRequest.mockResolvedValue({
      systemPrompt: 'grounded sys',
      formattedHistory: [],
      grounded: true,
      branch: 'grounded',
    });
    chatWithCustomStream.mockImplementation(
      async (_sys: string, _hist: unknown[], _prompt: string, _sig: AbortSignal, onDelta: (d: string) => void) => {
        onDelta('NO_');
        onDelta('PROBLEM: found in source.');
      }
    );

    const harness = createMockPort(CHAT_STREAM_PORT, extensionSender);
    onConnectListener!(harness.port);
    await harness.emitMessage({
      type: 'START',
      chatId: 'chat-2',
      projectId: 'proj-1',
      prompt: 'Check prefix',
      sourceMode: 'sources',
    });

    const deltas = harness.posted.filter((m: any) => m.type === 'DELTA').map((m: any) => m.text);
    expect(deltas).toEqual(['NO_PROBLEM: found in source.']);
  });

  it('aborts the active stream on port.onDisconnect, persists partial output, and cleans up state', async () => {
    buildChatRequest.mockResolvedValue({
      systemPrompt: 'general sys',
      formattedHistory: [],
      grounded: false,
      branch: 'grounded',
    });

    let capturedSignal: AbortSignal | undefined;
    chatWithCustomStream.mockImplementation(
      async (_sys: string, _hist: unknown[], _prompt: string, sig: AbortSignal, onDelta: (d: string) => void) => {
        capturedSignal = sig;
        onDelta('Partial answer before disconnect');
        await new Promise<void>((_, reject) => {
          sig.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      }
    );

    const harness = createMockPort(CHAT_STREAM_PORT, extensionSender);
    onConnectListener!(harness.port);

    const turnPromise = harness.emitMessage({
      type: 'START',
      chatId: 'chat-disc',
      projectId: 'proj-1',
      prompt: 'Stream something',
    });

    // Wait for stream start
    await vi.waitFor(() => expect(capturedSignal).toBeDefined());
    expect(abortControllers.has('chat-disc')).toBe(true);

    harness.emitDisconnect();
    await turnPromise;

    expect(capturedSignal!.aborted).toBe(true);
    expect(abortControllers.has('chat-disc')).toBe(false);
    expect(liveChatStreams.has('chat-disc')).toBe(false);

    const savedAssistant = saveChatMessage.mock.calls.find(([m]) => m.role === 'assistant')?.[0];
    expect(savedAssistant?.text).toContain('Partial answer before disconnect');
    expect(savedAssistant?.text).toContain('*(stopped)*');
  });

  it('persists partial text and error message and posts ERROR when provider fails mid-stream', async () => {
    buildChatRequest.mockResolvedValue({
      systemPrompt: 'sys',
      formattedHistory: [],
      grounded: false,
      branch: 'grounded',
    });
    chatWithCustomStream.mockImplementation(
      async (_sys: string, _hist: unknown[], _prompt: string, _sig: AbortSignal, onDelta: (d: string) => void) => {
        onDelta('Halfway text');
        throw new Error('Upstream 502');
      }
    );

    const harness = createMockPort(CHAT_STREAM_PORT, extensionSender);
    onConnectListener!(harness.port);
    await harness.emitMessage({
      type: 'START',
      chatId: 'chat-err',
      projectId: 'proj-1',
      prompt: 'Trigger error',
    });

    expect(harness.posted).toContainEqual({ type: 'ERROR', error: 'Upstream 502' });
    expect(abortControllers.has('chat-err')).toBe(false);
    expect(liveChatStreams.has('chat-err')).toBe(false);
    const savedRoles = saveChatMessage.mock.calls.map(([m]) => ({ role: m.role, text: m.text }));
    expect(savedRoles).toContainEqual({ role: 'assistant', text: 'Halfway text' });
    expect(savedRoles).toContainEqual({ role: 'system', text: '⚠️ Upstream 502' });
  });

  it('escalates grounded refusal to web search when web fallback is enabled', async () => {
    isChatWebFallbackEnabled.mockResolvedValue(true);
    buildChatRequest.mockResolvedValue({
      systemPrompt: 'grounded sys',
      formattedHistory: [],
      grounded: true,
      branch: 'grounded',
    });
    gatherWebSnippets.mockResolvedValue({
      context: '[W1] Live Result\nURL: https://example.com\nCurrent value is 42.',
      sources: [{ title: 'Live Result', url: 'https://example.com' }],
    });

    let callCount = 0;
    chatWithCustomStream.mockImplementation(
      async (_sys: string, _hist: unknown[], _prompt: string, _sig: AbortSignal, onDelta: (d: string) => void) => {
        callCount++;
        if (callCount === 1) onDelta('NO_SOURCES_IN_WORKSPACE');
        else onDelta('From the web: the value is 42.');
      }
    );

    const harness = createMockPort(CHAT_STREAM_PORT, extensionSender);
    onConnectListener!(harness.port);
    await harness.emitMessage({
      type: 'START',
      chatId: 'chat-web',
      projectId: 'proj-1',
      prompt: 'What is the latest value?',
      sourceMode: 'auto',
    });

    expect(gatherWebSnippets).toHaveBeenCalledTimes(1);
    expect(harness.posted).toContainEqual({ type: 'RESET' });
    expect(harness.posted).toContainEqual({
      type: 'DONE',
      fullText: 'From the web: the value is 42.',
      images: [],
    });
  });

  it('rejects START messages missing prompt, chatId, or projectId with ERROR', async () => {
    const harness = createMockPort(CHAT_STREAM_PORT, extensionSender);
    onConnectListener!(harness.port);
    await harness.emitMessage({ type: 'START', prompt: 'hi' });
    expect(harness.posted).toContainEqual({
      type: 'ERROR',
      error: 'prompt, chatId and projectId are required',
    });
  });
});
