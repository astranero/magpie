import { useEffect, useRef, type MutableRefObject } from 'react';
import type { RUNTIME_ACTION } from '../../lib/messages';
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
  runtimeAction: typeof RUNTIME_ACTION;
}

interface RuntimeMessagePayload {
  action?: string;
  chatId?: string;
  projectId?: string;
  generating?: boolean;
  prompt?: string;
  text?: string;
  items?: string[];
  status?: string;
  error?: string;
  cancelled?: boolean;
}

interface BridgeRuntimeRefs {
  ctxRef: MutableRefObject<UseRuntimeBridgeArgs>;
  logBufferRef: MutableRefObject<Record<string, string[]>>;
  logFlushTimerRef: MutableRefObject<number | null>;
  doneGuardRef: MutableRefObject<Record<string, number>>;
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

function flushPendingResearchLogs(
  pending: Record<string, string[]>,
  setResearchLogs: SetStringsMapFn,
  setResearching: SetBoolMapFn
): void {
  setResearchLogs((prev) => {
    const next = { ...prev };
    for (const [pid, lines] of Object.entries(pending)) {
      next[pid] = [...(next[pid] || []), ...lines].slice(-300);
    }
    return next;
  });
  setResearching((prev) => {
    let changed = false;
    const next = { ...prev };
    for (const pid of Object.keys(pending)) {
      if (!next[pid]) { next[pid] = true; changed = true; }
    }
    return changed ? next : prev;
  });
}

function handleResearchLogMsg(m: RuntimeMessagePayload, refs: BridgeRuntimeRefs): void {
  if (!m.projectId || !m.status) return;
  (refs.logBufferRef.current[m.projectId] ||= []).push(m.status);
  if (refs.logFlushTimerRef.current) return;
  refs.logFlushTimerRef.current = window.setTimeout(() => {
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
  ctx.setResearching((prev) => ({ ...prev, [projectId]: false }));
  const now = Date.now();
  if (now - (refs.doneGuardRef.current[projectId] || 0) < 4000) return;
  refs.doneGuardRef.current[projectId] = now;

  if (m.chatId && (m.error || m.cancelled)) {
    markLastStartedPlanFailed(ctx.setMessages, m.chatId, String(m.error || 'Cancelled'));
  }
  if (m.chatId) void ctx.loadChatHistory(m.chatId);
  void ctx.loadDocuments(projectId);

  const outcome = formatResearchDoneOutcome(m);
  ctx.setResearchLogs((prev) => ({ ...prev, [projectId]: [...(prev[projectId] || []), outcome.logLine] }));
  ctx.showToast(outcome.toastType, outcome.toastText);
  ctx.drainQueueRef.current(projectId);
}

type RuntimeActionHandler = (m: RuntimeMessagePayload, refs: BridgeRuntimeRefs) => void;

function buildRuntimeActionMap(actions: typeof RUNTIME_ACTION): Map<string, RuntimeActionHandler> {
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
  ]);
}

function connectSidepanelLifecyclePort(): () => void {
  let lifecyclePort: chrome.runtime.Port | null = null;
  if (typeof chrome !== 'undefined' && chrome.runtime?.connect && chrome.tabs?.query) {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tabId = tabs?.[0]?.id;
      if (typeof tabId !== 'number') return;
      try {
        lifecyclePort = chrome.runtime.connect({ name: 'sidepanel-lifecycle' });
        lifecyclePort.postMessage({ type: 'OPEN', tabId });
      } catch { /* worker asleep — toggle degrades gracefully */ }
    });
  }
  return () => {
    try { lifecyclePort?.disconnect(); } catch { /* already gone */ }
  };
}

const RESEARCH_STALE_GRACE_MS = 90_000;

function clearStaleResearchFlags(
  prev: Record<string, boolean>,
  liveProject: string | null,
  startedAtMap: Record<string, number>,
  onDied: () => void
): Record<string, boolean> {
  let changed = false;
  const next = { ...prev };
  for (const pid of Object.keys(next)) {
    if (!next[pid] || pid === liveProject) continue;
    if (Date.now() - (startedAtMap[pid] ?? 0) < RESEARCH_STALE_GRACE_MS) continue;
    next[pid] = false;
    changed = true;
    onDied();
  }
  return changed ? next : prev;
}

function markOrphanedStartedPlansFailed(prev: Record<string, ChatMessage[]>): Record<string, ChatMessage[]> {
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

function pollResearchHealth(ctx: UseRuntimeBridgeArgs): void {
  msg('GET_RESEARCH_STATUS')
    .then((res) => {
      if (!res?.success) return;
      const job = res.job as { projectId?: string } | undefined;
      const liveProject = res.running ? (job?.projectId ?? null) : null;
      let died = false;
      ctx.setResearching((prev) => clearStaleResearchFlags(prev, liveProject, ctx.researchStartedAtRef.current, () => { died = true; }));
      if (died) ctx.setMessages(markOrphanedStartedPlansFailed);
    })
    .catch(() => {});
}

export function useRuntimeBridge(args: UseRuntimeBridgeArgs): void {
  const ctxRef = useRef(args);
  ctxRef.current = args;
  const logBufferRef = useRef<Record<string, string[]>>({});
  const logFlushTimerRef = useRef<number | null>(null);
  const doneGuardRef = useRef<Record<string, number>>({});

  useEffect(() => {
    restoreResearchStatus(ctxRef.current.setResearchLogs, ctxRef.current.setResearching);
    const disconnectLifecycle = connectSidepanelLifecyclePort();
    if (typeof chrome === 'undefined' || !chrome.runtime?.onMessage) return disconnectLifecycle;

    const actionMap = buildRuntimeActionMap(ctxRef.current.runtimeAction);
    const refs: BridgeRuntimeRefs = { ctxRef, logBufferRef, logFlushTimerRef, doneGuardRef };
    const listener = (m: RuntimeMessagePayload) => {
      if (m.action) actionMap.get(m.action)?.(m, refs);
    };
    chrome.runtime.onMessage.addListener(listener);
    return () => {
      chrome.runtime.onMessage.removeListener(listener);
      disconnectLifecycle();
    };
  }, []);

  const anyResearching = Object.values(args.researching).some(Boolean);
  useEffect(() => {
    if (!anyResearching) return undefined;
    const interval = window.setInterval(() => pollResearchHealth(ctxRef.current), 5000);
    return () => window.clearInterval(interval);
  }, [anyResearching]);
}
