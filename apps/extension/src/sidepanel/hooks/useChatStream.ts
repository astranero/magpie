import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import { translateChatStatus } from '../../i18n';
import type { ChatStreamPortMessage, GroundingSource } from '../../lib/messages';
import type { ChatViewProps } from '../components/ChatView';
import type { ChatMessage } from '../types';
import { msg, uid, type QueuedChatItem, type ShowToastFn } from './sidepanelUtils';
import {
  appendMirrorMessageDelta,
  applyStreamSources,
  attachStreamImages,
  clearPendingBufferFor,
  clearPendingSourcesFor,
  clearThinkingIfSet,
  finalizeBufferedMessage,
  findPersistedMessageId,
  findPriorQuestion,
  mergeLoadedChatHistory,
  normalizeHistoryMessages,
  parseRerunUserMessage,
  pushBufferedDelta,
  reconcileUserMessageIds,
  replaceBufferedMessage,
  safeDisconnectPort,
  truncateChatMessages,
  truncateErrorMessage,
  updateAssistantField,
  type BufferedDelta,
  type DeltaBufferState,
  type SetBoolMapFn,
  type SetMessagesFn,
  type SetStringMapFn,
  type SetStringsMapFn,
} from './useChatStream-helpers';

interface UseChatStreamArgs {
  activeChatId: string;
  activeProjectId: string;
  includePageContext: boolean;
  sourceMode: NonNullable<ChatViewProps['sourceMode']>;
  messages: Record<string, ChatMessage[]>;
  setMessages: SetMessagesFn;
  researching: Record<string, boolean>;
  setResearching: SetBoolMapFn;
  showToast: ShowToastFn;
  streamPortName: string;
}

interface ActiveChatPort {
  port: chrome.runtime.Port;
  finish: () => void;
}

interface StreamPortContext {
  chatId: string;
  assistantId: string;
  port: chrome.runtime.Port;
  finish: () => void;
  reconcileHistory: (chatId: string) => Promise<void>;
  setMessages: SetMessagesFn;
  setThinkingStatus: SetStringMapFn;
  setFollowUps: SetStringsMapFn;
  setReasoning: SetStringMapFn;
  pushDelta: (chatId: string, assistantId: string, text: string) => void;
  resetStreamingMessage: (chatId: string, assistantId: string) => void;
  replaceStreamingMessage: (chatId: string, assistantId: string, nextText: string) => void;
  finalizeStreamingMessage: (chatId: string, assistantId: string) => void;
  applySources: (chatId: string, assistantId: string, sources: GroundingSource[]) => void;
  attachImages: (chatId: string, assistantId: string, images: string[]) => void;
}

interface StreamBufferControls {
  pushDelta: (chatId: string, assistantId: string, text: string) => void;
  resetStreamingMessage: (chatId: string, assistantId: string) => void;
  replaceStreamingMessage: (chatId: string, assistantId: string, nextText: string) => void;
  finalizeStreamingMessage: (chatId: string, assistantId: string) => void;
  appendMirrorDelta: (chatId: string, aId: string, text: string) => void;
  applySources: (chatId: string, assistantId: string, sources: GroundingSource[]) => void;
  attachImages: (chatId: string, assistantId: string, images: string[]) => void;
  clearPendingSources: (chatId: string, assistantId: string) => void;
}

function useStreamDeltaBuffer(setMessages: SetMessagesFn): StreamBufferControls {
  const deltaBufferRef = useRef<Map<string, BufferedDelta>>(new Map());
  const pendingSourcesRef = useRef<Map<string, GroundingSource[]>>(new Map());
  const rafPendingRef = useRef<number | null>(null);
  const finalizedIdsRef = useRef<Set<string>>(new Set());
  const stateRef = useRef<DeltaBufferState>({
    deltaBufferRef, pendingSourcesRef, rafPendingRef, finalizedIdsRef, setMessages,
  });
  stateRef.current = { deltaBufferRef, pendingSourcesRef, rafPendingRef, finalizedIdsRef, setMessages };

  useEffect(() => () => {
    if (rafPendingRef.current != null) {
      cancelAnimationFrame(rafPendingRef.current);
      rafPendingRef.current = null;
    }
  }, []);

  const pushDelta = useCallback((c: string, a: string, text: string) => pushBufferedDelta(stateRef.current, c, a, text), []);
  const resetStreamingMessage = useCallback((c: string, a: string) => {
    clearPendingBufferFor(stateRef.current, c, a);
    updateAssistantField(stateRef.current.setMessages, c, a, { text: '', streaming: true });
  }, []);
  const replaceStreamingMessage = useCallback((c: string, a: string, text: string) => replaceBufferedMessage(stateRef.current, c, a, text), []);
  const finalizeStreamingMessage = useCallback((c: string, a: string) => finalizeBufferedMessage(stateRef.current, c, a), []);
  const appendMirrorDelta = useCallback((c: string, a: string, text: string) => appendMirrorMessageDelta(stateRef.current.setMessages, c, a, text), []);
  const applySources = useCallback((c: string, a: string, sources: GroundingSource[]) => applyStreamSources(stateRef.current, c, a, sources), []);
  const attachImages = useCallback((c: string, a: string, images: string[]) => attachStreamImages(stateRef.current, c, a, images), []);
  const clearPendingSources = useCallback((c: string, a: string) => clearPendingSourcesFor(stateRef.current, c, a), []);

  return {
    pushDelta, resetStreamingMessage, replaceStreamingMessage, finalizeStreamingMessage,
    appendMirrorDelta, applySources, attachImages, clearPendingSources,
  };
}

function handlePortDone(m: Extract<ChatStreamPortMessage, { type: 'DONE' }>, ctx: StreamPortContext): void {
  const imgs = Array.isArray(m.images) ? m.images : [];
  ctx.finalizeStreamingMessage(ctx.chatId, ctx.assistantId);
  if (imgs.length) ctx.attachImages(ctx.chatId, ctx.assistantId, imgs);
  ctx.finish();
  safeDisconnectPort(ctx.port);
  void ctx.reconcileHistory(ctx.chatId);
}

function handlePortError(m: Extract<ChatStreamPortMessage, { type: 'ERROR' }>, ctx: StreamPortContext): void {
  ctx.finalizeStreamingMessage(ctx.chatId, ctx.assistantId);
  const rawErr = m.error || 'Error — check Settings.';
  ctx.setMessages((prev) => ({
    ...prev,
    [ctx.chatId]: [...(prev[ctx.chatId] || []), { id: uid(), role: 'system' as const, text: rawErr, error: rawErr }],
  }));
  ctx.finish();
  safeDisconnectPort(ctx.port);
  void ctx.reconcileHistory(ctx.chatId);
}

type PortHandlerMap = {
  [K in ChatStreamPortMessage['type']]: (
    m: Extract<ChatStreamPortMessage, { type: K }>,
    ctx: StreamPortContext
  ) => void;
};

const PORT_MESSAGE_HANDLERS: PortHandlerMap = {
  STATUS: (m, ctx) => ctx.setThinkingStatus((prev) => ({ ...prev, [ctx.chatId]: translateChatStatus(m.text) })),
  RESET: (_m, ctx) => ctx.resetStreamingMessage(ctx.chatId, ctx.assistantId),
  REPLACE: (m, ctx) => {
    clearThinkingIfSet(ctx.setThinkingStatus, ctx.chatId);
    ctx.replaceStreamingMessage(ctx.chatId, ctx.assistantId, m.text || '');
  },
  FOLLOWUPS: (m, ctx) => ctx.setFollowUps((prev) => ({ ...prev, [ctx.chatId]: m.items || [] })),
  SOURCES: (m, ctx) => ctx.applySources(ctx.chatId, ctx.assistantId, m.sources as GroundingSource[]),
  REASONING: (m, ctx) => ctx.setReasoning((prev) => ({ ...prev, [ctx.chatId]: (prev[ctx.chatId] || '') + (m.text || '') })),
  DELTA: (m, ctx) => {
    clearThinkingIfSet(ctx.setThinkingStatus, ctx.chatId);
    ctx.pushDelta(ctx.chatId, ctx.assistantId, m.text);
  },
  DONE: handlePortDone,
  ERROR: handlePortError,
};

function dispatchPortMessage(m: ChatStreamPortMessage | undefined, ctx: StreamPortContext): void {
  if (!m?.type) return;
  const handler = PORT_MESSAGE_HANDLERS[m.type] as ((msg: ChatStreamPortMessage, c: StreamPortContext) => void) | undefined;
  handler?.(m, ctx);
}

async function reconcilePersistedUserIds(
  setMessages: SetMessagesFn,
  streamingChatsRef: MutableRefObject<Set<string>>,
  chatId: string
): Promise<void> {
  if (streamingChatsRef.current.has(chatId)) return;
  const res = await msg('GET_CHAT_HISTORY', { chatId });
  if (!res.success || !Array.isArray(res.messages) || streamingChatsRef.current.has(chatId)) return;
  const persisted = res.messages as ChatMessage[];
  setMessages((prev) => {
    const updated = reconcileUserMessageIds(prev[chatId] || [], persisted);
    return updated ? { ...prev, [chatId]: updated } : prev;
  });
}

async function truncatePersistedFrom(
  chatId: string,
  localList: ChatMessage[],
  fromId: string
): Promise<Record<string, unknown>> {
  const direct = await msg('TRUNCATE_CHAT_FROM', { chatId, messageId: fromId });
  if (!direct?.success || direct.found !== false) return direct;
  const histRes = await msg('GET_CHAT_HISTORY', { chatId });
  if (!histRes?.success || !Array.isArray(histRes.messages)) {
    return { success: false, error: histRes?.error || 'Could not load chat history' };
  }
  const persistedId = findPersistedMessageId(localList, fromId, histRes.messages as ChatMessage[]);
  if (!persistedId || persistedId === fromId) return direct;
  return msg('TRUNCATE_CHAT_FROM', { chatId, messageId: persistedId });
}

interface StartPortStreamArgs {
  chatId: string;
  streamPortName: string;
  startPayload: Record<string, unknown>;
  activePortsRef: MutableRefObject<Map<string, ActiveChatPort>>;
  streamingChatsRef: MutableRefObject<Set<string>>;
  setMessages: SetMessagesFn;
  setGenerating: SetBoolMapFn;
  setThinkingStatus: SetStringMapFn;
  setReasoning: SetStringMapFn;
  setFollowUps: SetStringsMapFn;
  buffer: StreamBufferControls;
}

function createPortFinishHandler(
  args: StartPortStreamArgs,
  assistantId: string,
  port: chrome.runtime.Port,
  resolve: () => void
): () => void {
  const { chatId, activePortsRef, streamingChatsRef, setGenerating, setThinkingStatus, buffer } = args;
  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    streamingChatsRef.current.delete(chatId);
    buffer.finalizeStreamingMessage(chatId, assistantId);
    buffer.clearPendingSources(chatId, assistantId);
    setGenerating((prev) => (prev[chatId] ? { ...prev, [chatId]: false } : prev));
    clearThinkingIfSet(setThinkingStatus, chatId);
    if (activePortsRef.current.get(chatId)?.port === port) activePortsRef.current.delete(chatId);
    resolve();
  };
}

function resetStreamUiState(args: StartPortStreamArgs): void {
  const { chatId, setGenerating, setReasoning, setFollowUps } = args;
  setGenerating((prev) => ({ ...prev, [chatId]: true }));
  setReasoning((prev) => (prev[chatId] ? { ...prev, [chatId]: '' } : prev));
  setFollowUps((prev) => (prev[chatId]?.length ? { ...prev, [chatId]: [] } : prev));
}

function handlePortStartFailure(
  args: StartPortStreamArgs,
  err: unknown,
  port: chrome.runtime.Port | undefined,
  finish: (() => void) | undefined,
  resolve: () => void
): void {
  const errMsg = err instanceof Error ? err.message : String(err || 'Stream connection error');
  args.setMessages((prev) => ({
    ...prev,
    [args.chatId]: [...(prev[args.chatId] || []), { id: uid(), role: 'system' as const, text: errMsg, error: errMsg }],
  }));
  if (finish) {
    finish();
    if (port) safeDisconnectPort(port);
    return;
  }
  args.streamingChatsRef.current.delete(args.chatId);
  args.setGenerating((prev) => (prev[args.chatId] ? { ...prev, [args.chatId]: false } : prev));
  clearThinkingIfSet(args.setThinkingStatus, args.chatId);
  resolve();
}

function startPortStream(args: StartPortStreamArgs): Promise<void> {
  return new Promise<void>((resolve) => {
    const { chatId, streamPortName, startPayload, activePortsRef, streamingChatsRef, buffer } = args;
    const prior = activePortsRef.current.get(chatId);
    if (prior) {
      prior.finish();
      safeDisconnectPort(prior.port);
    }

    const assistantId = uid();
    resetStreamUiState(args);
    streamingChatsRef.current.add(chatId);

    if (typeof chrome === 'undefined' || !chrome.runtime?.connect) {
      args.setGenerating((prev) => ({ ...prev, [chatId]: false }));
      streamingChatsRef.current.delete(chatId);
      resolve();
      return;
    }

    let port: chrome.runtime.Port | undefined;
    let finish: (() => void) | undefined;
    try {
      port = chrome.runtime.connect({ name: streamPortName });
      finish = createPortFinishHandler(args, assistantId, port, resolve);
      activePortsRef.current.set(chatId, { port, finish });

      const ctx: StreamPortContext = {
        chatId, assistantId, port, finish,
        reconcileHistory: (cid) => reconcilePersistedUserIds(args.setMessages, streamingChatsRef, cid),
        setMessages: args.setMessages, setThinkingStatus: args.setThinkingStatus,
        setFollowUps: args.setFollowUps, setReasoning: args.setReasoning,
        pushDelta: buffer.pushDelta, resetStreamingMessage: buffer.resetStreamingMessage,
        replaceStreamingMessage: buffer.replaceStreamingMessage, finalizeStreamingMessage: buffer.finalizeStreamingMessage,
        applySources: buffer.applySources, attachImages: buffer.attachImages,
      };
      port.onMessage.addListener((m: ChatStreamPortMessage) => dispatchPortMessage(m, ctx));
      port.onDisconnect.addListener(finish);
      port.postMessage(startPayload);
    } catch (err) {
      handlePortStartFailure(args, err, port, finish, resolve);
    }
  });
}

interface ChatActionCtx extends UseChatStreamArgs {
  generating: Record<string, boolean>;
  setGenerating: SetBoolMapFn;
  setThinkingStatus: SetStringMapFn;
  setReasoning: SetStringMapFn;
  setFollowUps: SetStringsMapFn;
  setInput: React.Dispatch<React.SetStateAction<string>>;
  setPendingImage: React.Dispatch<React.SetStateAction<string | null>>;
  activePortsRef: MutableRefObject<Map<string, ActiveChatPort>>;
  streamingChatsRef: MutableRefObject<Set<string>>;
  mirrorStreamRef: MutableRefObject<Record<string, string>>;
  queuedRef: MutableRefObject<Record<string, QueuedChatItem[]>>;
  buffer: StreamBufferControls;
}

async function runLoadChatHistory(setMessages: SetMessagesFn, chatId: string): Promise<void> {
  const res = await msg('GET_CHAT_HISTORY', { chatId });
  if (!res.success || !Array.isArray(res.messages)) return;
  const loaded = normalizeHistoryMessages(res.messages as unknown[]);
  setMessages((prev) => ({
    ...prev,
    [chatId]: mergeLoadedChatHistory(loaded, prev[chatId] || []),
  }));
}

function runResumeMirror(ctx: ChatActionCtx, chatId: string): void {
  if (!chatId || ctx.streamingChatsRef.current.has(chatId) || ctx.mirrorStreamRef.current[chatId]) return;
  if (typeof chrome === 'undefined' || !chrome.runtime) return;
  msg('GET_CHAT_STREAM', { chatId }).then((r) => {
    if (!r?.generating || ctx.streamingChatsRef.current.has(chatId) || ctx.mirrorStreamRef.current[chatId]) return;
    const aId = uid();
    ctx.mirrorStreamRef.current[chatId] = aId;
    ctx.setGenerating((prev) => ({ ...prev, [chatId]: true }));
    if (r.full) ctx.buffer.appendMirrorDelta(chatId, aId, r.full as string);
  }).catch(() => {});
}

function runSendCommandOverStream(ctx: ChatActionCtx, userQuery: string, label: string, systemPrompt: string): void {
  const prompt = `[${label}] ${userQuery}`;
  ctx.setMessages((prev) => ({
    ...prev,
    [ctx.activeChatId]: [...(prev[ctx.activeChatId] || []), { id: uid(), role: 'user', text: prompt }],
  }));
  void startPortStream({
    chatId: ctx.activeChatId, streamPortName: ctx.streamPortName, activePortsRef: ctx.activePortsRef,
    streamingChatsRef: ctx.streamingChatsRef, setMessages: ctx.setMessages, setGenerating: ctx.setGenerating,
    setThinkingStatus: ctx.setThinkingStatus, setReasoning: ctx.setReasoning, setFollowUps: ctx.setFollowUps,
    buffer: ctx.buffer,
    startPayload: {
      type: 'START', chatId: ctx.activeChatId, projectId: ctx.activeProjectId,
      prompt, systemPromptOverride: systemPrompt, includePageContext: ctx.includePageContext,
    },
  });
}

interface ChatStreamRequest {
  chatId: string;
  projectId: string;
  messageText: string;
  forcePageContext: boolean;
  existingUserMsgId?: string;
  imageDataUrl?: string;
  allowImageOutput?: boolean;
}

function executeChatStream(ctx: ChatActionCtx, req: ChatStreamRequest): Promise<void> {
  const { chatId, projectId, messageText, forcePageContext, existingUserMsgId, imageDataUrl, allowImageOutput } = req;
  if (existingUserMsgId) {
    updateAssistantField(ctx.setMessages, chatId, existingUserMsgId, { queued: false });
  } else {
    const bubbleText = forcePageContext ? `[📄 Current Page] ${messageText}` : messageText;
    ctx.setMessages((prev) => ({
      ...prev,
      [chatId]: [...(prev[chatId] || []), { id: uid(), role: 'user' as const, text: bubbleText, ...(imageDataUrl ? { images: [imageDataUrl] } : {}) }],
    }));
  }
  return startPortStream({
    chatId, streamPortName: ctx.streamPortName, activePortsRef: ctx.activePortsRef,
    streamingChatsRef: ctx.streamingChatsRef, setMessages: ctx.setMessages, setGenerating: ctx.setGenerating,
    setThinkingStatus: ctx.setThinkingStatus, setReasoning: ctx.setReasoning, setFollowUps: ctx.setFollowUps,
    buffer: ctx.buffer,
    startPayload: {
      type: 'START', prompt: messageText, chatId, projectId,
      includePageContext: ctx.includePageContext || forcePageContext, sourceMode: ctx.sourceMode,
      ...(imageDataUrl ? { imageDataUrl } : {}), ...(allowImageOutput ? { allowImageOutput: true } : {}),
    },
  });
}

async function runDrainQueue(ctx: ChatActionCtx, projectId: string): Promise<void> {
  for (const chatId of Object.keys(ctx.queuedRef.current)) {
    const items = ctx.queuedRef.current[chatId] || [];
    const mine = items.filter((it) => it.projectId === projectId);
    if (mine.length === 0) continue;
    ctx.queuedRef.current[chatId] = items.filter((it) => it.projectId !== projectId);
    for (const it of mine) {
      await executeChatStream(ctx, {
        chatId, projectId, messageText: it.text, forcePageContext: it.forcePageContext,
        existingUserMsgId: it.id, imageDataUrl: it.imageDataUrl, allowImageOutput: it.allowImageOutput,
      }).catch(() => {});
    }
  }
}

async function runCancelTask(ctx: ChatActionCtx): Promise<void> {
  const chatId = ctx.activeChatId;
  if (ctx.generating[chatId] || ctx.activePortsRef.current.has(chatId)) {
    const active = ctx.activePortsRef.current.get(chatId);
    if (active) {
      active.finish();
      safeDisconnectPort(active.port);
    } else {
      const mirrorId = ctx.mirrorStreamRef.current[chatId];
      if (mirrorId) {
        ctx.buffer.finalizeStreamingMessage(chatId, mirrorId);
        delete ctx.mirrorStreamRef.current[chatId];
      }
      clearThinkingIfSet(ctx.setThinkingStatus, chatId);
    }
    await msg('CANCEL_TASK', { chatId });
    ctx.setGenerating((prev) => (prev[chatId] ? { ...prev, [chatId]: false } : prev));
  }
  if (ctx.researching[ctx.activeProjectId]) {
    await msg('CANCEL_TASK', { projectId: ctx.activeProjectId });
    ctx.setResearching((prev) => ({ ...prev, [ctx.activeProjectId]: false }));
  }
}

async function runRerunFrom(
  ctx: ChatActionCtx,
  fromId: string,
  questionText: string,
  opts?: { forcePageContext?: boolean; imageDataUrl?: string }
): Promise<void> {
  if (!ctx.activeChatId || !ctx.activeProjectId || ctx.generating[ctx.activeChatId]) return;
  const chatId = ctx.activeChatId;
  const localList = ctx.messages[chatId] || [];
  const res = await truncatePersistedFrom(chatId, localList, fromId);
  if (!res?.success || res.found === false) {
    ctx.showToast('error', truncateErrorMessage(res));
    return;
  }
  truncateChatMessages(ctx.setMessages, chatId, fromId);
  await executeChatStream(ctx, {
    chatId,
    projectId: ctx.activeProjectId,
    messageText: questionText,
    forcePageContext: Boolean(opts?.forcePageContext),
    ...(opts?.imageDataUrl ? { imageDataUrl: opts.imageDataUrl } : {}),
  });
}

async function runCancelAndEdit(ctx: ChatActionCtx, msgId: string): Promise<void> {
  if (!ctx.activeChatId) return;
  const chatId = ctx.activeChatId;
  const localList = ctx.messages[chatId] || [];
  const target = localList.find((m) => m.id === msgId);
  if (!target) return;
  await runCancelTask(ctx);
  const res = await truncatePersistedFrom(chatId, localList, msgId);
  if (!res?.success) {
    ctx.showToast('error', truncateErrorMessage(res));
    return;
  }
  truncateChatMessages(ctx.setMessages, chatId, msgId);
  const parsed = parseRerunUserMessage(target);
  ctx.setInput(parsed.questionText);
  if (parsed.imageDataUrl) ctx.setPendingImage(parsed.imageDataUrl);
}

async function runClearChat(ctx: ChatActionCtx): Promise<void> {
  if (!ctx.activeChatId) return;
  await msg('CLEAR_CHAT_HISTORY', { chatId: ctx.activeChatId });
  ctx.setMessages((prev) => ({ ...prev, [ctx.activeChatId]: [] }));
  ctx.setFollowUps((prev) => (prev[ctx.activeChatId]?.length ? { ...prev, [ctx.activeChatId]: [] } : prev));
  ctx.setReasoning((prev) => (prev[ctx.activeChatId] ? { ...prev, [ctx.activeChatId]: '' } : prev));
  ctx.showToast('success', 'Chat cleared');
}

function runUnqueueMessage(ctx: ChatActionCtx, msgId: string): void {
  const item = (ctx.queuedRef.current[ctx.activeChatId] || []).find((it) => it.id === msgId);
  ctx.queuedRef.current[ctx.activeChatId] = (ctx.queuedRef.current[ctx.activeChatId] || []).filter((it) => it.id !== msgId);
  ctx.setMessages((prev) => ({ ...prev, [ctx.activeChatId]: (prev[ctx.activeChatId] || []).filter((m) => m.id !== msgId) }));
  if (item) {
    ctx.setInput(item.text);
    if (item.imageDataUrl) ctx.setPendingImage(item.imageDataUrl);
  }
}

async function runRetryLast(ctx: ChatActionCtx): Promise<void> {
  const list = ctx.messages[ctx.activeChatId] || [];
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].role === 'user') {
      const { questionText, forcePageContext, imageDataUrl } = parseRerunUserMessage(list[i]);
      await runRerunFrom(ctx, list[i].id, questionText, { forcePageContext, imageDataUrl });
      return;
    }
  }
  ctx.showToast('error', 'Nothing to retry yet.');
}

async function runRegenerateAnswer(ctx: ChatActionCtx, assistantId: string): Promise<void> {
  const q = findPriorQuestion(ctx.messages[ctx.activeChatId] || [], assistantId);
  if (!q) { ctx.showToast('error', 'No question found to regenerate from.'); return; }
  const { questionText, forcePageContext, imageDataUrl } = parseRerunUserMessage(q);
  await runRerunFrom(ctx, q.id, questionText, { forcePageContext, imageDataUrl });
}

function useChatCallbacks(ctxRef: MutableRefObject<ChatActionCtx>) {
  const loadChatHistory = useCallback((chatId: string) => runLoadChatHistory(ctxRef.current.setMessages, chatId), [ctxRef]);
  const resumeMirror = useCallback((chatId: string) => runResumeMirror(ctxRef.current, chatId), [ctxRef]);
  const sendCommandOverStream = useCallback((q: string, label: string, prompt: string) => runSendCommandOverStream(ctxRef.current, q, label, prompt), [ctxRef]);
  const runChatStream = useCallback(
    (cid: string, pid: string, txt: string, force: boolean, existingId?: string, opts?: { imageDataUrl?: string; allowImageOutput?: boolean }) =>
      executeChatStream(ctxRef.current, {
        chatId: cid, projectId: pid, messageText: txt, forcePageContext: force,
        existingUserMsgId: existingId, imageDataUrl: opts?.imageDataUrl, allowImageOutput: opts?.allowImageOutput,
      }),
    [ctxRef]
  );
  const cancelTask = useCallback(() => runCancelTask(ctxRef.current), [ctxRef]);
  const regenerateAnswer = useCallback((id: string) => runRegenerateAnswer(ctxRef.current, id), [ctxRef]);
  const editAndRerun = useCallback((id: string, text: string) => { const t = text.trim(); if (t) return runRerunFrom(ctxRef.current, id, t); return Promise.resolve(); }, [ctxRef]);
  const retryLast = useCallback(() => runRetryLast(ctxRef.current), [ctxRef]);
  const cancelAndEdit = useCallback((id: string) => runCancelAndEdit(ctxRef.current, id), [ctxRef]);
  const clearChat = useCallback(() => runClearChat(ctxRef.current), [ctxRef]);
  const unqueueMessage = useCallback((id: string) => runUnqueueMessage(ctxRef.current, id), [ctxRef]);

  return {
    loadChatHistory, resumeMirror, sendCommandOverStream, runChatStream,
    cancelTask, regenerateAnswer, editAndRerun, retryLast, cancelAndEdit, clearChat, unqueueMessage,
  };
}

export function useChatStream(args: UseChatStreamArgs) {
  const [input, setInput] = useState('');
  const inputRef = useRef(input);
  inputRef.current = input;
  const [pendingImage, setPendingImage] = useState<string | null>(null);
  const pendingImageRef = useRef<string | null>(null);
  useEffect(() => { pendingImageRef.current = pendingImage; }, [pendingImage]);

  const [generating, setGenerating] = useState<Record<string, boolean>>({});
  const [thinkingStatus, setThinkingStatus] = useState<Record<string, string>>({});
  const [reasoning, setReasoning] = useState<Record<string, string>>({});
  const [followUps, setFollowUps] = useState<Record<string, string[]>>({});
  const activePortsRef = useRef<Map<string, ActiveChatPort>>(new Map());
  const streamingChatsRef = useRef<Set<string>>(new Set());
  const mirrorStreamRef = useRef<Record<string, string>>({});
  const queuedRef = useRef<Record<string, QueuedChatItem[]>>({});
  const drainQueueRef = useRef<(projectId: string) => void>(() => {});
  const buffer = useStreamDeltaBuffer(args.setMessages);

  const ctxRef = useRef<ChatActionCtx>({
    ...args, generating, setGenerating, setThinkingStatus, setReasoning, setFollowUps,
    setInput, setPendingImage, activePortsRef, streamingChatsRef, mirrorStreamRef, queuedRef, buffer,
  });
  ctxRef.current = {
    ...args, generating, setGenerating, setThinkingStatus, setReasoning, setFollowUps,
    setInput, setPendingImage, activePortsRef, streamingChatsRef, mirrorStreamRef, queuedRef, buffer,
  };
  drainQueueRef.current = (projectId: string) => { void runDrainQueue(ctxRef.current, projectId); };

  const callbacks = useChatCallbacks(ctxRef);
  const { pushDelta, resetStreamingMessage, replaceStreamingMessage, finalizeStreamingMessage, appendMirrorDelta } = buffer;
  return {
    input, setInput, inputRef, pendingImage, setPendingImage, pendingImageRef,
    generating, setGenerating, thinkingStatus, reasoning, setReasoning, followUps, setFollowUps,
    streamingChatsRef, mirrorStreamRef, queuedRef, drainQueueRef,
    pushDelta, resetStreamingMessage, replaceStreamingMessage, finalizeStreamingMessage, appendMirrorDelta,
    ...callbacks,
  };
}
