import { describe, it, expect, vi, beforeEach } from 'vitest';

const saveChatMessageMock = vi.fn();
const getChatHistoryMock = vi.fn();
const buildChatRequestMock = vi.fn();
const getProviderSettingsMock = vi.fn();
const chatWithCustomMock = vi.fn();
const chatWithCustomStreamMock = vi.fn();
const chatWithImagesMock = vi.fn();
const runCliChatMock = vi.fn();

vi.mock('../../lib/db', () => ({
  getChatHistory: (...a: unknown[]) => getChatHistoryMock(...a),
  saveChatMessage: (...a: unknown[]) => saveChatMessageMock(...a),
}));

vi.mock('../llm-client', () => ({
  getProviderSettings: (...a: unknown[]) => getProviderSettingsMock(...a),
  chatWithCustom: (...a: unknown[]) => chatWithCustomMock(...a),
  chatWithCustomStream: (...a: unknown[]) => chatWithCustomStreamMock(...a),
  chatWithImages: (...a: unknown[]) => chatWithImagesMock(...a),
}));

vi.mock('../deep-researcher', () => ({
  gatherWebSnippets: vi.fn(async () => ({ context: '', sources: [] })),
}));

vi.mock('../sw/media-utils', () => ({
  isChatWebFallbackEnabled: vi.fn(async () => false),
}));

vi.mock('../sw/page-context', () => ({
  getPageContext: vi.fn(async () => null),
}));

vi.mock('../sw/chat-request', () => ({
  buildChatRequest: (...a: unknown[]) => buildChatRequestMock(...a),
}));

vi.mock('../sw/cli-chat', () => ({
  runCliChat: (...a: unknown[]) => runCliChatMock(...a),
}));

import { attachChatStreamPort } from '../sw/chat-stream-port';

interface MockPortHarness {
  port: chrome.runtime.Port;
  posted: any[];
  sendToWorker: (msg: any) => Promise<void>;
  triggerDisconnect: () => void;
}

function createMockPort(disconnectOnDone: boolean): MockPortHarness {
  const posted: any[] = [];
  const messageListeners: Array<(m: any) => unknown> = [];
  const disconnectListeners: Array<() => void> = [];

  const triggerDisconnect = () => {
    for (const fn of disconnectListeners) fn();
  };

  const port = {
    name: 'chat-stream',
    postMessage: vi.fn((m: any) => {
      posted.push(m);
      if (disconnectOnDone && m?.type === 'DONE') {
        triggerDisconnect();
      }
    }),
    disconnect: vi.fn(triggerDisconnect),
    onMessage: { addListener: (fn: (m: any) => unknown) => messageListeners.push(fn) },
    onDisconnect: { addListener: (fn: () => void) => disconnectListeners.push(fn) },
  } as unknown as chrome.runtime.Port;

  const sendToWorker = async (msg: any) => {
    for (const fn of messageListeners) {
      await fn(msg);
    }
  };

  return { port, posted, sendToWorker, triggerDisconnect };
}

function installChromeMocks(storageData: Record<string, unknown> = {}) {
  const sendMessage = vi.fn(async () => ({}));
  (globalThis as any).chrome = {
    storage: {
      local: {
        get: vi.fn(async () => storageData),
      },
    },
    runtime: {
      sendMessage,
      getPlatformInfo: vi.fn(async () => ({ os: 'mac' })),
    },
  };
  return { sendMessage };
}

describe('chat-stream-port regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    saveChatMessageMock.mockResolvedValue('m1');
    getChatHistoryMock.mockResolvedValue([]);
    getProviderSettingsMock.mockResolvedValue({ model: 'gpt-4o', visionModel: '' });
    buildChatRequestMock.mockResolvedValue({
      systemPrompt: 'sys',
      formattedHistory: [],
      grounded: false,
      branch: 'citation',
    });
  });

  it('FILE-15-01: does not abort follow-up generation when client disconnects port upon receiving DONE', async () => {
    const { sendMessage } = installChromeMocks({ routeChatThroughCli: 'disabled' });
    const longAnswer = 'A detailed research answer explaining the architecture and trade-offs. '.repeat(6);
    chatWithCustomStreamMock.mockImplementation(async (_s: any, _h: any, _p: any, _sig: AbortSignal, onDelta: (t: string) => void) => {
      onDelta(longAnswer);
    });

    let followUpSignal: AbortSignal | undefined;
    let resolveFollowUp!: (v: string) => void;
    chatWithCustomMock.mockImplementation((_s: any, _h: any, _p: any, sig: AbortSignal) => {
      followUpSignal = sig;
      return new Promise<string>((r) => { resolveFollowUp = r; });
    });

    const harness = createMockPort(true);
    attachChatStreamPort(harness.port);

    await harness.sendToWorker({
      type: 'START',
      chatId: 'chat-1',
      projectId: 'proj-1',
      prompt: 'Explain the architecture',
    });

    expect(harness.posted.some((m) => m.type === 'DONE')).toBe(true);
    expect(chatWithCustomMock).toHaveBeenCalledTimes(1);
    expect(followUpSignal?.aborted).toBe(false);

    resolveFollowUp('1. How does caching work?\n2. What are the failure modes?');
    await new Promise<void>((r) => setTimeout(r, 10));

    expect(sendMessage).toHaveBeenCalledWith({
      action: 'CHAT_FOLLOWUPS',
      chatId: 'chat-1',
      items: ['How does caching work?', 'What are the failure modes?'],
    });
  });

  it('FILE-15-01: early port disconnect before DONE still aborts in-flight stream', async () => {
    installChromeMocks({ routeChatThroughCli: 'disabled' });
    let capturedSignal: AbortSignal | undefined;
    chatWithCustomStreamMock.mockImplementation(async (_s: any, _h: any, _p: any, sig: AbortSignal) => {
      capturedSignal = sig;
      await new Promise<void>((_res, rej) => {
        sig.addEventListener('abort', () => rej(new Error('Aborted')), { once: true });
      });
    });

    const harness = createMockPort(false);
    attachChatStreamPort(harness.port);

    const turnPromise = harness.sendToWorker({
      type: 'START',
      chatId: 'chat-2',
      projectId: 'proj-1',
      prompt: 'Long query',
    });

    await new Promise<void>((r) => setTimeout(r, 10));
    expect(capturedSignal?.aborted).toBe(false);
    harness.triggerDisconnect();
    await turnPromise;

    expect(capturedSignal?.aborted).toBe(true);
    expect(chatWithCustomMock).not.toHaveBeenCalled();
  });

  it('XC10-02: resolveCliRouting blocks cleartext remote localMcpCompanionUrl without probing /health', async () => {
    installChromeMocks({
      routeChatThroughCli: 'auto',
      localMcpCompanionUrl: 'http://evil.example/mcp',
    });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    chatWithCustomStreamMock.mockImplementation(async (_s: any, _h: any, _p: any, _sig: AbortSignal, onDelta: (t: string) => void) => {
      onDelta('Standard LLM answer.');
    });

    const harness = createMockPort(false);
    attachChatStreamPort(harness.port);

    await harness.sendToWorker({
      type: 'START',
      chatId: 'chat-3',
      projectId: 'proj-1',
      prompt: 'Hello',
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(runCliChatMock).not.toHaveBeenCalled();
    expect(chatWithCustomStreamMock).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });
});
