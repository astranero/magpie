// ─────────────────────────────────────────────
// LLM client — OpenAI-compatible provider (chat, streaming, models)
// ─────────────────────────────────────────────
// Extracted from service-worker.ts. Depends only on chrome.storage config +
// fetch — no DB, caches, or worker state. Guarded by e2e/chat.spec.ts.

import { BUILTIN_GEMINI_SENTINEL } from '../lib/provider-detect';
import { isAllowedProviderUrl } from '../lib/settings';
import { getValidCopilotToken, COPILOT_API_URL, COPILOT_EDITOR_HEADERS } from '../lib/copilot-auth';
import { createThinkSplitter, reasoningFromDelta } from '../lib/reasoning-stream';

export async function getProviderSettings(): Promise<Record<string, string>> {
  const s = await chrome.storage.local.get(['customUrl', 'customKey', 'customModel', 'visionModel']);
  const rawUrl = typeof s.customUrl === 'string' && isAllowedProviderUrl(s.customUrl) ? s.customUrl : '';
  if (s.customUrl === BUILTIN_GEMINI_SENTINEL) {
    throw new Error('Built-in Gemini removed. Configure an OpenAI-compatible API endpoint in Settings.');
  }
  // GitHub Copilot SSO: sentinel key triggers token resolution from the stored OAuth token
  let apiKey = s.customKey || '';
  const isCopilot = apiKey === '__copilot_sso__';
  if (isCopilot) {
    try { apiKey = await getValidCopilotToken(); }
    catch (e: any) { throw new Error(`Copilot SSO: ${e.message || 'token refresh failed'} — sign in again in Settings.`); }
  }
  const effectiveUrl = rawUrl || (s.customUrl === COPILOT_API_URL ? COPILOT_API_URL : '');
  const endpoint = effectiveUrl ? (effectiveUrl.endsWith('/chat/completions') ? effectiveUrl : `${effectiveUrl.replace(/\/+$/, '')}/chat/completions`) : '';
  return {
    apiKey,
    endpoint,
    model: s.customModel || 'gpt-4o',
    visionModel: s.visionModel || '',
    // String, not boolean — this whole object is typed Record<string, string>
    // and callers already destructure it that way.
    isCopilot: isCopilot ? 'true' : ''
  };
}

/**
 * Build the request headers for a chat-completion-style call. GitHub
 * Copilot's API (api.githubcopilot.com) requires Editor-Version,
 * Editor-Plugin-Version, and Copilot-Integration-Id on every call — without
 * them it 401s with "No user or org id found in auth cookie" even with a
 * perfectly valid session token. BYOK providers get the plain OpenAI-style
 * headers only, since sending GitHub-specific headers to an arbitrary
 * third-party endpoint would be pointless at best.
 */
export function buildProviderHeaders(apiKey: string, isCopilot: boolean): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
  // Single source of truth (lib/copilot-auth) — this set was duplicated here
  // and in the model-list fetch, and a one-sided version bump reintroduces the
  // "No user or org id found in auth cookie" 401.
  if (isCopilot) Object.assign(headers, COPILOT_EDITOR_HEADERS);
  return headers;
}

/**
 * Human-readable provider failure. Providers answer errors with a JSON blob
 * (often nested, e.g. OpenRouter's `error.metadata.raw` + retry hints) — the
 * raw dump used to be shown verbatim in the chat panel. Exported for tests.
 */
export function formatProviderError(status: number, body: string): string {
  let detail = (body || '').trim();
  let retryAfter: number | undefined;
  try {
    const parsed = JSON.parse(detail);
    const e = parsed?.error ?? parsed;
    const msg = typeof e?.message === 'string' ? e.message.trim() : '';
    const raw = typeof e?.metadata?.raw === 'string' ? e.metadata.raw.trim() : '';
    detail = (raw && (!msg || /provider returned error|internal error|unknown/i.test(msg))) ? raw : (msg || raw || detail);
    const ra = e?.metadata?.retry_after_seconds ?? parsed?.retry_after_seconds;
    if (typeof ra === 'number' && ra > 0) retryAfter = ra;
  } catch { /* not JSON — keep the raw text */ }
  detail = detail.replace(/\s+/g, ' ').slice(0, 280);
  const label =
    status === 401 ? 'Provider rejected the API key (401)' :
    status === 402 ? 'Provider needs credits (402)' :
    status === 429 ? 'Provider rate-limited the request (429)' :
    status >= 500 ? `Provider is having trouble (${status})` :
    `Provider error ${status}`;
  const retry = retryAfter ? ` Retry in ~${Math.ceil(retryAfter)}s.` : (status === 429 ? ' Wait a moment and retry, or add your own API key in Settings.' : '');
  return `${label}: ${detail}${retry}`;
}

export async function chatWithCustom(systemPrompt: string, history: any[], userPrompt: string, signal?: AbortSignal, modelOverride?: string): Promise<string> {
  const { apiKey, endpoint, model: defaultModel, isCopilot } = await getProviderSettings();
  const model = modelOverride || defaultModel;
  if (!endpoint) throw new Error('Custom endpoint missing.');

  const headers = buildProviderHeaders(apiKey, !!isCopilot);

  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    signal,
    body: JSON.stringify({
      model: model,
      messages: [
        { role: 'system', content: systemPrompt },
        ...history,
        { role: 'user', content: userPrompt }
      ],
      temperature: 0.2
    })
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(formatProviderError(res.status, errText));
  }

  const data = await res.json();
  return data.choices?.[0]?.message?.content || 'No response from Custom provider.';
}

/**
 * Streaming variant of chatWithCustom. Requests `stream: true` and parses the
 * SSE response, invoking `onDelta` per content token. Falls back to a single
 * onDelta call if the provider replies with plain JSON (no SSE support).
 */
export async function chatWithCustomStream(
  systemPrompt: string,
  history: any[],
  userPrompt: string,
  signal: AbortSignal,
  onDeltaRaw: (delta: string) => void,
  modelOverride?: string,
  /**
   * Chain-of-thought from a reasoning model, kept on its OWN channel so it can
   * never reach the answer (or the saved transcript). Optional: callers that
   * don't pass it get exactly today's behaviour — the reasoning is discarded.
   */
  onReasoningRaw?: (delta: string) => void,
  /**
   * OpenAI-style content parts for the user turn, e.g. text + an image. When
   * given, replaces `userPrompt` as the user message content so a vision model
   * can read the attachment. `userPrompt` is still used for the fallback text.
   */
  userContent?: Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>,
): Promise<void> {
  // F1: coalesce SSE tokens to reduce IPC/render pressure.
  const FLUSH_MS = 40;
  const FLUSH_CHARS = 128;
  let deltaBuf = '';
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  const flush = () => {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (!deltaBuf) return;
    const chunk = deltaBuf;
    deltaBuf = '';
    onDeltaRaw(chunk);
  };
  const scheduleFlush = () => {
    if (flushTimer) return;
    flushTimer = setTimeout(flush, FLUSH_MS);
  };
  const onDelta = (delta: string) => {
    deltaBuf += delta;
    if (deltaBuf.length >= FLUSH_CHARS) flush();
    else scheduleFlush();
  };

  // Reasoning gets its own coalescing buffer. It must NOT share the answer's:
  // interleaving the two would reorder text within each stream.
  let reasonBuf = '';
  let reasonTimer: ReturnType<typeof setTimeout> | null = null;
  const flushReasoning = () => {
    if (reasonTimer) { clearTimeout(reasonTimer); reasonTimer = null; }
    if (!reasonBuf) return;
    const chunk = reasonBuf;
    reasonBuf = '';
    onReasoningRaw?.(chunk);
  };
  const onReasoning = (delta: string) => {
    if (!onReasoningRaw || !delta) return;
    reasonBuf += delta;
    if (reasonBuf.length >= FLUSH_CHARS) flushReasoning();
    else if (!reasonTimer) reasonTimer = setTimeout(flushReasoning, FLUSH_MS);
  };

  // Some runtimes inline the trace as <think>…</think> inside `content` instead
  // of using a separate field, and the tags arrive split across chunks.
  const think = createThinkSplitter();
  /** Route one `content` delta: answer text out, inline reasoning diverted. */
  const onContent = (raw: string) => {
    const { answer, reasoning } = think.push(raw);
    if (reasoning) onReasoning(reasoning);
    if (answer) onDelta(answer);
  };
  /** End of stream: release any tail the splitter was holding back. */
  const flushThink = () => {
    const { answer, reasoning } = think.flush();
    if (reasoning) onReasoning(reasoning);
    if (answer) onDelta(answer);
  };

  signal.addEventListener('abort', () => {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (reasonTimer) { clearTimeout(reasonTimer); reasonTimer = null; }
  }, { once: true });

  const { apiKey, endpoint, model: defaultModel, isCopilot } = await getProviderSettings();
  const model = modelOverride || defaultModel;
  if (!endpoint) throw new Error('Custom endpoint missing.');

  const headers = buildProviderHeaders(apiKey, !!isCopilot);

  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    signal,
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: systemPrompt },
        ...history,
        { role: 'user', content: userContent && userContent.length ? userContent : userPrompt }
      ],
      temperature: 0.2,
      stream: true
    })
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(formatProviderError(res.status, errText));
  }

  const contentType = res.headers.get('content-type') || '';
  if (!res.body || !contentType.includes('event-stream')) {
    const data = await res.json();
    const msg = data.choices?.[0]?.message;
    const sep = reasoningFromDelta(msg);
    if (sep) onReasoningRaw?.(sep);
    const text = msg?.content || '';
    // Non-streaming providers still inline <think> blocks — split before
    // publishing, or the trace lands in the answer.
    if (text) { onContent(text); flushThink(); flush(); }
    flushReasoning();
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const payload = trimmed.slice(5).trim();
        if (payload === '[DONE]') { flushThink(); flush(); flushReasoning(); return; }
        try {
          const json = JSON.parse(payload);
          const choice = json.choices?.[0];
          // Reasoning arrives on its own field (DeepSeek: reasoning_content,
          // OpenRouter: reasoning). Before this, only `content` was read — so
          // an R1-class model streamed nothing at all until it stopped thinking.
          const reason = reasoningFromDelta(choice?.delta) || reasoningFromDelta(choice?.message);
          if (reason) onReasoning(reason);
          const delta = choice?.delta?.content ?? choice?.message?.content ?? '';
          if (delta) onContent(delta);
        } catch {
          // Incomplete JSON split across reads — skip rather than crash.
        }
      }
    }
    flushThink();
    flush();
    flushReasoning();
  } catch (err) {
    flushThink();
    flush();
    flushReasoning();
    throw err;
  }
}

// ─────────────────────────────────────────────
// Tool-calling (OpenAI-compatible) — for the agentic page-context strategy
// ─────────────────────────────────────────────

export interface ToolDef {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}
export interface ToolCall { id: string; name: string; args: any }

function safeParseArgs(raw: unknown): any {
  if (typeof raw !== 'string') return raw ?? {};
  try { return JSON.parse(raw); } catch { return {}; }
}

/**
 * A turn that may return images (image-generation models).
 *
 * NON-streaming on purpose: providers deliver generated images in the final
 * message, not as SSE deltas, and the `modalities` hint is rejected by
 * providers that don't do image output — so this path is only ever taken when
 * the user turned image output ON, never for normal chat.
 *
 * Parses both shapes seen in the wild: a `message.images[]` array (OpenRouter)
 * and `image_url` content parts. Returns the text and every image data-URL; if
 * the model returned no image, `images` is empty and the turn is just its text.
 */
export async function chatWithImages(
  systemPrompt: string,
  history: any[],
  userContent: Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>,
  signal: AbortSignal,
  modelOverride?: string,
): Promise<{ text: string; images: string[] }> {
  const { apiKey, endpoint, model: defaultModel, isCopilot } = await getProviderSettings();
  const model = modelOverride || defaultModel;
  if (!endpoint) throw new Error('Custom endpoint missing.');
  const headers = buildProviderHeaders(apiKey, !!isCopilot);

  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    signal,
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: systemPrompt },
        ...history,
        { role: 'user', content: userContent },
      ],
      // The hint that asks for image output. Only sent on this opted-in path.
      modalities: ['image', 'text'],
      temperature: 0.7,
    }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(formatProviderError(res.status, errText));
  }

  const data = await res.json();
  const msg = data.choices?.[0]?.message ?? {};
  const images: string[] = [];

  // Shape 1: a top-level images array (OpenRouter image models).
  for (const im of (Array.isArray(msg.images) ? msg.images : [])) {
    const url = typeof im === 'string' ? im : im?.image_url?.url ?? im?.url;
    if (typeof url === 'string' && url.startsWith('data:image/')) images.push(url);
  }

  // Shape 2: image_url content parts. `content` may be a string or an array.
  let text = '';
  if (typeof msg.content === 'string') {
    text = msg.content;
  } else if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (part?.type === 'text' && typeof part.text === 'string') text += part.text;
      else if (part?.type === 'image_url') {
        const url = part.image_url?.url;
        if (typeof url === 'string' && url.startsWith('data:image/')) images.push(url);
      }
    }
  }

  return { text: text.trim(), images };
}

/**
 * One tool-calling round: send messages + tool schemas, return any tool calls
 * the model made plus its assistant message (to append verbatim to the running
 * transcript before the tool results). Model-agnostic OpenAI shape; providers
 * without tool support simply return no tool_calls, so the caller stops.
 */
export async function chatWithTools(
  messages: any[], tools: ToolDef[], signal?: AbortSignal, modelOverride?: string
): Promise<{ toolCalls: ToolCall[]; content: string; assistantMessage: any }> {
  const { apiKey, endpoint, model: defaultModel, isCopilot } = await getProviderSettings();
  const model = modelOverride || defaultModel;
  if (!endpoint) throw new Error('Custom endpoint missing.');
  const headers = buildProviderHeaders(apiKey, !!isCopilot);

  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    signal,
    body: JSON.stringify({ model, messages, tools, tool_choice: 'auto', temperature: 0.2 }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(formatProviderError(res.status, errText));
  }
  const data = await res.json();
  const msg = data.choices?.[0]?.message ?? {};
  const toolCalls: ToolCall[] = Array.isArray(msg.tool_calls)
    ? msg.tool_calls
        .filter((tc: any) => tc?.function?.name)
        .map((tc: any) => ({ id: tc.id, name: tc.function.name, args: safeParseArgs(tc.function.arguments) }))
    : [];
  return { toolCalls, content: msg.content || '', assistantMessage: msg };
}

/**
 * Extract model context window lengths from OpenRouter / OpenAI `/models` responses
 * so Settings and synthesis budgeting don't discard metadata the provider already sent.
 */
export function extractModelContextLengths(rawModels: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!Array.isArray(rawModels)) return out;
  for (const m of rawModels) {
    if (!m || typeof m !== 'object') continue;
    const entry = m as Record<string, any>;
    const id = typeof entry.id === 'string' ? entry.id : '';
    if (!id) continue;
    const rawLen = entry.context_length ?? entry.max_context_length ?? entry.top_provider?.context_length;
    const len = typeof rawLen === 'number' && Number.isFinite(rawLen) && rawLen >= 1024 ? Math.floor(rawLen) : 0;
    if (len > 0) out[id] = len;
  }
  return out;
}

export async function handleFetchCustomModels(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  const url = request.url as string;
  if (url === BUILTIN_GEMINI_SENTINEL) {
    throw new Error('Built-in Gemini removed. Configure an OpenAI-compatible API endpoint in Settings.');
  }
  const apiKey = request.apiKey as string;
  if (!url) throw new Error('Missing Custom Base URL');

  const headers: Record<string, string> = {};
  if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;

  // standard OpenAI models endpoint
  const endpoint = url.endsWith('/v1') ? `${url}/models` : url.endsWith('/models') ? url : `${url.replace(/\/+$/, '')}/models`;

  const res = await fetch(endpoint, {
    headers,
    signal: AbortSignal.timeout(5000)
  });
  if (!res.ok) throw new Error(`Custom provider error: ${res.status}`);
  const data = await res.json();
  const items = Array.isArray(data.data) ? data.data : [];
  const models = items.map((m: any) => m.id).filter(Boolean);
  const modelContextLengths = extractModelContextLengths(items);
  return { models, modelContextLengths };
}
