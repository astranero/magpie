// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createSessionPersistState,
  createTabSessionChangeListener,
  evaluateSessionTransition,
  persistTabSession,
  reconcileOnVisible,
  useSessionSync,
  type UseSessionSyncArgs,
} from '../useSessionSync';

const originalChrome = globalThis.chrome;
const originalNavigator = globalThis.navigator;

afterEach(() => {
  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    writable: true,
    value: originalChrome,
  });
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    writable: true,
    value: originalNavigator,
  });
  vi.restoreAllMocks();
});

describe('evaluateSessionTransition (FILE-69-1)', () => {
  it('blocks persisting mismatched (P2, C1) on project switch until loadChats resolves to C2', () => {
    let owner = { chatId: '', projectId: '' };

    // Initial cold start: P1 loads, then C1 loads
    let step = evaluateSessionTransition(owner, 'P1', '');
    owner = step.nextOwner;
    expect(step.shouldPersist).toBe(false);

    step = evaluateSessionTransition(owner, 'P1', 'C1');
    owner = step.nextOwner;
    expect(step.shouldPersist).toBe(true);
    expect(step.shouldLoadChat).toBe(true);
    expect(owner).toEqual({ projectId: 'P1', chatId: 'C1' });

    // User switches project P1 -> P2 while activeChatId is still C1
    step = evaluateSessionTransition(owner, 'P2', 'C1');
    owner = step.nextOwner;
    expect(step.shouldPersist).toBe(false);
    expect(step.shouldLoadChat).toBe(false);
    expect(owner).toEqual({ projectId: 'P1', chatId: 'C1' });

    // loadChats(P2) resolves and sets activeChatId = C2
    step = evaluateSessionTransition(owner, 'P2', 'C2');
    owner = step.nextOwner;
    expect(step.shouldPersist).toBe(true);
    expect(step.shouldLoadChat).toBe(true);
    expect(owner).toEqual({ projectId: 'P2', chatId: 'C2' });
  });

  it('clears ownership when switching to a project with no chats', () => {
    let owner = { projectId: 'P1', chatId: 'C1' };

    let step = evaluateSessionTransition(owner, 'P2', 'C1');
    owner = step.nextOwner;
    expect(step.shouldPersist).toBe(false);

    step = evaluateSessionTransition(owner, 'P2', '');
    owner = step.nextOwner;
    expect(step.shouldPersist).toBe(false);
    expect(owner).toEqual({ projectId: '', chatId: '' });

    step = evaluateSessionTransition(owner, 'P2', 'C3');
    owner = step.nextOwner;
    expect(step.shouldPersist).toBe(true);
    expect(owner).toEqual({ projectId: 'P2', chatId: 'C3' });
  });
});

describe('persistTabSession serialization, sequence guard, and echo suppression (FILE-69-1)', () => {
  it('aborts superseded writes so stale (P2, C1) cannot overwrite newer (P2, C2)', async () => {
    const store: Record<string, unknown> = { araActiveSessions: {} };
    const setCalls: Array<Record<string, unknown>> = [];
    const gate: { release?: () => void } = {};
    let getCount = 0;

    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        storage: {
          local: {
            get: vi.fn(async () => {
              getCount++;
              if (getCount === 1) {
                await new Promise<void>((resolve) => { gate.release = resolve; });
              }
              return { araActiveSessions: { ...(store.araActiveSessions as Record<string, unknown>) } };
            }),
            set: vi.fn(async (items: Record<string, unknown>) => {
              setCalls.push(items);
              Object.assign(store, items);
            }),
          },
        },
        tabs: {
          query: vi.fn((_q: unknown, cb: (tabs: Array<{ id: number }>) => void) => cb([{ id: 7 }])),
        },
      },
    });

    const state = createSessionPersistState();
    const tabRef = { current: 7 };

    const p1 = persistTabSession('P2', 'C1', tabRef, state);
    // Let first call reach chrome.storage.local.get
    await Promise.resolve();
    const p2 = persistTabSession('P2', 'C2', tabRef, state);

    gate.release?.();
    await Promise.all([p1, p2]);

    const activeSessionWrites = setCalls.filter((c) => 'araActiveSessions' in c);
    expect(activeSessionWrites).toHaveLength(1);
    expect(store.araActiveSessions).toEqual({ '7': { projectId: 'P2', chatId: 'C2' } });
    expect(store.araLastActiveSession).toEqual({ projectId: 'P2', chatId: 'C2' });
  });

  it('serializes concurrent tabs via navigator.locks so neither clobbers the other', async () => {
    const store: Record<string, unknown> = { araActiveSessions: {} };
    let lockChain = Promise.resolve();
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: {
        locks: {
          request: async <T,>(_name: string, fn: () => Promise<T>): Promise<T> => {
            const prev = lockChain;
            let release!: () => void;
            lockChain = new Promise<void>((r) => { release = r; });
            await prev;
            try {
              return await fn();
            } finally {
              release();
            }
          },
        },
      },
    });

    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        storage: {
          local: {
            get: vi.fn(async () => {
              await new Promise((r) => setTimeout(r, 10));
              return { araActiveSessions: { ...(store.araActiveSessions as Record<string, unknown>) } };
            }),
            set: vi.fn(async (items: Record<string, unknown>) => {
              Object.assign(store, items);
            }),
          },
        },
        tabs: {
          query: vi.fn((_q: unknown, cb: (tabs: Array<{ id: number }>) => void) =>
            cb([{ id: 1 }, { id: 2 }])
          ),
        },
      },
    });

    const state1 = createSessionPersistState();
    const state2 = createSessionPersistState();

    await Promise.all([
      persistTabSession('P1', 'C1', { current: 1 }, state1),
      persistTabSession('P2', 'C2', { current: 2 }, state2),
    ]);

    expect(store.araActiveSessions).toEqual({
      '1': { projectId: 'P1', chatId: 'C1' },
      '2': { projectId: 'P2', chatId: 'C2' },
    });
  });

  it('ignores own-write echoes in storage.onChanged while adopting external updates', async () => {
    const store: Record<string, unknown> = { araActiveSessions: {} };
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        storage: {
          local: {
            get: vi.fn(async () => ({ araActiveSessions: { ...(store.araActiveSessions as Record<string, unknown>) } })),
            set: vi.fn(async (items: Record<string, unknown>) => { Object.assign(store, items); }),
          },
        },
        tabs: {
          query: vi.fn((_q: unknown, cb: (tabs: Array<{ id: number }>) => void) => cb([{ id: 7 }])),
        },
      },
    });

    const state = createSessionPersistState();
    const setProject = vi.fn();
    const setChat = vi.fn();
    const listener = createTabSessionChangeListener('7', state, setProject, setChat);

    // Tab writes (P1, C1) then quickly moves local state to (P2, C2) before onChanged echo for (P1, C1) fires
    await persistTabSession('P1', 'C1', { current: 7 }, state);
    state.lastSessionJson = JSON.stringify({ projectId: 'P2', chatId: 'C2' });

    // Late echo for our own (P1, C1) write must NOT revert React state back to (P1, C1)
    listener(
      {
        araActiveSessions: {
          oldValue: { '7': { projectId: 'P0', chatId: 'C0' } },
          newValue: { '7': { projectId: 'P1', chatId: 'C1' } },
        },
      },
      'local'
    );
    expect(setProject).not.toHaveBeenCalled();
    expect(setChat).not.toHaveBeenCalled();

    // Genuine external update to (P3, C3) MUST be adopted
    listener(
      {
        araActiveSessions: {
          oldValue: { '7': { projectId: 'P2', chatId: 'C2' } },
          newValue: { '7': { projectId: 'P3', chatId: 'C3' } },
        },
      },
      'local'
    );
    expect(setProject).toHaveBeenCalledTimes(1);
    expect(setChat).toHaveBeenCalledTimes(1);
  });
});

describe('persistTabSession pre-tabId resolution (FILE-69-FILE-69-4)', () => {
  it('does not cache lastSessionJson before tabId resolves and persists araActiveSessions once tabId is available', async () => {
    const store: Record<string, unknown> = { araActiveSessions: {} };
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        storage: {
          local: {
            get: vi.fn(async () => ({ araActiveSessions: { ...(store.araActiveSessions as Record<string, unknown>) } })),
            set: vi.fn(async (items: Record<string, unknown>) => { Object.assign(store, items); }),
          },
        },
        tabs: {
          query: vi.fn((_q: unknown, cb: (tabs: Array<{ id: number }>) => void) => cb([{ id: 11 }])),
        },
      },
    });

    const state = createSessionPersistState();
    const tabRef: { current: number | null } = { current: null };

    // First call before tabId resolves: writes global session only, keeps pendingSession
    await persistTabSession('P1', 'C1', tabRef, state);
    expect(store.araLastActiveSession).toEqual({ projectId: 'P1', chatId: 'C1' });
    expect(store.araActiveSessions).toEqual({});
    expect(state.lastSessionJson).toBe('');
    expect(state.pendingSession).toEqual({ projectId: 'P1', chatId: 'C1' });

    // Once tabId resolves, repeating the same session pair MUST write araActiveSessions[11]
    tabRef.current = 11;
    await persistTabSession('P1', 'C1', tabRef, state);
    expect(store.araActiveSessions).toEqual({ '11': { projectId: 'P1', chatId: 'C1' } });
    expect(state.pendingSession).toBeNull();
  });
});

describe('reconcileOnVisible & chat-switch cancellation guards (FILE-69-FILE-69-3)', () => {
  it('does not wipe mirrorStreamRef or call resumeMirror if a stream starts while loadChatHistory is in flight', async () => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: { runtime: { sendMessage: (_p: unknown, cb?: (r: unknown) => void) => cb?.({ success: false }), lastError: undefined } },
    });

    let resolveHistory!: () => void;
    const loadChatHistory = vi.fn(() => new Promise<void>((r) => { resolveHistory = r; }));
    const resumeMirror = vi.fn();
    const streamingChatsRef = { current: new Set<string>() };
    const mirrorStreamRef = { current: {} as Record<string, string> };

    const ctx: UseSessionSyncArgs = {
      activeProjectId: 'P1',
      activeChatId: 'C1',
      setActiveProjectId: vi.fn(),
      setActiveChatId: vi.fn(),
      loadProjects: vi.fn(async () => {}),
      loadDocuments: vi.fn(async () => {}),
      loadChats: vi.fn(async () => {}),
      loadChatHistory,
      resumeMirror,
      streamingChatsRef,
      mirrorStreamRef,
      setResearchLogs: vi.fn(),
      setResearching: vi.fn(),
    };

    reconcileOnVisible(() => ctx);
    expect(loadChatHistory).toHaveBeenCalledWith('C1');

    // A mirror stream starts while GET_CHAT_HISTORY is in flight
    mirrorStreamRef.current['C1'] = 'assistant-msg-1';
    resolveHistory();
    await Promise.resolve();
    await Promise.resolve();

    expect(mirrorStreamRef.current['C1']).toBe('assistant-msg-1');
    expect(resumeMirror).not.toHaveBeenCalled();
  });

  it('cancels stale chat-switch loadChatHistory().then(resumeMirror) when activeChatId changes before resolution', async () => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        storage: {
          local: {
            get: vi.fn(async () => ({})),
            set: vi.fn(async () => {}),
          },
          onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
        },
        tabs: {
          query: vi.fn((_q: unknown, cb: (tabs: Array<{ id: number }>) => void) => cb([{ id: 5 }])),
        },
      },
    });

    const resolvers: Record<string, () => void> = {};
    const loadChatHistory = vi.fn((chatId: string) => new Promise<void>((r) => { resolvers[chatId] = r; }));
    const resumeMirror = vi.fn();
    const streamingChatsRef = { current: new Set<string>() };
    const mirrorStreamRef = { current: {} as Record<string, string> };

    function Harness({ activeChatId }: { activeChatId: string }) {
      useSessionSync({
        activeProjectId: 'P1',
        activeChatId,
        setActiveProjectId: vi.fn(),
        setActiveChatId: vi.fn(),
        loadProjects: vi.fn(async () => {}),
        loadDocuments: vi.fn(async () => {}),
        loadChats: vi.fn(async () => {}),
        loadChatHistory,
        resumeMirror,
        streamingChatsRef,
        mirrorStreamRef,
        setResearchLogs: vi.fn(),
        setResearching: vi.fn(),
      });
      return null;
    }

    const root = createRoot(document.createElement('div'));
    await act(async () => { root.render(React.createElement(Harness, { activeChatId: 'C1' })); });
    await act(async () => { root.render(React.createElement(Harness, { activeChatId: 'C2' })); });

    // C1 resolves late after switching to C2 — must NOT call resumeMirror('C1')
    await act(async () => { resolvers['C1']?.(); });
    expect(resumeMirror).not.toHaveBeenCalledWith('C1');

    await act(async () => { resolvers['C2']?.(); });
    expect(resumeMirror).toHaveBeenCalledWith('C2');

    await act(async () => { root.unmount(); });
  });
});
