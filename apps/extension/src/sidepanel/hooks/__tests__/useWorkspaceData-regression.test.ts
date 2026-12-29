import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TFunction } from 'i18next';
import type { ChatMessage, LocalDocument, Project } from '../../types';
import {
  advanceHydratedLru,
  applyHydratedDocUpdate,
  mergeGlobalDocumentsPreservingHydrated,
  runDeleteDoc,
  runDeleteProject,
  runLoadChats,
  runLoadDocuments,
  runLoadProjects,
  stripToFrontmatter,
  type WorkspaceCtx,
} from '../useWorkspaceData';

const originalChrome = globalThis.chrome;

afterEach(() => {
  vi.useRealTimers();
  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    writable: true,
    value: originalChrome,
  });
  vi.restoreAllMocks();
});

function makeDoc(id: string, content: string): LocalDocument {
  return {
    id,
    title: `Doc ${id}`,
    url: `https://example.com/${id}`,
    wordCount: 250,
    capturedAt: '2026-01-01T00:00:00.000Z',
    syncedToDrive: false,
    content,
  };
}

describe('globalDocuments hydration LRU (FILE-44-01)', () => {
  it('preserves all global documents without truncating to 5 when opening a doc', () => {
    const initial = Array.from({ length: 8 }, (_, i) =>
      makeDoc(`d${i + 1}`, `---\ntags: [notes]\n---`)
    );
    const fullDoc = makeDoc('d2', `---\ntags: [notes]\n---\n\nFull body for d2`);

    const { nextLru, evicted } = advanceHydratedLru([], fullDoc.id);
    const updated = applyHydratedDocUpdate(initial, fullDoc, evicted);

    expect(updated).toHaveLength(8);
    expect(updated.map((d) => d.id)).toEqual(['d1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7', 'd8']);
    expect(updated[1].content).toBe(fullDoc.content);
    expect(nextLru).toEqual(['d2']);
  });

  it('evicts only the body (keeping frontmatter and list entry) when more than 5 docs are hydrated', () => {
    let docs = Array.from({ length: 8 }, (_, i) =>
      makeDoc(`d${i + 1}`, `---\ntags: [research-source]\n---`)
    );
    let lru: string[] = [];

    for (let i = 1; i <= 6; i++) {
      const full = makeDoc(
        `d${i}`,
        `---\ntags: [research-source]\n---\n\nHuge body for document ${i}`
      );
      const step = advanceHydratedLru(lru, full.id);
      lru = step.nextLru;
      docs = applyHydratedDocUpdate(docs, full, step.evicted);
    }

    // All 8 documents must remain in globalDocuments!
    expect(docs).toHaveLength(8);
    expect(lru).toEqual(['d2', 'd3', 'd4', 'd5', 'd6']);

    // d1 was evicted from the 5-doc hydrated body cache: entry stays, frontmatter stays, body stripped
    expect(docs[0].id).toBe('d1');
    expect(docs[0].content).toBe('---\ntags: [research-source]\n---');
    expect(docs[0].content).not.toContain('Huge body');

    // d2..d6 still retain their full hydrated bodies
    for (let i = 2; i <= 6; i++) {
      expect(docs[i - 1].content).toContain(`Huge body for document ${i}`);
    }
  });

  it('appends a newly fetched doc not present in globalDocuments without dropping existing docs', () => {
    const initial = Array.from({ length: 6 }, (_, i) => makeDoc(`d${i + 1}`, ''));
    const extra = makeDoc('d99', 'Standalone body');

    const { evicted } = advanceHydratedLru([], extra.id);
    const updated = applyHydratedDocUpdate(initial, extra, evicted);

    expect(updated).toHaveLength(7);
    expect(updated[6]).toEqual(extra);
  });

  it('promotes a re-opened doc to MRU so it is not evicted next', () => {
    let lru = ['d1', 'd2', 'd3', 'd4', 'd5'];
    const reopen = advanceHydratedLru(lru, 'd1');
    expect(reopen.evicted.size).toBe(0);
    lru = reopen.nextLru;
    expect(lru).toEqual(['d2', 'd3', 'd4', 'd5', 'd1']);

    const next = advanceHydratedLru(lru, 'd6');
    expect(Array.from(next.evicted)).toEqual(['d2']);
    expect(next.nextLru).toEqual(['d3', 'd4', 'd5', 'd1', 'd6']);
  });

  it('stripToFrontmatter strips plain bodies to empty string and preserves YAML header', () => {
    expect(stripToFrontmatter('plain markdown body')).toBe('');
    expect(stripToFrontmatter('---\ntitle: Hi\ntags: [a]\n---\n\nBody text')).toBe(
      '---\ntitle: Hi\ntags: [a]\n---'
    );
  });
});

function makeWorkspaceHarness(overrides: Partial<WorkspaceCtx> = {}) {
  let projects: Project[] = [];
  let activeProjectId = 'p1';
  let activeChatId = 'c1';
  let confirmDeleteProjectId = '';
  let documents: LocalDocument[] = [];
  let globalDocuments: LocalDocument[] = [];
  let docCount = 0;
  let messages: Record<string, ChatMessage[]> = { c1: [{ id: 'm1', role: 'user', text: 'hi' }] };
  const toasts: Array<{ type: string; text: string }> = [];

  const ctx: WorkspaceCtx = {
    tabInfo: null,
    showToast: (type, text) => toasts.push({ type, text }),
    docReturnViewRef: { current: 'lore' },
    setView: vi.fn(),
    setMessages: vi.fn((updater) => {
      messages = typeof updater === 'function' ? updater(messages) : updater;
    }),
    t: ((key: string, opts?: Record<string, unknown>) =>
      opts?.title ? `${key}:${String(opts.title)}` : key) as unknown as TFunction,
    get projects() { return projects; },
    get activeProjectId() { return activeProjectId; },
    get confirmDeleteProjectId() { return confirmDeleteProjectId; },
    get documents() { return documents; },
    setProjects: vi.fn((updater) => {
      projects = typeof updater === 'function' ? updater(projects) : updater;
    }),
    setActiveProjectId: vi.fn((updater) => {
      activeProjectId = typeof updater === 'function' ? updater(activeProjectId) : updater;
    }),
    setActiveChatId: vi.fn((updater) => {
      activeChatId = typeof updater === 'function' ? updater(activeChatId) : updater;
    }),
    setEditingProjectId: vi.fn(),
    setConfirmDeleteProjectId: vi.fn((updater) => {
      confirmDeleteProjectId = typeof updater === 'function' ? updater(confirmDeleteProjectId) : updater;
    }),
    setDocuments: vi.fn((updater) => {
      documents = typeof updater === 'function' ? updater(documents) : updater;
    }),
    setGlobalDocuments: vi.fn((updater) => {
      globalDocuments = typeof updater === 'function' ? updater(globalDocuments) : updater;
    }),
    setDocCount: vi.fn((updater) => {
      docCount = typeof updater === 'function' ? updater(docCount) : updater;
    }),
    setActiveDocumentId: vi.fn(),
    setHighlightAnchorId: vi.fn(),
    setCapturing: vi.fn(),
    hydratedGlobalDocIdsRef: { current: [] },
    openDocReqIdRef: { current: 0 },
    confirmDeleteTimerRef: { current: null },
    loadDocsSeqRef: { current: 0 },
    loadChatsSeqRef: { current: 0 },
    ...overrides,
  };

  return {
    ctx,
    ctxRef: { current: ctx },
    toasts,
    getActiveProjectId: () => activeProjectId,
    setActiveProjectIdRaw: (id: string) => { activeProjectId = id; },
    getActiveChatId: () => activeChatId,
    getConfirmDeleteProjectId: () => confirmDeleteProjectId,
    getDocuments: () => documents,
    setDocumentsRaw: (docs: LocalDocument[]) => { documents = docs; docCount = docs.length; },
    getGlobalDocuments: () => globalDocuments,
    setGlobalDocumentsRaw: (docs: LocalDocument[]) => { globalDocuments = docs; },
    getDocCount: () => docCount,
    getMessages: () => messages,
  };
}

describe('runLoadProjects membership validation (FILE-44-FILE44-02)', () => {
  it('replaces a deleted activeProjectId with the first existing project', async () => {
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        runtime: {
          sendMessage: (_p: unknown, cb: (r: unknown) => void) =>
            cb({
              success: true,
              projects: [
                { id: 'p2', title: 'Alpha', createdAt: '', updatedAt: '' },
                { id: 'p3', title: 'Beta', createdAt: '', updatedAt: '' },
              ],
            }),
          lastError: undefined,
        },
      },
    });

    const h = makeWorkspaceHarness();
    h.setActiveProjectIdRaw('deleted-project');
    await runLoadProjects(h.ctx);
    expect(h.getActiveProjectId()).toBe('p2');

    // Valid existing activeProjectId is preserved
    h.setActiveProjectIdRaw('p3');
    await runLoadProjects(h.ctx);
    expect(h.getActiveProjectId()).toBe('p3');
  });
});

describe('runDeleteProject & runDeleteDoc timer and IPC checks (FILE-44-FILE44-04)', () => {
  it('cancels prior confirmation timer and preserves state with error toast if DELETE_PROJECT fails', async () => {
    vi.useFakeTimers();
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        runtime: {
          sendMessage: (payload: Record<string, unknown>, cb: (r: unknown) => void) => {
            if (payload.action === 'DELETE_PROJECT') cb({ success: false, error: 'DB locked' });
            else cb({ success: true, projects: [{ id: 'p1', title: 'Keep', createdAt: '', updatedAt: '' }] });
          },
          lastError: undefined,
        },
      },
    });

    const h = makeWorkspaceHarness();
    h.setDocumentsRaw([makeDoc('d1', 'body')]);

    // First click arms confirmation timer
    await runDeleteProject(h.ctx);
    expect(h.getConfirmDeleteProjectId()).toBe('p1');
    expect(h.ctx.confirmDeleteTimerRef.current).not.toBeNull();

    // Second click confirms and clears timer, but backend fails
    await runDeleteProject(h.ctx);
    expect(h.ctx.confirmDeleteTimerRef.current).toBeNull();
    expect(h.getActiveProjectId()).toBe('p1');
    expect(h.getDocuments()).toHaveLength(1);
    expect(h.getMessages()['c1']).toHaveLength(1);
    expect(h.toasts[0]).toEqual({ type: 'error', text: 'DB locked' });
  });

  it('does not remove doc or show deletedPermanently toast when DELETE_DOCUMENT fails', async () => {
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        runtime: {
          sendMessage: (payload: Record<string, unknown>, cb: (r: unknown) => void) => {
            if (payload.action === 'DELETE_DOCUMENT') cb({ success: false, error: 'Permission denied' });
            else cb({ success: true, documents: [makeDoc('d1', 'body')] });
          },
          lastError: undefined,
        },
      },
    });

    const h = makeWorkspaceHarness();
    h.setDocumentsRaw([makeDoc('d1', 'body')]);

    await runDeleteDoc(h.ctxRef, 'd1');

    expect(h.getDocuments().map((d) => d.id)).toEqual(['d1']);
    expect(h.toasts).toEqual([{ type: 'error', text: 'Permission denied' }]);
  });
});

describe('runLoadDocuments / runLoadChats stale-project race & hydrated body preservation (FILE-44-FILE44-03 & XC-15-XC-15-05)', () => {
  it('discards stale workspace documents and chats when activeProjectId switches mid-flight', async () => {
    const docResolvers: Record<string, (r: unknown) => void> = {};
    const chatResolvers: Record<string, (r: unknown) => void> = {};
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        runtime: {
          sendMessage: (payload: Record<string, unknown>, cb: (r: unknown) => void) => {
            if (payload.action === 'LIST_DOCUMENTS' && payload.projectId) {
              docResolvers[String(payload.projectId)] = cb;
            } else if (payload.action === 'LIST_DOCUMENTS') {
              cb({ success: true, documents: [] });
            } else if (payload.action === 'LIST_CHATS') {
              chatResolvers[String(payload.projectId)] = cb;
            }
          },
          lastError: undefined,
        },
      },
    });

    const h = makeWorkspaceHarness();
    h.setActiveProjectIdRaw('ws-A');
    const docsA = runLoadDocuments(h.ctxRef, 'ws-A');
    const chatsA = runLoadChats(h.ctxRef, 'ws-A');

    // User switches rapidly to ws-B
    h.setActiveProjectIdRaw('ws-B');
    const docsB = runLoadDocuments(h.ctxRef, 'ws-B');
    const chatsB = runLoadChats(h.ctxRef, 'ws-B');

    // ws-B resolves first, then stale ws-A resolves later
    docResolvers['ws-B']({ success: true, documents: [makeDoc('doc-B', 'B')] });
    chatResolvers['ws-B']({ success: true, chats: [{ id: 'chat-B', projectId: 'ws-B', title: 'B' }] });
    await Promise.all([docsB, chatsB]);

    docResolvers['ws-A']({ success: true, documents: [makeDoc('doc-A', 'A')] });
    chatResolvers['ws-A']({ success: true, chats: [{ id: 'chat-A', projectId: 'ws-A', title: 'A' }] });
    await Promise.all([docsA, chatsA]);

    expect(h.getDocuments().map((d) => d.id)).toEqual(['doc-B']);
    expect(h.getDocCount()).toBe(1);
    expect(h.getActiveChatId()).toBe('chat-B');
  });

  it('preserves hydrated global document bodies across frontmatter-only LIST_DOCUMENTS reloads', () => {
    const prev = [makeDoc('g1', '---\ntitle: Full\n---\n\nLong hydrated body content here')];
    const incoming = [makeDoc('g1', '---\ntitle: Full\n---')];
    const merged = mergeGlobalDocumentsPreservingHydrated(prev, incoming, ['g1']);
    expect(merged[0].content).toContain('Long hydrated body content here');
  });
});
