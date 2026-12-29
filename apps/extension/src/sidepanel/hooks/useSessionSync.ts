import { useEffect, useRef, type MutableRefObject } from 'react';
import { restoreResearchStatus } from './useRuntimeBridge';

interface UseSessionSyncArgs {
  activeProjectId: string;
  activeChatId: string;
  setActiveProjectId: React.Dispatch<React.SetStateAction<string>>;
  setActiveChatId: React.Dispatch<React.SetStateAction<string>>;
  loadProjects: () => Promise<void>;
  loadDocuments: (projectId: string) => Promise<void>;
  loadChats: (projectId: string) => Promise<void>;
  loadChatHistory: (chatId: string) => Promise<void>;
  resumeMirror: (chatId: string) => void;
  streamingChatsRef: MutableRefObject<Set<string>>;
  mirrorStreamRef: MutableRefObject<Record<string, string>>;
  setResearchLogs: React.Dispatch<React.SetStateAction<Record<string, string[]>>>;
  setResearching: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
}

interface StoredSession {
  projectId?: unknown;
  chatId?: unknown;
}

function captureLocalTimezone(): void {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz) chrome.storage.local.set({ araTimezone: tz });
  } catch { /* ignore */ }
}

function extractSessionPair(raw: unknown): { projectId: string; chatId: string } {
  if (!raw || typeof raw !== 'object') return { projectId: '', chatId: '' };
  const s = raw as StoredSession;
  return {
    projectId: typeof s.projectId === 'string' ? s.projectId : '',
    chatId: typeof s.chatId === 'string' ? s.chatId : '',
  };
}

function adoptSession(
  raw: unknown,
  lastSessionJsonRef: MutableRefObject<string>,
  setActiveProjectId: React.Dispatch<React.SetStateAction<string>>,
  setActiveChatId: React.Dispatch<React.SetStateAction<string>>
): void {
  const { projectId, chatId } = extractSessionPair(raw);
  if (projectId && chatId) lastSessionJsonRef.current = JSON.stringify({ projectId, chatId });
  if (projectId) setActiveProjectId((prev) => (prev === projectId ? prev : projectId));
  if (chatId) setActiveChatId((prev) => (prev === chatId ? prev : chatId));
}

function writePrunedTabSession(
  existing: Record<string, unknown>,
  liveIds: Set<string> | null,
  tabId: number,
  session: { projectId: string; chatId: string }
): void {
  const pruned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(existing)) {
    if (!liveIds || liveIds.has(k)) pruned[k] = v;
  }
  pruned[String(tabId)] = session;
  chrome.storage.local.set({ araActiveSessions: pruned });
}

function persistTabSession(
  projectId: string,
  chatId: string,
  myTabIdRef: MutableRefObject<number | null>,
  lastSessionJsonRef: MutableRefObject<string>
): void {
  if (typeof chrome === 'undefined' || !chrome.storage || !projectId) return;
  const session = { projectId, chatId };
  const json = JSON.stringify(session);
  if (json === lastSessionJsonRef.current) return;
  lastSessionJsonRef.current = json;
  chrome.storage.local.set({ araLastActiveSession: session });

  const tabId = myTabIdRef.current;
  if (tabId == null) return;
  chrome.storage.local.get(['araActiveSessions']).then((r) => {
    const raw = r.araActiveSessions;
    const existing = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    if (chrome.tabs?.query) {
      chrome.tabs.query({}, (allTabs) => {
        writePrunedTabSession(existing, new Set((allTabs || []).map((t) => String(t.id))), tabId, session);
      });
    } else {
      writePrunedTabSession(existing, null, tabId, session);
    }
  });
}

function resolveTabId(cb: (tabId: number | null) => void): void {
  if (chrome.tabs?.query) {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      cb(typeof tabs?.[0]?.id === 'number' ? tabs[0].id : null);
    });
  } else {
    cb(null);
  }
}

function hydrateInitialTabSession(
  sessionKey: string | null,
  isCancelled: () => boolean,
  lastSessionJsonRef: MutableRefObject<string>,
  setActiveProjectId: React.Dispatch<React.SetStateAction<string>>,
  setActiveChatId: React.Dispatch<React.SetStateAction<string>>
): void {
  chrome.storage.local.get(['araActiveSessions', 'araLastActiveSession']).then((r) => {
    if (isCancelled()) return;
    const sessions = r.araActiveSessions as Record<string, unknown> | undefined;
    const perTab = sessionKey ? sessions?.[sessionKey] : null;
    adoptSession(perTab || r.araLastActiveSession, lastSessionJsonRef, setActiveProjectId, setActiveChatId);
  });
}

function createTabSessionChangeListener(
  sessionKey: string | null,
  lastSessionJsonRef: MutableRefObject<string>,
  setActiveProjectId: React.Dispatch<React.SetStateAction<string>>,
  setActiveChatId: React.Dispatch<React.SetStateAction<string>>
): (changes: Record<string, chrome.storage.StorageChange>, area: string) => void {
  return (changes, area) => {
    if (area !== 'local' || !sessionKey || !('araActiveSessions' in changes)) return;
    const newEntry = (changes.araActiveSessions?.newValue as Record<string, unknown> | undefined)?.[sessionKey];
    const oldEntry = (changes.araActiveSessions?.oldValue as Record<string, unknown> | undefined)?.[sessionKey];
    if (JSON.stringify(newEntry) !== JSON.stringify(oldEntry)) {
      adoptSession(newEntry, lastSessionJsonRef, setActiveProjectId, setActiveChatId);
    }
  };
}

function subscribeTabSessionSync(
  myTabIdRef: MutableRefObject<number | null>,
  lastSessionJsonRef: MutableRefObject<string>,
  setActiveProjectId: React.Dispatch<React.SetStateAction<string>>,
  setActiveChatId: React.Dispatch<React.SetStateAction<string>>
): (() => void) | undefined {
  if (typeof chrome === 'undefined' || !chrome.storage) return undefined;
  captureLocalTimezone();
  let cancelled = false;
  let onChanged: ((changes: Record<string, chrome.storage.StorageChange>, area: string) => void) | null = null;

  resolveTabId((tabId) => {
    if (cancelled) return;
    myTabIdRef.current = tabId;
    const sessionKey = tabId != null ? String(tabId) : null;
    hydrateInitialTabSession(sessionKey, () => cancelled, lastSessionJsonRef, setActiveProjectId, setActiveChatId);
    onChanged = createTabSessionChangeListener(sessionKey, lastSessionJsonRef, setActiveProjectId, setActiveChatId);
    chrome.storage.onChanged.addListener(onChanged);
  });

  return () => {
    cancelled = true;
    if (onChanged) chrome.storage.onChanged.removeListener(onChanged);
  };
}

function reconcileOnVisible(ctx: UseSessionSyncArgs): void {
  if (document.hidden) return;
  const { activeChatId, activeProjectId, streamingChatsRef, mirrorStreamRef } = ctx;
  if (activeChatId && !streamingChatsRef.current.has(activeChatId) && !mirrorStreamRef.current[activeChatId]) {
    ctx.loadChatHistory(activeChatId).then(() => {
      delete mirrorStreamRef.current[activeChatId];
      ctx.resumeMirror(activeChatId);
    });
  }
  if (activeProjectId) void ctx.loadDocuments(activeProjectId);
  restoreResearchStatus(ctx.setResearchLogs, ctx.setResearching);
}

function subscribeWindowSyncBroadcast(ctxRef: MutableRefObject<UseSessionSyncArgs>): (() => void) | undefined {
  if (typeof BroadcastChannel === 'undefined') return undefined;
  const channel = new BroadcastChannel('ai_research_assistant_sync');
  channel.onmessage = (event) => {
    if (event.data !== 'SYNC_STATE') return;
    const c = ctxRef.current;
    void c.loadProjects();
    if (c.activeProjectId) {
      void c.loadDocuments(c.activeProjectId);
      void c.loadChats(c.activeProjectId);
    }
  };
  return () => channel.close();
}

export function useSessionSync(args: UseSessionSyncArgs): void {
  const ctxRef = useRef(args);
  ctxRef.current = args;
  const lastSessionJsonRef = useRef<string>('');
  const myTabIdRef = useRef<number | null>(null);
  const { activeProjectId, activeChatId, setActiveProjectId, setActiveChatId, loadChatHistory, resumeMirror } = args;

  useEffect(
    () => subscribeTabSessionSync(myTabIdRef, lastSessionJsonRef, setActiveProjectId, setActiveChatId),
    [setActiveChatId, setActiveProjectId]
  );

  useEffect(() => {
    if (!activeChatId) return;
    persistTabSession(activeProjectId, activeChatId, myTabIdRef, lastSessionJsonRef);
    loadChatHistory(activeChatId).then(() => resumeMirror(activeChatId));
  }, [activeChatId, activeProjectId, loadChatHistory, resumeMirror]);

  useEffect(() => {
    const onVis = () => reconcileOnVisible(ctxRef.current);
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  useEffect(() => subscribeWindowSyncBroadcast(ctxRef), []);
}
