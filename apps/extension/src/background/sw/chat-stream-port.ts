// ─────────────────────────────────────────────
// Streaming Chat Port Handler
// ─────────────────────────────────────────────

import enLocale from '../../i18n/locales/en.json';
import fiLocale from '../../i18n/locales/fi.json';
import { getChatHistory, saveChatMessage } from '../../lib/db';
import { RUNTIME_ACTION, type ChatStreamPortMessage } from '../../lib/messages';
import { shouldSuggestFollowUps, parseFollowUps, FOLLOW_UP_PROMPT } from '../../lib/follow-ups';
import { isRefusalAnswer, isLocationDependent } from '../../lib/query-intent';
import { stripAnySourcesFooter, stripSourcesFooter } from '../../lib/format';
import { DEFAULT_COMPANION_MCP_URL, CLI_TEMPLATE_AUTO } from '../../lib/settings';
import { isAllowedMcpUrl } from '../../lib/mcp-client';
import { getProviderSettings, chatWithCustom, chatWithCustomStream, chatWithImages } from '../llm-client';
import { gatherWebSnippets } from '../deep-researcher';
import { abortControllers, liveChatStreams, beginInteractiveTurn, endInteractiveTurn } from './state';
import { isChatWebFallbackEnabled } from './media-utils';
import { getPageContext } from './page-context';
import {
  LANGUAGE_DIRECTIVE, RESPONSE_STYLE,
  type SourceMode, type ChatRequestResult
} from './chat-prompts';
import { buildChatRequest } from './chat-request';
import { runCliChat } from './cli-chat';

const NO_SOURCES_SENTINEL = 'NO_SOURCES_IN_WORKSPACE';
const NO_SOURCES_REPLACEMENT = 'This information was not found in your sources.';
const UI_LANGUAGE_STORAGE_KEY = 'vesper-ui-language';
const LEGACY_UI_LANGUAGE_STORAGE_KEY = 'magpie-ui-language';
const SW_LOCALES = { en: enLocale, fi: fiLocale } as const;

type SwLang = keyof typeof SW_LOCALES;

const activeChatTurns = new Map<string, AbortController>();

function normalizeSwLang(raw: unknown): SwLang | null {
  if (typeof raw !== 'string') return null;
  const short = raw.trim().toLowerCase().split(/[-_]/)[0];
  return short === 'en' || short === 'fi' ? short : null;
}

async function resolveWorkerLanguage(): Promise<SwLang> {
  try {
    const stored = await chrome?.storage?.local?.get?.([UI_LANGUAGE_STORAGE_KEY, LEGACY_UI_LANGUAGE_STORAGE_KEY]);
    const rec = stored as Record<string, unknown> | undefined;
    const pref = normalizeSwLang(rec?.[UI_LANGUAGE_STORAGE_KEY] ?? rec?.[LEGACY_UI_LANGUAGE_STORAGE_KEY]);
    if (pref) return pref;
  } catch { /* ignore */ }
  try {
    const ui = normalizeSwLang(chrome?.i18n?.getUILanguage?.());
    if (ui) return ui;
  } catch { /* ignore */ }
  return 'en';
}

async function resolveNoSourcesNotice(initiallyDisclosed: boolean): Promise<string> {
  if (initiallyDisclosed) return '';
  const lang = await resolveWorkerLanguage();
  return SW_LOCALES[lang].chat.noSources;
}

function sanitizeNoSourcesSentinel(text: string): string {
  return text.replace(/NO_SOURCES_IN_WORKSPACE/g, NO_SOURCES_REPLACEMENT);
}

function abortError(): DOMException {
  return new DOMException('Aborted', 'AbortError');
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => { signal.removeEventListener('abort', onAbort); resolve(val); },
      (err) => { signal.removeEventListener('abort', onAbort); reject(err); },
    );
  });
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

interface StreamEmitter {
  safePost: (m: ChatStreamPortMessage) => void;
  display: (text: string) => void;
  resetDisplay: () => void;
  replaceDisplay: (text: string) => void;
  emitDelta: (text: string) => void;
  emitReasoning: (text: string) => void;
  setLiveStream: (text: string) => void;
  getFull: () => string;
  setFull: (text: string) => void;
  hasDisplayed: () => boolean;
}

function createStreamEmitter(
  chatId: string,
  safePost: (m: ChatStreamPortMessage) => void,
  isOwner: () => boolean
): StreamEmitter {
  let full = '';
  let displayedAny = false;

  const forward = (portMsg: ChatStreamPortMessage, action: string, payload?: Record<string, unknown>) => {
    safePost(portMsg);
    chrome.runtime.sendMessage({ action, chatId, ...payload }).catch(() => {});
  };

  const display = (text: string) => {
    displayedAny = true;
    forward({ type: 'DELTA', text }, RUNTIME_ACTION.CHAT_DELTA, { text });
  };
  const resetDisplay = () => {
    forward({ type: 'RESET' }, RUNTIME_ACTION.CHAT_RESET);
  };
  const replaceDisplay = (text: string) => {
    displayedAny = true;
    if (isOwner()) liveChatStreams.set(chatId, text);
    forward({ type: 'REPLACE', text }, RUNTIME_ACTION.CHAT_REPLACE, { text });
  };
  const emitDelta = (text: string) => {
    full += text;
    if (isOwner()) liveChatStreams.set(chatId, full);
    display(text);
  };
  const emitReasoning = (text: string) => {
    forward({ type: 'REASONING', text }, RUNTIME_ACTION.CHAT_REASONING, { text });
  };
  const setLiveStream = (text: string) => {
    if (isOwner()) liveChatStreams.set(chatId, text);
  };

  return {
    safePost, display, resetDisplay, replaceDisplay, emitDelta, emitReasoning, setLiveStream,
    getFull: () => full,
    setFull: (text: string) => { full = text; },
    hasDisplayed: () => displayedAny,
  };
}

function createAnswerDeltaEmitter(
  emitter: StreamEmitter,
  grounded: boolean,
  initiallyDisclosed: boolean,
  noSourcesNotice: string
): (text: string) => void {
  let disclosed = initiallyDisclosed;
  let guardHolding = grounded;

  return (text: string) => {
    if (guardHolding) {
      const next = emitter.getFull() + text;
      emitter.setFull(next);
      const trimmed = next.replace(/^\s+/, '');
      if (trimmed.length === 0 || NO_SOURCES_SENTINEL.startsWith(trimmed)) return;
      guardHolding = false;
      const safeNext = sanitizeNoSourcesSentinel(next);
      emitter.setFull(safeNext);
      emitter.setLiveStream(safeNext);
      emitter.display(safeNext);
      return;
    }
    if (!disclosed) {
      disclosed = true;
      emitter.emitDelta(`*${noSourcesNotice}*\n\n`);
    }
    emitter.emitDelta(sanitizeNoSourcesSentinel(text));
  };
}

async function buildTurnRequest(
  req: Record<string, unknown>,
  signal: AbortSignal,
  safePost: (m: ChatStreamPortMessage) => void
): Promise<ChatRequestResult> {
  const chatId = req.chatId as string;
  const projectId = req.projectId as string;
  const prompt = req.prompt as string;
  const imageDataUrl = typeof req.imageDataUrl === 'string' ? req.imageDataUrl : undefined;

  if (imageDataUrl) {
    safePost({ type: 'STATUS', text: 'Looking at your image…' });
    const recent = (await getChatHistory(chatId).catch(() => []))
      .filter(m => m.role === 'user' || m.role === 'assistant')
      .slice(-6)
      .map(m => ({ role: m.role, content: stripSourcesFooter(m.text) }));
    return {
      systemPrompt: LANGUAGE_DIRECTIVE +
        `You are answering the user's question about an IMAGE they attached. Look at the image and answer DIRECTLY from what you see in it — the image is your source. Do NOT search the web, do NOT talk about anything not visible in the image. If the question can't be answered from the image, describe what you do see.` +
        RESPONSE_STYLE,
      formattedHistory: recent,
      grounded: false,
      branch: 'general',
    };
  }

  const pageContext = req.includePageContext ? await getPageContext().catch(() => null) : null;
  return buildChatRequest({
    chatId,
    projectId,
    prompt,
    signal,
    pageContext,
    onStatus: (text) => safePost({ type: 'STATUS', text }),
    sourceMode: (req.sourceMode as SourceMode) || 'auto',
  });
}

async function resolveCliRouting(
  imageDataUrl: string | undefined,
  allowImageOutput: boolean
): Promise<{ useCli: boolean; companionUrl: string; cmdTemplate: string }> {
  const storage = await chrome.storage.local.get(['routeChatThroughCli', 'cliCommandTemplate', 'localMcpCompanionUrl']);
  const routeChat = storage.routeChatThroughCli;
  const cmdTemplate = storage.cliCommandTemplate || CLI_TEMPLATE_AUTO;
  const companionUrl = storage.localMcpCompanionUrl || DEFAULT_COMPANION_MCP_URL;

  if (imageDataUrl || allowImageOutput) return { useCli: false, companionUrl, cmdTemplate };
  if (!isAllowedMcpUrl(companionUrl)) return { useCli: false, companionUrl, cmdTemplate };
  if (routeChat === 'enabled' || routeChat === true) return { useCli: true, companionUrl, cmdTemplate };
  if (routeChat === 'auto') {
    try {
      const healthUrl = companionUrl.replace(/\/mcp\/?$/, '/health');
      if (!isAllowedMcpUrl(healthUrl)) return { useCli: false, companionUrl, cmdTemplate };
      const probe = await fetch(healthUrl, { method: 'GET', signal: AbortSignal.timeout(1000) });
      return { useCli: probe.ok, companionUrl, cmdTemplate };
    } catch {
      return { useCli: false, companionUrl, cmdTemplate };
    }
  }
  return { useCli: false, companionUrl, cmdTemplate };
}

async function tryRunCliTurn(params: {
  companionUrl: string;
  cmdTemplate: string;
  systemPrompt: string;
  formattedHistory: Array<{ role: string; content: string }>;
  prompt: string;
  signal: AbortSignal;
  safePost: (m: ChatStreamPortMessage) => void;
  emitAnswerDelta: (text: string) => void;
}): Promise<boolean> {
  const { companionUrl, cmdTemplate, systemPrompt, formattedHistory, prompt, signal, safePost, emitAnswerDelta } = params;
  safePost({ type: 'STATUS', text: 'Asking your local CLI…' });
  try {
    const outputText = await raceWithAbort(
      runCliChat({
        companionUrl, cmdTemplate, systemPrompt, history: formattedHistory, prompt,
        onStatus: (text) => safePost({ type: 'STATUS', text }),
        signal,
      }),
      signal
    );
    for (const word of outputText.split(/(\s+)/)) {
      if (signal.aborted) throw abortError();
      emitAnswerDelta(word);
      await abortableDelay(6, signal);
    }
    if (signal.aborted) throw abortError();
    return true;
  } catch (e: any) {
    if (signal.aborted) throw e;
    safePost({ type: 'STATUS', text: `CLI failed: ${e.message || String(e)}. Falling back to standard LLM…` });
    await abortableDelay(1200, signal);
    return false;
  }
}

async function runProviderTurn(params: {
  systemPrompt: string;
  formattedHistory: Array<{ role: string; content: string }>;
  prompt: string;
  imageDataUrl?: string;
  allowImageOutput: boolean;
  signal: AbortSignal;
  emitAnswerDelta: (text: string) => void;
  emitReasoning: (text: string) => void;
}): Promise<string[]> {
  const { systemPrompt, formattedHistory, prompt, imageDataUrl, allowImageOutput, signal, emitAnswerDelta, emitReasoning } = params;
  const { visionModel } = await getProviderSettings();
  const visionOverride = imageDataUrl ? (visionModel?.trim() || undefined) : undefined;
  const userContent = imageDataUrl
    ? [{ type: 'text' as const, text: prompt }, { type: 'image_url' as const, image_url: { url: imageDataUrl } }]
    : undefined;

  if (allowImageOutput) {
    const uc = userContent ?? [{ type: 'text' as const, text: prompt }];
    const out = await chatWithImages(systemPrompt, formattedHistory, uc, signal, visionOverride);
    if (out.text) emitAnswerDelta(out.text);
    else if (out.images.length) emitAnswerDelta('*(image generated)*');
    return out.images;
  }

  await chatWithCustomStream(
    systemPrompt, formattedHistory, prompt, signal, emitAnswerDelta,
    visionOverride, emitReasoning, userContent,
  );
  return [];
}

async function maybeEscalateRefusalToWeb(params: {
  grounded: boolean;
  sourceMode: unknown;
  prompt: string;
  place?: string;
  signal: AbortSignal;
  emitter: StreamEmitter;
}): Promise<void> {
  const { grounded, sourceMode, prompt, place, signal, emitter } = params;
  if (!grounded || sourceMode === 'sources' || !isRefusalAnswer(emitter.getFull())) return;
  if (!await isChatWebFallbackEnabled()) return;

  emitter.safePost({ type: 'STATUS', text: 'Not in your workspace — searching the web…' });
  const netQuery = place && isLocationDependent(prompt) ? `${prompt} ${place}` : prompt;
  const web = await gatherWebSnippets(netQuery, {
    signal,
    onStatus: (text) => emitter.safePost({ type: 'STATUS', text }),
  }).catch((e) => {
    if (signal.aborted) throw e;
    return { context: '', sources: [] as Array<{ title: string; url: string }> };
  });
  if (signal.aborted) throw abortError();

  if (!web.context) return;
  emitter.resetDisplay();
  emitter.setFull('');
  const webSys =
    (place ? `The user is in ${place}; answer for that location and do NOT ask them which city. ` : '') +
    `You are a friendly, knowledgeable assistant. The excerpts below are from a live web search run just now — treat them as your facts. ` +
    `Answer like a sharp, helpful friend: lead with the direct answer in natural, plain language, then just enough detail. ` +
    `Don't clutter the prose with [W#] tags — the sources are shown as links below. Use only what the excerpts support; if they don't answer it, say so plainly.` +
    RESPONSE_STYLE +
    `\n--- WEB RESULTS ---\n${web.context}\n--- END WEB RESULTS ---`;
  await chatWithCustomStream(webSys, [], prompt, signal, emitter.emitDelta);
}

function finalizeAnswerText(emitter: StreamEmitter): string {
  let full = emitter.getFull();
  let needsReplace = false;
  if (full.includes(NO_SOURCES_SENTINEL)) {
    full = sanitizeNoSourcesSentinel(full).trim();
    emitter.setFull(full);
    needsReplace = true;
  }
  const cleaned = stripAnySourcesFooter(full);
  if (cleaned !== full && full.trim()) {
    full = cleaned;
    emitter.setFull(full);
    needsReplace = true;
  }
  if (full.trim() && (!emitter.hasDisplayed() || needsReplace)) {
    emitter.replaceDisplay(full);
  }
  return full;
}

function scheduleFollowUps(params: {
  branch: ChatRequestResult['branch'];
  hasOverride: boolean;
  chatId: string;
  prompt: string;
  full: string;
  signal: AbortSignal;
  safePost: (m: ChatStreamPortMessage) => void;
}): void {
  const { branch, hasOverride, chatId, prompt, full, signal, safePost } = params;
  if (!shouldSuggestFollowUps(branch, hasOverride) || full.trim().length <= 200 || signal.aborted) return;
  chatWithCustom(
    FOLLOW_UP_PROMPT, [], `USER ASKED:\n${prompt}\n\nANSWER GIVEN:\n${full.slice(0, 3000)}`, signal,
  ).then(raw => {
    const items = parseFollowUps(raw);
    if (!items.length || signal.aborted) return;
    safePost({ type: 'FOLLOWUPS', items });
    chrome.runtime.sendMessage({ action: 'CHAT_FOLLOWUPS', chatId, items }).catch(() => {});
  }).catch(() => {});
}

async function handleTurnError(
  err: unknown,
  chatId: string,
  aborted: boolean,
  emitter: StreamEmitter
): Promise<void> {
  const full = emitter.getFull();
  if (full.trim()) {
    await saveChatMessage({
      chatId, role: 'assistant',
      text: full + (aborted ? '\n\n*(stopped)*' : ''),
      timestamp: new Date().toISOString(), provider: 'custom'
    }).catch(() => {});
  }
  if (aborted) {
    emitter.safePost({ type: 'DONE', fullText: full });
    return;
  }
  const errText = String(err instanceof Error ? err.message : err);
  await saveChatMessage({
    chatId, role: 'system', text: `⚠️ ${errText}`,
    timestamp: new Date().toISOString(), provider: 'custom'
  }).catch(() => {});
  emitter.safePost({ type: 'ERROR', error: errText });
}

async function executeModelGeneration(params: {
  systemPrompt: string;
  formattedHistory: Array<{ role: string; content: string }>;
  prompt: string;
  imageDataUrl?: string;
  allowImageOutput: boolean;
  signal: AbortSignal;
  safePost: (m: ChatStreamPortMessage) => void;
  emitAnswerDelta: (text: string) => void;
  emitReasoning: (text: string) => void;
}): Promise<string[]> {
  const { systemPrompt, formattedHistory, prompt, imageDataUrl, allowImageOutput, signal, safePost, emitAnswerDelta, emitReasoning } = params;
  const cli = await resolveCliRouting(imageDataUrl, allowImageOutput);
  if (cli.useCli) {
    const ok = await tryRunCliTurn({
      companionUrl: cli.companionUrl, cmdTemplate: cli.cmdTemplate, systemPrompt,
      formattedHistory, prompt, signal, safePost, emitAnswerDelta,
    });
    if (ok) return [];
  }
  return runProviderTurn({
    systemPrompt, formattedHistory, prompt, imageDataUrl, allowImageOutput,
    signal, emitAnswerDelta, emitReasoning,
  });
}

async function persistAndFinishAssistantTurn(params: {
  chatId: string;
  prompt: string;
  built: ChatRequestResult;
  hasOverride: boolean;
  generatedImages: string[];
  signal: AbortSignal;
  emitter: StreamEmitter;
  onTurnFinished?: () => void;
}): Promise<void> {
  const { chatId, prompt, built, hasOverride, generatedImages, signal, emitter, onTurnFinished } = params;
  const full = finalizeAnswerText(emitter);
  if (full.trim() || generatedImages.length) {
    const { model: usedModel } = await getProviderSettings();
    await saveChatMessage({
      chatId, role: 'assistant', text: full, timestamp: new Date().toISOString(),
      provider: usedModel || 'custom',
      ...(generatedImages.length ? { images: generatedImages } : {}),
      ...(built.groundingSources?.length ? { sources: built.groundingSources } : {}),
    });
  }
  onTurnFinished?.();
  emitter.safePost({ type: 'DONE', fullText: full, images: generatedImages });
  scheduleFollowUps({
    branch: built.branch, hasOverride, chatId, prompt, full, signal, safePost: emitter.safePost
  });
}

function releaseTurnState(
  chatId: string,
  projectId: string,
  localController: AbortController,
  isOwner: () => boolean
): void {
  if (abortControllers.get(chatId) === localController) abortControllers.delete(chatId);
  if (isOwner()) {
    activeChatTurns.delete(chatId);
    liveChatStreams.delete(chatId);
    chrome.runtime.sendMessage({ action: 'CHAT_STATE', chatId, projectId, generating: false }).catch(() => {});
  }
}

async function runChatStreamTurn(
  req: Record<string, unknown>,
  localController: AbortController,
  safePost: (m: ChatStreamPortMessage) => void,
  onTurnFinished?: () => void
): Promise<void> {
  const prompt = req.prompt as string;
  const chatId = req.chatId as string;
  const projectId = req.projectId as string;
  const systemPromptOverride = req.systemPromptOverride as string | undefined;
  const imageDataUrl = typeof req.imageDataUrl === 'string' ? req.imageDataUrl : undefined;
  const allowImageOutput = !!req.allowImageOutput;

  const isOwner = () => activeChatTurns.get(chatId) === localController;
  const emitter = createStreamEmitter(chatId, safePost, isOwner);
  const keepAlive = setInterval(() => { chrome.runtime.getPlatformInfo?.().catch(() => {}); }, 20000);
  beginInteractiveTurn();

  try {
    const built = await buildTurnRequest(req, localController.signal, safePost);
    const systemPrompt = systemPromptOverride ? `${systemPromptOverride}\n\n${built.systemPrompt}` : built.systemPrompt;
    if (built.groundingSources?.length) safePost({ type: 'SOURCES', sources: built.groundingSources });

    await saveChatMessage({
      chatId, role: 'user', text: prompt, timestamp: new Date().toISOString(), provider: 'custom',
      ...(imageDataUrl ? { images: [imageDataUrl] } : {}),
    });
    chrome.runtime.sendMessage({ action: 'CHAT_STATE', chatId, projectId, generating: true, prompt }).catch(() => {});

    const initiallyDisclosed = built.branch !== 'general' || !!systemPromptOverride;
    const noSourcesNotice = await resolveNoSourcesNotice(initiallyDisclosed);
    const emitAnswerDelta = createAnswerDeltaEmitter(emitter, built.grounded, initiallyDisclosed, noSourcesNotice);
    const generatedImages = await executeModelGeneration({
      systemPrompt, formattedHistory: built.formattedHistory, prompt, imageDataUrl,
      allowImageOutput, signal: localController.signal, safePost, emitAnswerDelta,
      emitReasoning: emitter.emitReasoning,
    });

    await maybeEscalateRefusalToWeb({
      grounded: built.grounded, sourceMode: req.sourceMode, prompt, place: built.place,
      signal: localController.signal, emitter,
    });
    await persistAndFinishAssistantTurn({
      chatId, prompt, built, hasOverride: !!systemPromptOverride, generatedImages,
      signal: localController.signal, emitter, onTurnFinished,
    });
  } catch (err) {
    await handleTurnError(err, chatId, localController.signal.aborted, emitter);
  } finally {
    endInteractiveTurn();
    clearInterval(keepAlive);
    releaseTurnState(chatId, projectId, localController, isOwner);
  }
}

interface PortSessionState {
  controller: AbortController | null;
  disconnected: boolean;
  turnFinished: boolean;
  safePost: (m: ChatStreamPortMessage) => void;
}

async function handlePortStartMessage(
  state: PortSessionState,
  req: Record<string, unknown>
): Promise<void> {
  if (!req.prompt || !req.chatId || !req.projectId) {
    state.safePost({ type: 'ERROR', error: 'prompt, chatId and projectId are required' });
    return;
  }
  const chatId = req.chatId as string;
  if (!state.turnFinished) state.controller?.abort();
  const localController = new AbortController();
  state.turnFinished = false;
  state.controller = localController;
  abortControllers.set(chatId, localController);
  activeChatTurns.set(chatId, localController);
  const turnSafePost = (m: ChatStreamPortMessage) => {
    if (state.controller === localController) state.safePost(m);
  };
  await runChatStreamTurn(req, localController, turnSafePost, () => {
    if (state.controller === localController) state.turnFinished = true;
  });
}

export function attachChatStreamPort(port: chrome.runtime.Port): void {
  const state: PortSessionState = {
    controller: null,
    disconnected: false,
    turnFinished: false,
    safePost: (m: ChatStreamPortMessage) => {
      if (state.disconnected) return;
      try { port.postMessage(m); } catch { state.disconnected = true; }
    },
  };

  port.onDisconnect.addListener(() => {
    state.disconnected = true;
    if (!state.turnFinished) state.controller?.abort();
  });

  port.onMessage.addListener((req) => {
    if (req?.type !== 'START') return;
    return handlePortStartMessage(state, req);
  });
}
