// ─────────────────────────────────────────────
// Pure & streaming helpers for llm-client.ts
// ─────────────────────────────────────────────

import { BUILTIN_GEMINI_SENTINEL } from '../lib/provider-detect';
import { isAllowedProviderUrl } from '../lib/settings';
import { getValidCopilotToken, COPILOT_API_URL } from '../lib/copilot-auth';
import { createThinkSplitter, reasoningFromDelta } from '../lib/reasoning-stream';

export type UserContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

/** Validate provider URL and normalize to a `/chat/completions` endpoint. */
export function resolveChatEndpoint(customUrl: unknown): string {
  if (customUrl === BUILTIN_GEMINI_SENTINEL) {
    throw new Error('Built-in Gemini removed. Configure an OpenAI-compatible API endpoint in Settings.');
  }
  const trimmed = typeof customUrl === 'string' ? customUrl.trim() : '';
  const rawUrl = trimmed && isAllowedProviderUrl(trimmed) ? trimmed : '';
  const effectiveUrl = rawUrl || (trimmed === COPILOT_API_URL ? COPILOT_API_URL : '');
  if (!effectiveUrl) return '';
  const base = effectiveUrl.replace(/\/+$/, '');
  return /\/chat\/completions$/i.test(base) ? base : `${base}/chat/completions`;
}

/** Validate provider URL (HTTPS or loopback HTTP) and normalize to a `/models` endpoint. */
export function resolveModelsEndpoint(customUrl: unknown): string {
  if (customUrl === BUILTIN_GEMINI_SENTINEL) {
    throw new Error('Built-in Gemini removed. Configure an OpenAI-compatible API endpoint in Settings.');
  }
  if (!customUrl || (typeof customUrl === 'string' && !customUrl.trim())) {
    throw new Error('Missing Custom Base URL');
  }
  if (typeof customUrl !== 'string') {
    throw new Error('Provider URL must use https:// (or http:// for localhost).');
  }
  const trimmed = customUrl.trim();
  if (!isAllowedProviderUrl(trimmed) && trimmed !== COPILOT_API_URL) {
    throw new Error('Provider URL must use https:// (or http:// for localhost).');
  }
  const normalized = trimmed.replace(/\/+$/, '').replace(/\/chat\/completions$/i, '');
  return /\/models$/i.test(normalized) ? normalized : `${normalized}/models`;
}

/** Resolve plain API key or exchange GitHub Copilot SSO sentinel for a session token. */
export async function resolveApiKey(rawKey: unknown): Promise<{ apiKey: string; isCopilot: boolean }> {
  const apiKey = (rawKey as string) || '';
  if (apiKey !== '__copilot_sso__') return { apiKey, isCopilot: false };
  try {
    return { apiKey: await getValidCopilotToken(), isCopilot: true };
  } catch (e: any) {
    throw new Error(`Copilot SSO: ${e.message || 'token refresh failed'} — sign in again in Settings.`);
  }
}

const GENERIC_ERROR_RE = /provider returned error|internal error|unknown/i;

function extractErrorMessage(errObj: any, fallback: string): string {
  const msg = typeof errObj?.message === 'string' ? errObj.message.trim() : '';
  const raw = typeof errObj?.metadata?.raw === 'string' ? errObj.metadata.raw.trim() : '';
  if (raw && (!msg || GENERIC_ERROR_RE.test(msg))) return raw;
  return msg || raw || fallback;
}

function extractRetryAfter(errObj: any, parsed: any): number | undefined {
  const ra = errObj?.metadata?.retry_after_seconds ?? parsed?.retry_after_seconds;
  return typeof ra === 'number' && ra > 0 ? ra : undefined;
}

/** Parse a JSON provider error payload into a concise detail message and optional retry hint. */
export function parseProviderErrorPayload(rawDetail: string): { detail: string; retryAfter?: number } {
  try {
    const parsed = JSON.parse(rawDetail);
    const errObj = parsed?.error ?? parsed;
    return {
      detail: extractErrorMessage(errObj, rawDetail),
      retryAfter: extractRetryAfter(errObj, parsed),
    };
  } catch {
    return { detail: rawDetail };
  }
}

const STATUS_LABELS: Record<number, string> = {
  401: 'Provider rejected the API key (401)',
  402: 'Provider needs credits (402)',
  429: 'Provider rate-limited the request (429)',
};

export function providerStatusLabel(status: number): string {
  if (STATUS_LABELS[status]) return STATUS_LABELS[status];
  return status >= 500 ? `Provider is having trouble (${status})` : `Provider error ${status}`;
}

export function providerRetrySuffix(status: number, retryAfter?: number): string {
  if (retryAfter) return ` Retry in ~${Math.ceil(retryAfter)}s.`;
  return status === 429 ? ' Wait a moment and retry, or add your own API key in Settings.' : '';
}

export interface CoalescedEmitter {
  push: (delta: string) => void;
  flush: () => void;
  cancel: () => void;
}

/** Coalesce streaming deltas by time window or char threshold to reduce IPC/render pressure. */
export function createCoalescedEmitter(
  emit: ((chunk: string) => void) | undefined,
  flushMs = 40,
  flushChars = 128,
): CoalescedEmitter {
  let buf = '';
  let timer: ReturnType<typeof setTimeout> | null = null;
  const clearTimer = () => {
    if (timer) { clearTimeout(timer); timer = null; }
  };
  const cancel = () => {
    clearTimer();
    buf = '';
  };
  const flush = () => {
    clearTimer();
    if (!buf) return;
    const chunk = buf;
    buf = '';
    emit?.(chunk);
  };
  const push = (delta: string) => {
    if (!emit || !delta) return;
    buf += delta;
    if (buf.length >= flushChars) flush();
    else if (!timer) timer = setTimeout(flush, flushMs);
  };
  return { push, flush, cancel };
}

export interface StreamSink {
  onContent: (raw: string) => void;
  onReasoning: (delta: string) => void;
  emitReasoningRaw: (delta: string) => void;
  flushAll: () => void;
}

/** Separate answer and reasoning coalescing channels plus inline `<think>` splitting. */
export function createStreamSink(
  onDeltaRaw: (delta: string) => void,
  onReasoningRaw: ((delta: string) => void) | undefined,
  signal: AbortSignal,
): StreamSink {
  const answerEmitter = createCoalescedEmitter(onDeltaRaw);
  const reasonEmitter = createCoalescedEmitter(onReasoningRaw);
  const think = createThinkSplitter();

  signal.addEventListener('abort', () => {
    answerEmitter.cancel();
    reasonEmitter.cancel();
  }, { once: true });

  const route = ({ answer, reasoning }: { answer: string; reasoning: string }) => {
    if (signal.aborted) return;
    if (reasoning) reasonEmitter.push(reasoning);
    if (answer) answerEmitter.push(answer);
  };

  return {
    onContent: (raw: string) => { if (!signal.aborted) route(think.push(raw)); },
    onReasoning: (delta: string) => { if (!signal.aborted) reasonEmitter.push(delta); },
    emitReasoningRaw: (delta: string) => { if (!signal.aborted && delta) onReasoningRaw?.(delta); },
    flushAll: () => {
      if (signal.aborted) {
        answerEmitter.cancel();
        reasonEmitter.cancel();
        return;
      }
      route(think.flush());
      answerEmitter.flush();
      reasonEmitter.flush();
    },
  };
}

function hasProviderError(parsed: unknown): parsed is { error: unknown } {
  return Boolean(parsed && typeof parsed === 'object' && 'error' in parsed && (parsed as any).error);
}

function formatStreamError(parsed: { error: unknown }): Error {
  const errObj = parsed.error as any;
  const fallback = typeof errObj === 'string' ? errObj : JSON.stringify(errObj);
  const detail = extractErrorMessage(errObj, fallback).replace(/\s+/g, ' ').slice(0, 280);
  const retryAfter = extractRetryAfter(errObj, parsed);
  const code = typeof errObj?.code === 'number' && Number.isFinite(errObj.code) ? errObj.code : 0;
  const prefix = code >= 400 ? providerStatusLabel(code) : 'Provider stream error';
  const suffix = code >= 400
    ? providerRetrySuffix(code, retryAfter)
    : (retryAfter ? ` Retry in ~${Math.ceil(retryAfter)}s.` : '');
  return new Error(`${prefix}: ${detail}${suffix}`);
}

/** Process a single SSE `data:` line; returns true when `[DONE]` is received. */
export function processSseLine(line: string, sink: StreamSink): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith('data:')) return false;
  const payload = trimmed.slice(5).trim();
  if (payload === '[DONE]') return true;
  let json: any;
  try {
    json = JSON.parse(payload);
  } catch {
    // Incomplete JSON split across reads — skip rather than crash.
    return false;
  }
  if (hasProviderError(json)) {
    throw formatStreamError(json);
  }
  const choice = json?.choices?.[0];
  const reason = reasoningFromDelta(choice?.delta) || reasoningFromDelta(choice?.message);
  if (reason) sink.onReasoning(reason);
  const delta = choice?.delta?.content ?? choice?.message?.content ?? '';
  if (delta) sink.onContent(delta);
  return false;
}

/** Drain a `text/event-stream` response body into a StreamSink, always flushing on exit. */
export async function consumeSseStream(
  body: ReadableStream<Uint8Array>,
  sink: StreamSink,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let streamDone = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        streamDone = true;
        buffer += decoder.decode();
        if (buffer.trim()) processSseLine(buffer, sink);
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      if (lines.some(line => processSseLine(line, sink))) return;
    }
  } finally {
    if (!streamDone) await reader.cancel().catch(() => {});
    reader.releaseLock();
    sink.flushAll();
  }
}

/** Handle providers that return plain JSON even when `stream: true` was requested. */
export async function handleJsonStreamFallback(res: Response, sink: StreamSink): Promise<void> {
  const data = await res.json();
  if (hasProviderError(data)) {
    throw formatStreamError(data);
  }
  const msg = data?.choices?.[0]?.message;
  const sep = reasoningFromDelta(msg);
  if (sep) sink.emitReasoningRaw(sep);
  const text = msg?.content || '';
  if (text) sink.onContent(text);
  sink.flushAll();
}

function isImageDataUrl(url: unknown): url is string {
  return typeof url === 'string' && url.startsWith('data:image/');
}

function extractTopLevelImages(msg: any): string[] {
  if (!Array.isArray(msg?.images)) return [];
  const out: string[] = [];
  for (const im of msg.images) {
    const url = typeof im === 'string' ? im : im?.image_url?.url ?? im?.url;
    if (isImageDataUrl(url)) out.push(url);
  }
  return out;
}

function extractContentParts(content: unknown): { text: string; images: string[] } {
  if (typeof content === 'string') return { text: content, images: [] };
  if (!Array.isArray(content)) return { text: '', images: [] };
  let text = '';
  const images: string[] = [];
  for (const part of content) {
    if (part?.type === 'text' && typeof part.text === 'string') text += part.text;
    else if (part?.type === 'image_url' && isImageDataUrl(part.image_url?.url)) images.push(part.image_url.url);
  }
  return { text, images };
}

/** Extract text and `data:image/` URLs from both OpenRouter `images[]` and OpenAI `content[]` shapes. */
export function parseImageCompletionMessage(msg: any): { text: string; images: string[] } {
  const topImages = extractTopLevelImages(msg);
  const parts = extractContentParts(msg?.content);
  return { text: parts.text.trim(), images: [...topImages, ...parts.images] };
}
