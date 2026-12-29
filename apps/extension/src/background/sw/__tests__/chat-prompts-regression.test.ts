import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  getProviderSettings: vi.fn(),
  buildProviderHeaders: vi.fn(),
  chatWithCustom: vi.fn(),
  classificationModel: vi.fn(),
}));

vi.mock('../../llm-client', () => ({
  getProviderSettings: mocks.getProviderSettings,
  buildProviderHeaders: mocks.buildProviderHeaders,
  chatWithCustom: mocks.chatWithCustom,
}));

vi.mock('../media-utils', () => ({
  classificationModel: mocks.classificationModel,
}));

import { resolveQuestionIntent, expandQuery } from '../chat-prompts';
import { INTENT_LLM_TIMEOUT_MS } from '../state';

describe('chat-prompts abort & timeout regressions (FILE-79-FILE-79-1, FILE-79-FILE-79-2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.classificationModel.mockResolvedValue('fast-model');
    mocks.getProviderSettings.mockResolvedValue({
      apiKey: 'test-key',
      endpoint: 'https://api.example.com/v1/chat/completions',
      model: 'gpt-4o-mini',
      isCopilot: false,
    });
    mocks.buildProviderHeaders.mockReturnValue({ 'Content-Type': 'application/json' });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('FILE-79-1: resolveQuestionIntent rethrows AbortError when cancelled while chatWithCustom is in flight', async () => {
    const controller = new AbortController();
    mocks.chatWithCustom.mockImplementation((_s: string, _h: unknown[], _u: string, sig: AbortSignal) => (
      new Promise<string>((_res, rej) => {
        sig.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')), { once: true });
      })
    ));

    const history = [
      { role: 'user', content: 'Tell me about Magpie skills' },
      { role: 'assistant', content: 'Magpie skills are reusable prompts.' },
    ];
    const promise = resolveQuestionIntent('how do I use it?', history, 'Skills Guide', controller.signal);

    await vi.waitFor(() => expect(mocks.chatWithCustom).toHaveBeenCalledTimes(1));
    controller.abort();

    await expect(promise).rejects.toThrow(/Aborted/);
  });

  it('FILE-79-1: resolveQuestionIntent still falls back to raw prompt on non-abort LLM errors', async () => {
    mocks.chatWithCustom.mockRejectedValue(new Error('HTTP 503'));
    const history = [
      { role: 'user', content: 'Tell me about Magpie skills' },
      { role: 'assistant', content: 'Magpie skills are reusable prompts.' },
    ];

    const out = await resolveQuestionIntent('how do I use it?', history, 'Skills Guide', new AbortController().signal);
    expect(out).toBe('how do I use it?');
  });

  it('FILE-79-2: expandQuery times out via deadlineSignal after INTENT_LLM_TIMEOUT_MS instead of hanging indefinitely', async () => {
    vi.useFakeTimers();
    let fetchSignal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
      fetchSignal = init?.signal ?? undefined;
      return new Promise<Response>((_res, rej) => {
        fetchSignal?.addEventListener('abort', () => rej(new DOMException('Timed out', 'AbortError')), { once: true });
      });
    }));

    const callerController = new AbortController();
    const promise = expandQuery('retrieval augmented generation', callerController.signal);
    const settled = promise.then(
      () => 'resolved',
      (e) => (e instanceof Error ? e.name : String(e))
    );

    await vi.advanceTimersByTimeAsync(INTENT_LLM_TIMEOUT_MS + 50);

    expect(fetchSignal).toBeDefined();
    expect(fetchSignal).not.toBe(callerController.signal);
    expect(fetchSignal?.aborted).toBe(true);
    expect(callerController.signal.aborted).toBe(false);
    expect(await settled).toBe('AbortError');
  });

  it('FILE-79-2: expandQuery propagates caller AbortSignal cancellation immediately', async () => {
    let fetchSignal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
      fetchSignal = init?.signal ?? undefined;
      return new Promise<Response>((_res, rej) => {
        fetchSignal?.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')), { once: true });
      });
    }));

    const callerController = new AbortController();
    const promise = expandQuery('retrieval augmented generation', callerController.signal);

    await vi.waitFor(() => expect(fetchSignal).toBeDefined());
    callerController.abort();

    await expect(promise).rejects.toThrow(/Aborted/);
  });
});
