import { useEffect, useRef, type MutableRefObject } from 'react';
import { restoreResearchStatus } from './useRuntimeBridge';

export interface UseSessionSyncArgs {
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

export interface ChatOwnerState {
  chatId: string;
  projectId: string;
}

export interface SessionPersistState {
  lastSessionJson: string;
  lastGlobalJson: string;
  pendingSession: { projectId: string; chatId: string } | null;
  writeSeq: number;
  queue: Promise<void>;
  ownWriteEchoes: Map<string, number>;
}

export function createSessionPersistState(): SessionPersistState {
  return {
    lastSessionJson: '',
    lastGlobalJson: '',
    pendingSession: null,
    writeSeq: 0,
    queue: Promise.resolve(),
    ownWriteEchoes: new Map<string, number>(),
  };
}

export function evaluateSessionTransition(
  owner: ChatOwnerState,
  activeProjectId: string,
  activeChatId: string
): { shouldPersist: boolean; shouldLoadChat: boolean; nextOwner: ChatOwnerState } {
  if (!activeChatId) {
    return { shouldPersist: false, shouldLoadChat: false, nextOwner: { chatId: '', projectId: '' } };
  }
  if (activeChatId === owner.chatId) {
    if (owner.projectId && activeProjectId && owner.projectId !== activeProjectId) {
      return { shouldPersist: false, shouldLoadChat: false, nextOwner: owner };
    }
    const resolvedProject = owner.projectId || activeProjectId;
    return {
      shouldPersist: Boolean(resolvedProject),
      shouldLoadChat: false,
      nextOwner: { chatId: activeChatId, projectId: resolvedProject },
    };
  }
  return {
    shouldPersist: Boolean(activeProjectId),
    shouldLoadChat: true,
    nextOwner: { chatId: activeChatId, projectId: activeProjectId },
  };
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
  persistState: SessionPersistState,
  setActiveProjectId: React.Dispatch<React.SetStateAction<string>>,
  setActiveChatId: React.Dispatch<React.SetStateAction<string>>,
  markPerTab = true
): void {
  const { projectId, chatId } = extractSessionPair(raw);
  if (projectId && chatId) {
    const json = JSON.stringify({ projectId, chatId });
    persistState.lastGlobalJson = json;
    if (markPerTab) persistState.lastSessionJson = json;
  }
  if (projectId) setActiveProjectId((prev) => (prev === projectId ? prev : projectId));
  if (chatId) setActiveChatId((prev) => (prev === chatId ? prev : chatId));
}

function recordOwnWriteEcho(echoes: Map<string, number>, json: string): void {
  echoes.set(json, (echoes.get(json) || 0) + 1);
  if (echoes.size > 20) {
    const oldest = echoes.keys().next().value;
    if (oldest !== undefined) echoes.delete(oldest);
  }
}

function consumeOwnWriteEcho(echoes: Map<string, number>, json: string): boolean {
  const count = echoes.get(json) || 0;
  if (count <= 0) return false;
  if (count === 1) echoes.delete(json);
  else echoes.set(json, count - 1);
  return true;
}

function buildPrunedTabSessions(
  existing: Record<string, unknown>,
  liveIds: Set<string> | null,
  tabId: number,
  session: { projectId: string; chatId: string }
): Record<string, unknown> {
  const pruned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(existing)) {
    if (!liveIds || liveIds.has(k)) pruned[k] = v;
  }
  pruned[String(tabId)] = session;
  return pruned;
}

function queryAllTabIds(): Promise<Set<string> | null> {
  if (!chrome.tabs?.query) return Promise.resolve(null);
  return new Promise((resolve) => {
    chrome.tabs.query({}, (allTabs) => {
      resolve(new Set((allTabs || []).map((t) => String(t.id))));
    });
  });
}

async function withStorageLock<T>(task: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (locks && typeof locks.request === 'function') {
    return await locks.request('ara-active-sessions', () => task());
  }
  return await task();
}

async function writeTabSessionLocked(
  tabId: number,
  session: { projectId: string; chatId: string },
  json: string,
  seq: number,
  state: SessionPersistState
): Promise<void> {
  if (seq !== state.writeSeq) return;
  const r = await chrome.storage.local.get(['araActiveSessions']);
  if (seq !== state.writeSeq) return;
  const raw = r?.araActiveSessions;
  const existing = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const liveIds = await queryAllTabIds();
  if (seq !== state.writeSeq) return;
  const pruned = buildPrunedTabSessions(existing, liveIds, tabId, session);
  recordOwnWriteEcho(state.ownWriteEchoes, json);
  try {
    await Promise.resolve(chrome.storage.local.set({ araActiveSessions: pruned }));
  } catch (err) {
    consumeOwnWriteEcho(state.ownWriteEchoes, json);
    throw err;
  }
}

export function persistTabSession(
  projectId: string,
  chatId: string,
  myTabIdRef: MutableRefObject<number | null>,
  state: SessionPersistState
): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.storage || !projectId) return Promise.resolve();
  const session = { projectId, chatId };
  const json = JSON.stringify(session);

  if (json !== state.lastGlobalJson) {
    state.lastGlobalJson = json;
    Promise.resolve(chrome.storage.local.set({ araLastActiveSession: session })).catch(() => {});
  }

  const tabId = myTabIdRef.current;
  if (tabId == null) {
    state.pendingSession = session;
    return state.queue;
  }
  state.pendingSession = null;
  if (json === state.lastSessionJson) return state.queue;
  state.lastSessionJson = json;
  const seq = ++state.writeSeq;
  state.queue = state.queue.then(async () => {
    if (seq !== state.writeSeq) return;
    try {
      await withStorageLock(() => writeTabSessionLocked(tabId, session, json, seq, state));
    } catch {
      /* ignore storage errors so serialized queue never stalls */
    }
  });
  return state.queue;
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
  myTabIdRef: MutableRefObject<number | null>,
  isCancelled: () => boolean,
  persistState: SessionPersistState,
  setActiveProjectId: React.Dispatch<React.SetStateAction<string>>,
  setActiveChatId: React.Dispatch<React.SetStateAction<string>>
): void {
  chrome.storage.local.get(['araActiveSessions', 'araLastActiveSession']).then((r) => {
    if (isCancelled()) return;
    const sessions = r.araActiveSessions as Record<string, unknown> | undefined;
    const perTab = sessionKey ? sessions?.[sessionKey] : null;
    if (perTab) {
      persistState.pendingSession = null;
      adoptSession(perTab, persistState, setActiveProjectId, setActiveChatId, true);
      return;
    }
    if (persistState.pendingSession) {
      const pending = persistState.pendingSession;
      void persistTabSession(pending.projectId, pending.chatId, myTabIdRef, persistState);
      return;
    }
    adoptSession(r.araLastActiveSession, persistState, setActiveProjectId, setActiveChatId, false);
  });
}

export function createTabSessionChangeListener(
  sessionKey: string | null,
  persistState: SessionPersistState,
  setActiveProjectId: React.Dispatch<React.SetStateAction<string>>,
  setActiveChatId: React.Dispatch<React.SetStateAction<string>>
): (changes: Record<string, chrome.storage.StorageChange>, area: string) => void {
  return (changes, area) => {
    if (area !== 'local' || !sessionKey || !('araActiveSessions' in changes)) return;
    const newEntry = (changes.araActiveSessions?.newValue as Record<string, unknown> | undefined)?.[sessionKey];
    const oldEntry = (changes.araActiveSessions?.oldValue as Record<string, unknown> | undefined)?.[sessionKey];
    const newJson = JSON.stringify(newEntry);
    if (newJson && consumeOwnWriteEcho(persistState.ownWriteEchoes, newJson)) return;
    if (newJson !== JSON.stringify(oldEntry) && newJson !== persistState.lastSessionJson) {
      adoptSession(newEntry, persistState, setActiveProjectId, setActiveChatId);
    }
  };
}

function subscribeTabSessionSync(
  myTabIdRef: MutableRefObject<number | null>,
  persistState: SessionPersistState,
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
    hydrateInitialTabSession(sessionKey, myTabIdRef, () => cancelled, persistState, setActiveProjectId, setActiveChatId);
    onChanged = createTabSessionChangeListener(sessionKey, persistState, setActiveProjectId, setActiveChatId);
    chrome.storage.onChanged.addListener(onChanged);
  });

  return () => {
    cancelled = true;
    if (onChanged) chrome.storage.onChanged.removeListener(onChanged);
  };
}

export function reconcileOnVisible(getCtx: () => UseSessionSyncArgs): void {
  if (document.hidden) return;
  const ctx = getCtx();
  const chatId = ctx.activeChatId;
  const projectId = ctx.activeProjectId;
  if (chatId && !ctx.streamingChatsRef.current.has(chatId) && !ctx.mirrorStreamRef.current[chatId]) {
    ctx.loadChatHistory(chatId)
      .then(() => {
        const latest = getCtx();
        if (latest.activeChatId !== chatId) return;
        if (latest.streamingChatsRef.current.has(chatId) || latest.mirrorStreamRef.current[chatId]) return;
        latest.resumeMirror(chatId);
      })
      .catch(() => {});
  }
  if (projectId) void ctx.loadDocuments(projectId);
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
  const persistStateRef = useRef<SessionPersistState | null>(null);
  if (!persistStateRef.current) persistStateRef.current = createSessionPersistState();
  const chatOwnerRef = useRef<ChatOwnerState>({ chatId: '', projectId: '' });
  const myTabIdRef = useRef<number | null>(null);
  const { activeProjectId, activeChatId, setActiveProjectId, setActiveChatId, loadChatHistory, resumeMirror } = args;

  useEffect(
    () => subscribeTabSessionSync(myTabIdRef, persistStateRef.current!, setActiveProjectId, setActiveChatId),
    [setActiveChatId, setActiveProjectId]
  );

  useEffect(() => {
    let cancelled = false;
    const step = evaluateSessionTransition(chatOwnerRef.current, activeProjectId, activeChatId);
    chatOwnerRef.current = step.nextOwner;
    if (step.shouldPersist) {
      void persistTabSession(activeProjectId, activeChatId, myTabIdRef, persistStateRef.current!);
    }
    if (step.shouldLoadChat) {
      const chatId = activeChatId;
      loadChatHistory(chatId)
        .then(() => {
          if (cancelled) return;
          const latest = ctxRef.current;
          if (latest.streamingChatsRef.current.has(chatId) || latest.mirrorStreamRef.current[chatId]) return;
          resumeMirror(chatId);
        })
        .catch(() => {});
    }
    return () => { cancelled = true; };
  }, [activeChatId, activeProjectId, loadChatHistory, resumeMirror]);

  useEffect(() => {
    const onVis = () => reconcileOnVisible(() => ctxRef.current);
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  useEffect(() => subscribeWindowSyncBroadcast(ctxRef), []);
}
