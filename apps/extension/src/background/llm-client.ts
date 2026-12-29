// ─────────────────────────────────────────────
// LLM client — OpenAI-compatible provider (chat, streaming, models)
// ─────────────────────────────────────────────
// Extracted from service-worker.ts. Depends only on chrome.storage config +
// fetch — no DB, caches, or worker state. Guarded by e2e/chat.spec.ts.

import { BUILTIN_GEMINI_SENTINEL } from '../lib/provider-detect';
import { COPILOT_EDITOR_HEADERS } from '../lib/copilot-auth';
import {
  UserContentPart,
  resolveChatEndpoint,
  resolveApiKey,
  parseProviderErrorPayload,
  providerStatusLabel,
  providerRetrySuffix,
  createStreamSink,
  consumeSseStream,
  handleJsonStreamFallback,
  parseImageCompletionMessage,
} from './llm-helpers';

export async function getProviderSettings(): Promise<Record<string, string>> {
  const s = await chrome.storage.local.get(['customUrl', 'customKey', 'customModel', 'visionModel']);
  const endpoint = resolveChatEndpoint(s.customUrl);
  // GitHub Copilot SSO: sentinel key triggers token resolution from the stored OAuth token
  const { apiKey, isCopilot } = await resolveApiKey(s.customKey);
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
  const trimmed = (body || '').trim();
  const { detail, retryAfter } = parseProviderErrorPayload(trimmed);
  const clean = detail.replace(/\s+/g, ' ').slice(0, 280);
  return `${providerStatusLabel(status)}: ${clean}${providerRetrySuffix(status, retryAfter)}`;
}

async function postProviderCompletion(
  payload: Record<string, unknown>,
  signal?: AbortSignal,
  modelOverride?: string,
): Promise<Response> {
  const { apiKey, endpoint, model: defaultModel, isCopilot } = await getProviderSettings();
  const model = modelOverride || defaultModel;
  if (!endpoint) throw new Error('Custom endpoint missing.');

  const headers = buildProviderHeaders(apiKey, !!isCopilot);
  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    signal,
    body: JSON.stringify({ model, ...payload }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(formatProviderError(res.status, errText));
  }
  return res;
}

export async function chatWithCustom(systemPrompt: string, history: any[], userPrompt: string, signal?: AbortSignal, modelOverride?: string): Promise<string> {
  const res = await postProviderCompletion(
    {
      messages: [
        { role: 'system', content: systemPrompt },
        ...history,
        { role: 'user', content: userPrompt }
      ],
      temperature: 0.2
    },
    signal,
    modelOverride,
  );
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
  userContent?: Array<UserContentPart>,
): Promise<void> {
  const sink = createStreamSink(onDeltaRaw, onReasoningRaw, signal);
  const userMessage = userContent && userContent.length ? userContent : userPrompt;
  const res = await postProviderCompletion(
    {
      messages: [
        { role: 'system', content: systemPrompt },
        ...history,
        { role: 'user', content: userMessage }
      ],
      temperature: 0.2,
      stream: true
    },
    signal,
    modelOverride,
  );

  const contentType = res.headers.get('content-type') || '';
  if (!res.body || !contentType.includes('event-stream')) {
    await handleJsonStreamFallback(res, sink);
    return;
  }
  await consumeSseStream(res.body, sink);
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
  const res = await postProviderCompletion(
    {
      messages: [
        { role: 'system', content: systemPrompt },
        ...history,
        { role: 'user', content: userContent },
      ],
      // The hint that asks for image output. Only sent on this opted-in path.
      modalities: ['image', 'text'],
      temperature: 0.7,
    },
    signal,
    modelOverride,
  );
  const data = await res.json();
  return parseImageCompletionMessage(data.choices?.[0]?.message ?? {});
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
  const res = await postProviderCompletion(
    { messages, tools, tool_choice: 'auto', temperature: 0.2 },
    signal,
    modelOverride,
  );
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
