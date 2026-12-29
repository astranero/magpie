import { useEffect, useRef, type MutableRefObject } from 'react';
import { consumePendingAskPrompt } from '../../lib/ask-selection';
import { detectBrowserTarget } from '../../lib/browser-compat';
import type { RUNTIME_ACTION } from '../../lib/messages';
import { isExtensionOriginSender, type RuntimeSenderLike } from '../../lib/sender-guard';
import type { ChatMessage } from '../types';
import { msg, uid, type ShowToastFn } from './sidepanelUtils';

type SetMessagesFn = React.Dispatch<React.SetStateAction<Record<string, ChatMessage[]>>>;
type SetBoolMapFn = React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
type SetStringMapFn = React.Dispatch<React.SetStateAction<Record<string, string>>>;
type SetStringsMapFn = React.Dispatch<React.SetStateAction<Record<string, string[]>>>;

export interface UseRuntimeBridgeArgs {
  researching: Record<string, boolean>;
  setResearching: SetBoolMapFn;
  setResearchLogs: SetStringsMapFn;
  researchStartedAtRef: MutableRefObject<Record<string, number>>;
  setMessages: SetMessagesFn;
  setGenerating: SetBoolMapFn;
  setFollowUps: SetStringsMapFn;
  setReasoning: SetStringMapFn;
  setSyncStatus: React.Dispatch<React.SetStateAction<string>>;
  loadChatHistory: (chatId: string) => Promise<void>;
  loadDocuments: (projectId: string) => Promise<void>;
  streamingChatsRef: MutableRefObject<Set<string>>;
  mirrorStreamRef: MutableRefObject<Record<string, string>>;
  appendMirrorDelta: (chatId: string, aId: string, text: string) => void;
  finalizeStreamingMessage: (chatId: string, assistantId: string) => void;
  resetStreamingMessage: (chatId: string, assistantId: string) => void;
  replaceStreamingMessage: (chatId: string, assistantId: string, nextText: string) => void;
  drainQueueRef: MutableRefObject<(projectId: string) => void>;
  showToast: ShowToastFn;
  onPrefillChat?: (text: string) => void;
  runtimeAction: typeof RUNTIME_ACTION;
}

export interface RuntimeMessagePayload {
  action?: string;
  chatId?: string;
  projectId?: string;
  tabId?: number;
  generating?: boolean;
  prompt?: string;
  text?: string;
  items?: string[];
  status?: string;
  error?: string;
  cancelled?: boolean;
}

export interface BridgeRuntimeRefs {
  ctxRef: MutableRefObject<UseRuntimeBridgeArgs>;
  logBufferRef: MutableRefObject<Record<string, string[]>>;
  logFlushTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>;
  doneGuardRef: MutableRefObject<Record<string, number>>;
  panelTabIdRef?: MutableRefObject<number | null>;
}

export function restoreResearchStatus(
  setResearchLogs: SetStringsMapFn,
  setResearching: SetBoolMapFn
): void {
  msg('GET_RESEARCH_STATUS')
    .then((res) => {
      const job = res?.job as { projectId?: string; logs?: string[] } | undefined;
      if (!res?.success || !job?.projectId) return;
      const pid = job.projectId;
      if (Array.isArray(job.logs) && job.logs.length > 0) {
        setResearchLogs((prev) => ({ ...prev, [pid]: job.logs! }));
      }
      if (res.running) {
        setResearching((prev) => ({ ...prev, [pid]: true }));
      }
    })
    .catch(() => {});
}

function handleChatStateMsg(m: RuntimeMessagePayload, refs: BridgeRuntimeRefs): void {
  const ctx = refs.ctxRef.current;
  const chatId = m.chatId;
  if (!chatId || ctx.streamingChatsRef.current.has(chatId)) return;
  if (m.generating) {
    ctx.mirrorStreamRef.current[chatId] = uid();
    ctx.setMessages((prev) => ({
      ...prev,
      [chatId]: [...(prev[chatId] || []), { id: uid(), role: 'user' as const, text: m.prompt || '' }],
    }));
    ctx.setGenerating((prev) => ({ ...prev, [chatId]: true }));
    return;
  }
  const aId = ctx.mirrorStreamRef.current[chatId];
  if (aId) ctx.finalizeStreamingMessage(chatId, aId);
  delete ctx.mirrorStreamRef.current[chatId];
  ctx.setGenerating((prev) => ({ ...prev, [chatId]: false }));
  void ctx.loadChatHistory(chatId);
}

function handleChatDeltaMsg(m: RuntimeMessagePayload, refs: BridgeRuntimeRefs): void {
  const ctx = refs.ctxRef.current;
  const chatId = m.chatId;
  if (!chatId || ctx.streamingChatsRef.current.has(chatId)) return;
  let aId = ctx.mirrorStreamRef.current[chatId];
  if (!aId) {
    aId = uid();
    ctx.mirrorStreamRef.current[chatId] = aId;
    ctx.setGenerating((prev) => ({ ...prev, [chatId]: true }));
  }
  ctx.appendMirrorDelta(chatId, aId, m.text || '');
}

function handleChatFollowupsMsg(m: RuntimeMessagePayload, refs: BridgeRuntimeRefs): void {
  const ctx = refs.ctxRef.current;
  if (!m.chatId || ctx.streamingChatsRef.current.has(m.chatId)) return;
  ctx.setFollowUps((prev) => ({ ...prev, [m.chatId!]: m.items || [] }));
}

function handleChatReasoningMsg(m: RuntimeMessagePayload, refs: BridgeRuntimeRefs): void {
  const ctx = refs.ctxRef.current;
  if (!m.chatId || ctx.streamingChatsRef.current.has(m.chatId)) return;
  ctx.setReasoning((prev) => ({ ...prev, [m.chatId!]: (prev[m.chatId!] || '') + (m.text || '') }));
}

function handleChatResetMsg(m: RuntimeMessagePayload, refs: BridgeRuntimeRefs): void {
  const ctx = refs.ctxRef.current;
  if (!m.chatId || ctx.streamingChatsRef.current.has(m.chatId)) return;
  const aId = ctx.mirrorStreamRef.current[m.chatId];
  if (aId) ctx.resetStreamingMessage(m.chatId, aId);
}

function handleChatReplaceMsg(m: RuntimeMessagePayload, refs: BridgeRuntimeRefs): void {
  const ctx = refs.ctxRef.current;
  const chatId = m.chatId;
  if (!chatId || ctx.streamingChatsRef.current.has(chatId)) return;
  let aId = ctx.mirrorStreamRef.current[chatId];
  if (!aId) {
    aId = uid();
    ctx.mirrorStreamRef.current[chatId] = aId;
  }
  ctx.replaceStreamingMessage(chatId, aId, m.text || '');
}

function handleSyncProgressMsg(m: RuntimeMessagePayload, refs: BridgeRuntimeRefs): void {
  refs.ctxRef.current.setSyncStatus(m.text || '');
}

function shouldAcceptPrefill(m: RuntimeMessagePayload, refs: BridgeRuntimeRefs): boolean {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
  const myTabId = refs.panelTabIdRef?.current;
  if (
    typeof m.tabId === 'number' &&
    typeof myTabId === 'number' &&
    detectBrowserTarget() !== 'firefox' &&
    m.tabId !== myTabId
  ) {
    return false;
  }
  return true;
}

function handlePrefillChatMsg(m: RuntimeMessagePayload, refs: BridgeRuntimeRefs): void {
  if (!m.text || !shouldAcceptPrefill(m, refs)) return;
  const expectedTabId = detectBrowserTarget() === 'firefox' ? undefined : m.tabId;
  void consumePendingAskPrompt(expectedTabId).catch(() => {});
  refs.ctxRef.current.onPrefillChat?.(m.text);
}

function flushPendingResearchLogs(
  pending: Record<string, string[]>,
  setResearchLogs: SetStringsMapFn,
  setResearching: SetBoolMapFn
): void {
  const activeEntries = Object.entries(pending).filter(([, lines]) => lines.length > 0);
  if (activeEntries.length === 0) return;
  setResearchLogs((prev) => {
    const next = { ...prev };
    for (const [pid, lines] of activeEntries) {
      next[pid] = [...(next[pid] || []), ...lines].slice(-300);
    }
    return next;
  });
  setResearching((prev) => {
    let changed = false;
    const next = { ...prev };
    for (const [pid] of activeEntries) {
      if (!next[pid]) { next[pid] = true; changed = true; }
    }
    return changed ? next : prev;
  });
}

function drainBufferedProjectLogs(refs: BridgeRuntimeRefs, projectId: string): string[] {
  const buffered = refs.logBufferRef.current[projectId] || [];
  delete refs.logBufferRef.current[projectId];
  if (Object.keys(refs.logBufferRef.current).length === 0 && refs.logFlushTimerRef.current !== null) {
    clearTimeout(refs.logFlushTimerRef.current);
    refs.logFlushTimerRef.current = null;
  }
  return buffered;
}

function handleResearchLogMsg(m: RuntimeMessagePayload, refs: BridgeRuntimeRefs): void {
  if (!m.projectId || !m.status) return;
  (refs.logBufferRef.current[m.projectId] ||= []).push(m.status);
  if (refs.logFlushTimerRef.current !== null) return;
  refs.logFlushTimerRef.current = setTimeout(() => {
    refs.logFlushTimerRef.current = null;
    const pending = refs.logBufferRef.current;
    refs.logBufferRef.current = {};
    flushPendingResearchLogs(pending, refs.ctxRef.current.setResearchLogs, refs.ctxRef.current.setResearching);
  }, 300);
}

function markLastStartedPlanFailed(setMessages: SetMessagesFn, chatId: string, errText: string): void {
  setMessages((prev) => {
    const list = prev[chatId] || [];
    const revIdx = [...list].reverse().findIndex((x) => x.plan && x.plan.status === 'started');
    if (revIdx === -1) return prev;
    const realIdx = list.length - 1 - revIdx;
    const copy = [...list];
    copy[realIdx] = { ...copy[realIdx], plan: { ...copy[realIdx].plan!, status: 'failed', error: errText } };
    return { ...prev, [chatId]: copy };
  });
}

function formatResearchDoneOutcome(m: RuntimeMessagePayload): { logLine: string; toastType: 'info' | 'error' | 'success'; toastText: string } {
  if (m.cancelled) return { logLine: '[STOPPED] Research cancelled.', toastType: 'info', toastText: 'Research cancelled' };
  if (m.error) return { logLine: `[ERROR] Research failed: ${m.error}`, toastType: 'error', toastText: `Research failed: ${m.error}` };
  return { logLine: '[SUCCESS] Deep research complete — results added to chat.', toastType: 'success', toastText: 'Deep research complete!' };
}

function handleResearchDoneMsg(m: RuntimeMessagePayload, refs: BridgeRuntimeRefs): void {
  const ctx = refs.ctxRef.current;
  const projectId = m.projectId;
  if (!projectId) return;
  const buffered = drainBufferedProjectLogs(refs, projectId);
  ctx.setResearching((prev) => ({ ...prev, [projectId]: false }));
  const now = Date.now();
  if (now - (refs.doneGuardRef.current[projectId] || 0) < 4000) {
    if (buffered.length > 0) {
      ctx.setResearchLogs((prev) => ({ ...prev, [projectId]: [...(prev[projectId] || []), ...buffered].slice(-300) }));
    }
    return;
  }
  refs.doneGuardRef.current[projectId] = now;

  if (m.chatId && (m.error || m.cancelled)) {
    markLastStartedPlanFailed(ctx.setMessages, m.chatId, String(m.error || 'Cancelled'));
  }
  if (m.chatId) void ctx.loadChatHistory(m.chatId);
  void ctx.loadDocuments(projectId);

  const outcome = formatResearchDoneOutcome(m);
  ctx.setResearchLogs((prev) => ({
    ...prev,
    [projectId]: [...(prev[projectId] || []), ...buffered, outcome.logLine].slice(-300),
  }));
  ctx.showToast(outcome.toastType, outcome.toastText);
  ctx.drainQueueRef.current(projectId);
}

export type RuntimeActionHandler = (m: RuntimeMessagePayload, refs: BridgeRuntimeRefs) => void;

export function buildRuntimeActionMap(actions: typeof RUNTIME_ACTION): Map<string, RuntimeActionHandler> {
  return new Map<string, RuntimeActionHandler>([
    [actions.CHAT_STATE, handleChatStateMsg],
    [actions.CHAT_DELTA, handleChatDeltaMsg],
    [actions.SYNC_PROGRESS, handleSyncProgressMsg],
    [actions.CHAT_FOLLOWUPS, handleChatFollowupsMsg],
    [actions.CHAT_REASONING, handleChatReasoningMsg],
    [actions.CHAT_RESET, handleChatResetMsg],
    [actions.CHAT_REPLACE, handleChatReplaceMsg],
    [actions.DEEP_RESEARCH_LOG, handleResearchLogMsg],
    [actions.DEEP_RESEARCH_DONE, handleResearchDoneMsg],
    [actions.PREFILL_CHAT_INPUT, handlePrefillChatMsg],
  ]);
}

export function dispatchRuntimeBridgeMessage(
  m: RuntimeMessagePayload | undefined,
  sender: RuntimeSenderLike | undefined,
  extensionId: string,
  actionMap: Map<string, RuntimeActionHandler>,
  refs: BridgeRuntimeRefs
): boolean {
  if (!isExtensionOriginSender(sender, extensionId)) return false;
  if (!m?.action) return false;
  const handler = actionMap.get(m.action);
  if (!handler) return false;
  handler(m, refs);
  return true;
}

const LIFECYCLE_RECONNECT_INITIAL_MS = 1_000;
const LIFECYCLE_RECONNECT_MAX_MS = 30_000;
const LIFECYCLE_STABLE_MS = 5_000;

interface LifecyclePortState {
  port: chrome.runtime.Port | null;
  timer: ReturnType<typeof setTimeout> | null;
  retryDelayMs: number;
  connectedAt: number;
  tabId: number | null;
  disposed: boolean;
}

function isRuntimeContextValid(): boolean {
  if (typeof chrome === 'undefined' || typeof chrome.runtime?.connect !== 'function') return false;
  return !('id' in chrome.runtime) || Boolean(chrome.runtime.id);
}

function scheduleLifecycleReconnect(state: LifecyclePortState): void {
  if (state.disposed || state.timer !== null || state.tabId === null || !isRuntimeContextValid()) return;
  const delay = state.retryDelayMs;
  state.retryDelayMs = Math.min(state.retryDelayMs * 2, LIFECYCLE_RECONNECT_MAX_MS);
  state.timer = setTimeout(() => {
    state.timer = null;
    if (!state.disposed && state.tabId !== null) openLifecyclePort(state, state.tabId);
  }, delay);
}

function openLifecyclePort(state: LifecyclePortState, tabId: number): void {
  if (state.disposed || !isRuntimeContextValid()) return;
  try {
    const port = chrome.runtime.connect({ name: 'sidepanel-lifecycle' });
    state.port = port;
    state.connectedAt = Date.now();
    port.onDisconnect?.addListener(() => {
      if (state.port === port) state.port = null;
      if (state.disposed) return;
      if (Date.now() - state.connectedAt >= LIFECYCLE_STABLE_MS) {
        state.retryDelayMs = LIFECYCLE_RECONNECT_INITIAL_MS;
      }
      scheduleLifecycleReconnect(state);
    });
    port.postMessage({ type: 'OPEN', tabId });
  } catch {
    state.port = null;
    scheduleLifecycleReconnect(state);
  }
}

export function connectSidepanelLifecyclePort(onTabResolved?: (tabId: number | null) => void): () => void {
  const state: LifecyclePortState = {
    port: null,
    timer: null,
    retryDelayMs: LIFECYCLE_RECONNECT_INITIAL_MS,
    connectedAt: 0,
    tabId: null,
    disposed: false,
  };
  if (typeof chrome !== 'undefined' && typeof chrome.runtime?.connect === 'function' && typeof chrome.tabs?.query === 'function') {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (state.disposed) return;
      const tabId = tabs?.[0]?.id;
      if (typeof tabId !== 'number') {
        onTabResolved?.(null);
        return;
      }
      state.tabId = tabId;
      onTabResolved?.(tabId);
      openLifecyclePort(state, tabId);
    });
  }
  return () => {
    state.disposed = true;
    if (state.timer !== null) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    try { state.port?.disconnect(); } catch { /* already gone */ }
    state.port = null;
  };
}

const RESEARCH_STALE_GRACE_MS = 90_000;

export function findStaleResearchProjects(
  researching: Record<string, boolean>,
  liveProject: string | null,
  startedAtMap: Record<string, number>,
  now = Date.now()
): string[] {
  const stale: string[] = [];
  for (const pid of Object.keys(researching)) {
    if (!researching[pid] || pid === liveProject) continue;
    if (now - (startedAtMap[pid] ?? 0) < RESEARCH_STALE_GRACE_MS) continue;
    stale.push(pid);
  }
  return stale;
}

function clearResearchProjects(
  prev: Record<string, boolean>,
  staleIds: string[]
): Record<string, boolean> {
  if (staleIds.length === 0) return prev;
  let changed = false;
  const next = { ...prev };
  for (const pid of staleIds) {
    if (next[pid]) {
      next[pid] = false;
      changed = true;
    }
  }
  return changed ? next : prev;
}

export function markOrphanedStartedPlansFailed(prev: Record<string, ChatMessage[]>): Record<string, ChatMessage[]> {
  let changed = false;
  const next = { ...prev };
  const errText = 'Research was interrupted — the worker crashed or the run was lost.';
  for (const cid of Object.keys(next)) {
    const idx = next[cid].findIndex((x) => x.plan && x.plan.status === 'started');
    if (idx === -1) continue;
    const copy = [...next[cid]];
    copy[idx] = { ...copy[idx], plan: { ...copy[idx].plan!, status: 'failed', error: errText } };
    next[cid] = copy;
    changed = true;
  }
  return changed ? next : prev;
}

export async function pollResearchHealth(
  getCtx: () => UseRuntimeBridgeArgs,
  nowFn: () => number = Date.now
): Promise<boolean> {
  try {
    const res = await msg('GET_RESEARCH_STATUS');
    if (!res?.success) return false;
    const ctx = getCtx();
    const job = res.job as { projectId?: string } | undefined;
    const liveProject = res.running ? (job?.projectId ?? null) : null;
    const staleIds = findStaleResearchProjects(ctx.researching, liveProject, ctx.researchStartedAtRef.current, nowFn());
    if (staleIds.length === 0) return false;
    ctx.setResearching((prev) => clearResearchProjects(prev, staleIds));
    ctx.setMessages(markOrphanedStartedPlansFailed);
    return true;
  } catch {
    return false;
  }
}

function consumeInitialAskPrompt(panelTabIdRef: MutableRefObject<number | null>, onPrefill?: (text: string) => void): void {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  const expectedTabId = detectBrowserTarget() === 'firefox' ? undefined : (panelTabIdRef.current ?? undefined);
  void consumePendingAskPrompt(expectedTabId).then((text) => {
    if (text) onPrefill?.(text);
  });
}

export function useRuntimeBridge(args: UseRuntimeBridgeArgs): void {
  const ctxRef = useRef(args);
  ctxRef.current = args;
  const logBufferRef = useRef<Record<string, string[]>>({});
  const logFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const doneGuardRef = useRef<Record<string, number>>({});
  const panelTabIdRef = useRef<number | null>(null);

  useEffect(() => {
    restoreResearchStatus(ctxRef.current.setResearchLogs, ctxRef.current.setResearching);
    let consumedInitial = false;
    const triggerConsume = () => {
      if (consumedInitial) return;
      consumedInitial = true;
      consumeInitialAskPrompt(panelTabIdRef, (text) => ctxRef.current.onPrefillChat?.(text));
    };
    const disconnectLifecycle = connectSidepanelLifecyclePort((tabId) => {
      panelTabIdRef.current = tabId;
      triggerConsume();
    });
    if (typeof chrome === 'undefined' || typeof chrome.tabs?.query !== 'function' || typeof chrome.runtime?.connect !== 'function') {
      triggerConsume();
    }
    if (typeof chrome === 'undefined' || !chrome.runtime?.onMessage) return disconnectLifecycle;

    const actionMap = buildRuntimeActionMap(ctxRef.current.runtimeAction);
    const refs: BridgeRuntimeRefs = { ctxRef, logBufferRef, logFlushTimerRef, doneGuardRef, panelTabIdRef };
    const listener = (m: RuntimeMessagePayload, sender: chrome.runtime.MessageSender) => {
      dispatchRuntimeBridgeMessage(m, sender, chrome.runtime?.id || '', actionMap, refs);
    };
    chrome.runtime.onMessage.addListener(listener);
    return () => {
      chrome.runtime.onMessage.removeListener(listener);
      if (logFlushTimerRef.current !== null) {
        clearTimeout(logFlushTimerRef.current);
        logFlushTimerRef.current = null;
      }
      logBufferRef.current = {};
      disconnectLifecycle();
    };
  }, []);

  const anyResearching = Object.values(args.researching).some(Boolean);
  useEffect(() => {
    if (!anyResearching) return undefined;
    const interval = setInterval(() => { void pollResearchHealth(() => ctxRef.current); }, 5000);
    return () => clearInterval(interval);
  }, [anyResearching]);
}
