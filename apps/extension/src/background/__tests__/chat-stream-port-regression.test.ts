import { describe, it, expect, vi, beforeEach } from 'vitest';

const saveChatMessageMock = vi.fn();
const getChatHistoryMock = vi.fn();
const buildChatRequestMock = vi.fn();
const getProviderSettingsMock = vi.fn();
const chatWithCustomMock = vi.fn();
const chatWithCustomStreamMock = vi.fn();
const chatWithImagesMock = vi.fn();
const runCliChatMock = vi.fn();
const gatherWebSnippetsMock = vi.fn();
const isChatWebFallbackEnabledMock = vi.fn();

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
  gatherWebSnippets: (...a: unknown[]) => gatherWebSnippetsMock(...a),
}));

vi.mock('../sw/media-utils', () => ({
  isChatWebFallbackEnabled: (...a: unknown[]) => isChatWebFallbackEnabledMock(...a),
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
import { abortControllers, liveChatStreams } from '../sw/state';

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
    abortControllers.clear();
    liveChatStreams.clear();
    gatherWebSnippetsMock.mockResolvedValue({ context: '', sources: [] });
    isChatWebFallbackEnabledMock.mockResolvedValue(false);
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

  it('FILE-15-02: sanitizes NO_SOURCES_IN_WORKSPACE when followed by trailing text or emitted mid-stream', async () => {
    installChromeMocks({ routeChatThroughCli: 'disabled' });
    buildChatRequestMock.mockResolvedValue({
      systemPrompt: 'grounded sys',
      formattedHistory: [],
      grounded: true,
      branch: 'citation',
    });

    chatWithCustomStreamMock.mockImplementationOnce(async (_s: any, _h: any, _p: any, _sig: AbortSignal, onDelta: (t: string) => void) => {
      onDelta('NO_SOURCES_IN_WORKSPACE');
      onDelta(' — could not verify.');
    });

    const h1 = createMockPort(false);
    attachChatStreamPort(h1.port);
    await h1.sendToWorker({ type: 'START', chatId: 'chat-sent-1', projectId: 'proj-1', prompt: 'Q1', sourceMode: 'sources' });

    expect(JSON.stringify(h1.posted)).not.toContain('NO_SOURCES_IN_WORKSPACE');
    const done1 = h1.posted.find(m => m.type === 'DONE');
    expect(done1?.fullText).toBe('This information was not found in your sources. — could not verify.');

    // Mid-stream split sentinel after initial text has already been displayed
    chatWithCustomStreamMock.mockImplementationOnce(async (_s: any, _h: any, _p: any, _sig: AbortSignal, onDelta: (t: string) => void) => {
      onDelta('Checked notes: ');
      onDelta('NO_SOURCES_');
      onDelta('IN_WORKSPACE');
    });

    const h2 = createMockPort(false);
    attachChatStreamPort(h2.port);
    await h2.sendToWorker({ type: 'START', chatId: 'chat-sent-2', projectId: 'proj-1', prompt: 'Q2', sourceMode: 'sources' });

    const replace2 = h2.posted.find(m => m.type === 'REPLACE');
    expect(replace2?.text).toBe('Checked notes: This information was not found in your sources.');
    const done2 = h2.posted.find(m => m.type === 'DONE');
    expect(done2?.fullText).toBe('Checked notes: This information was not found in your sources.');
  });

  it('FILE-15-05: image turn history excludes role:system error messages and strips sources footers', async () => {
    installChromeMocks({ routeChatThroughCli: 'disabled' });
    getChatHistoryMock.mockResolvedValue([
      { role: 'user', text: 'First question' },
      { role: 'system', text: '⚠️ Upstream timeout' },
      { role: 'assistant', text: 'First answer\n\n---\n*Sources:* [Doc A](https://example.com/a)' },
      { role: 'system', text: '⚠️ Another error' },
      { role: 'user', text: 'Second question' },
    ]);

    let capturedHistory: Array<{ role: string; content: string }> = [];
    chatWithCustomStreamMock.mockImplementation(async (_s: any, hist: any[], _p: any, _sig: AbortSignal, onDelta: (t: string) => void) => {
      capturedHistory = hist;
      onDelta('I see a chart.');
    });

    const harness = createMockPort(false);
    attachChatStreamPort(harness.port);
    await harness.sendToWorker({
      type: 'START',
      chatId: 'chat-img',
      projectId: 'proj-1',
      prompt: 'What is in this screenshot?',
      imageDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
    });

    expect(capturedHistory.every(m => m.role === 'user' || m.role === 'assistant')).toBe(true);
    expect(capturedHistory).toHaveLength(3);
    expect(capturedHistory[1].content).not.toContain('Sources:');
  });

  it('FILE-15-03: aborting during tryRunCliTurn or word streaming aborts cleanly with *(stopped)* instead of DONE/fallback', async () => {
    installChromeMocks({ routeChatThroughCli: 'enabled', localMcpCompanionUrl: 'http://127.0.0.1:8787/mcp' });

    // Case A: abort while runCliChat is still awaiting companion — must pass signal to runCliChat
    let receivedCliSignal: AbortSignal | undefined;
    runCliChatMock.mockImplementationOnce((opts: { signal?: AbortSignal }) => {
      receivedCliSignal = opts.signal;
      return new Promise<string>(() => {});
    });
    const hA = createMockPort(false);
    attachChatStreamPort(hA.port);
    const turnA = hA.sendToWorker({ type: 'START', chatId: 'chat-cli-a', projectId: 'proj-1', prompt: 'Hello CLI' });
    await vi.waitFor(() => expect(runCliChatMock).toHaveBeenCalledTimes(1));
    expect(receivedCliSignal).toBeDefined();
    expect(receivedCliSignal?.aborted).toBe(false);
    hA.triggerDisconnect();
    await turnA;
    expect(receivedCliSignal?.aborted).toBe(true);
    expect(chatWithCustomStreamMock).not.toHaveBeenCalled();

    // Case B: abort mid word-streaming loop persists partial text with *(stopped)*
    runCliChatMock.mockResolvedValueOnce('one two three four five six seven eight nine ten');
    const hB = createMockPort(false);
    attachChatStreamPort(hB.port);
    const origPost = hB.port.postMessage as ReturnType<typeof vi.fn>;
    origPost.mockImplementation((m: any) => {
      hB.posted.push(m);
      if (m?.type === 'DELTA') hB.triggerDisconnect();
    });
    await hB.sendToWorker({ type: 'START', chatId: 'chat-cli-b', projectId: 'proj-1', prompt: 'Stream CLI' });

    const savedAssistant = saveChatMessageMock.mock.calls.find(
      ([m]) => m.chatId === 'chat-cli-b' && m.role === 'assistant'
    )?.[0];
    expect(savedAssistant?.text).toContain('*(stopped)*');
  });

  it('FILE-15-03: aborting during maybeEscalateRefusalToWeb routes to handleTurnError instead of normal DONE', async () => {
    installChromeMocks({ routeChatThroughCli: 'disabled' });
    isChatWebFallbackEnabledMock.mockResolvedValue(true);
    buildChatRequestMock.mockResolvedValue({
      systemPrompt: 'grounded sys',
      formattedHistory: [],
      grounded: true,
      branch: 'citation',
    });
    chatWithCustomStreamMock.mockImplementation(async (_s: any, _h: any, _p: any, _sig: AbortSignal, onDelta: (t: string) => void) => {
      onDelta('This information was not found in your sources.');
    });
    gatherWebSnippetsMock.mockImplementation((_q: string, opts: { signal: AbortSignal }) => (
      new Promise((_res, rej) => {
        opts.signal.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')), { once: true });
      })
    ));

    const harness = createMockPort(false);
    attachChatStreamPort(harness.port);
    const turn = harness.sendToWorker({ type: 'START', chatId: 'chat-esc', projectId: 'proj-1', prompt: 'Escalate me' });

    await vi.waitFor(() => expect(gatherWebSnippetsMock).toHaveBeenCalledTimes(1));
    harness.triggerDisconnect();
    await turn;

    const savedAssistant = saveChatMessageMock.mock.calls.find(
      ([m]) => m.chatId === 'chat-esc' && m.role === 'assistant'
    )?.[0];
    expect(savedAssistant?.text).toContain('*(stopped)*');
  });

  it('FILE-15-04: late finally of an earlier cancelled turn does not clobber a newer turn on the same chatId', async () => {
    const { sendMessage } = installChromeMocks({ routeChatThroughCli: 'disabled' });

    let releaseTurn1!: () => void;
    let releaseTurn2!: () => void;
    let callNum = 0;
    chatWithCustomStreamMock.mockImplementation(async (_s: any, _h: any, _p: any, _sig: AbortSignal, onDelta: (t: string) => void) => {
      callNum++;
      if (callNum === 1) {
        onDelta('Turn 1 partial');
        await new Promise<void>((r) => { releaseTurn1 = r; });
        throw new DOMException('Aborted', 'AbortError');
      }
      onDelta('Turn 2 active text');
      await new Promise<void>((r) => { releaseTurn2 = r; });
    });

    const p1 = createMockPort(false);
    const p2 = createMockPort(false);
    attachChatStreamPort(p1.port);
    attachChatStreamPort(p2.port);

    const t1 = p1.sendToWorker({ type: 'START', chatId: 'shared-chat', projectId: 'proj-1', prompt: 'Q1' });
    await vi.waitFor(() => expect(releaseTurn1).toBeDefined());

    // Simulate handleCancelTask: abort & delete from abortControllers BEFORE turn 1 finally runs
    abortControllers.get('shared-chat')?.abort();
    abortControllers.delete('shared-chat');

    // Start turn 2 on the same chatId while turn 1 is still winding down
    const t2 = p2.sendToWorker({ type: 'START', chatId: 'shared-chat', projectId: 'proj-1', prompt: 'Q2' });
    await vi.waitFor(() => expect(liveChatStreams.get('shared-chat')).toBe('Turn 2 active text'));

    sendMessage.mockClear();
    releaseTurn1();
    await t1;

    // Turn 1's finally MUST NOT delete Turn 2's liveChatStreams or broadcast generating: false
    expect(liveChatStreams.get('shared-chat')).toBe('Turn 2 active text');
    expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({
      action: 'CHAT_STATE', chatId: 'shared-chat', generating: false,
    }));

    releaseTurn2();
    await t2;

    expect(liveChatStreams.has('shared-chat')).toBe(false);
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      action: 'CHAT_STATE', chatId: 'shared-chat', generating: false,
    }));
  });

  it('FILE-15-04: starting a second turn on the same port aborts the prior unfinished controller', async () => {
    installChromeMocks({ routeChatThroughCli: 'disabled' });
    const signals: AbortSignal[] = [];
    let releaseFirst!: () => void;

    chatWithCustomStreamMock.mockImplementation(async (_s: any, _h: any, _p: any, sig: AbortSignal, onDelta: (t: string) => void) => {
      signals.push(sig);
      if (signals.length === 1) {
        await new Promise<void>((r) => {
          releaseFirst = r;
          sig.addEventListener('abort', () => r(), { once: true });
        });
        throw new DOMException('Aborted', 'AbortError');
      }
      onDelta('Second turn answer');
    });

    const harness = createMockPort(false);
    attachChatStreamPort(harness.port);

    const first = harness.sendToWorker({ type: 'START', chatId: 'chat-a', projectId: 'proj-1', prompt: 'First' });
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    expect(signals[0].aborted).toBe(false);

    const second = harness.sendToWorker({ type: 'START', chatId: 'chat-b', projectId: 'proj-1', prompt: 'Second' });
    await Promise.all([first, second]);

    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);
    expect(releaseFirst).toBeDefined();
  });

  it('XC-12-04: localizes chat.noSources disclosure notice for general-knowledge fallback using magpie-ui-language', async () => {
    buildChatRequestMock.mockResolvedValue({
      systemPrompt: 'general sys',
      formattedHistory: [],
      grounded: false,
      branch: 'general',
    });
    chatWithCustomStreamMock.mockImplementation(async (_s: any, _h: any, _p: any, _sig: AbortSignal, onDelta: (t: string) => void) => {
      onDelta('General answer.');
    });

    // English default
    installChromeMocks({ routeChatThroughCli: 'disabled' });
    const hEn = createMockPort(false);
    attachChatStreamPort(hEn.port);
    await hEn.sendToWorker({ type: 'START', chatId: 'chat-en', projectId: 'proj-1', prompt: 'Hi' });
    const doneEn = hEn.posted.find((m) => m.type === 'DONE');
    expect(doneEn?.fullText).toBe(
      '*No matching sources in this workspace — answering from general knowledge.*\n\nGeneral answer.'
    );

    // Finnish override persisted in chrome.storage.local
    installChromeMocks({ routeChatThroughCli: 'disabled', 'magpie-ui-language': 'fi' });
    const hFi = createMockPort(false);
    attachChatStreamPort(hFi.port);
    await hFi.sendToWorker({ type: 'START', chatId: 'chat-fi', projectId: 'proj-1', prompt: 'Hei' });
    const doneFi = hFi.posted.find((m) => m.type === 'DONE');
    expect(doneFi?.fullText).toBe(
      '*Työtilasta ei löytynyt vastausta — vastataan yleistiedolla.*\n\nGeneral answer.'
    );
  });
});
