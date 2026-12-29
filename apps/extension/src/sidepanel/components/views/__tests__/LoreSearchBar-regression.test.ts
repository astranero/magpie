// @vitest-environment jsdom
import React, { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { LoreSearchBar, useLibrarySearch, type SearchHit } from '../LoreSearchBar';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

interface PendingSearch {
  query: string;
  cb: (res: unknown) => void;
}

const HIT_ALPHA: SearchHit = {
  id: 'doc-alpha',
  title: 'Alpha Guide',
  snippet: 'alpha matching snippet',
  anchorId: 'a1.s0.p1',
  capturedAt: '2026-01-01T00:00:00.000Z',
};

const HIT_BETA: SearchHit = {
  id: 'doc-beta',
  title: 'Beta Notes',
  snippet: 'beta matching snippet',
  anchorId: 'b1.s0.p1',
  capturedAt: '2026-01-02T00:00:00.000Z',
};

interface HarnessHandle {
  setQuery: (q: string) => void;
  getState: () => ReturnType<typeof useLibrarySearch>;
}

describe('LoreSearchBar and useLibrarySearch regressions (FILE-48-2, FILE-48-3, XC-15-08)', () => {
  let container: HTMLDivElement;
  let root: Root;
  let pending: PendingSearch[];
  let origChrome: unknown;
  let mockRuntime: {
    lastError: { message: string } | null;
    sendMessage: Mock<[{ query: string }, (res: unknown) => void], void>;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    pending = [];
    origChrome = (globalThis as Record<string, unknown>).chrome;
    mockRuntime = {
      lastError: null,
      sendMessage: vi.fn((req: { query: string }, cb: (res: unknown) => void) => {
        pending.push({ query: req.query, cb });
      }),
    };
    (globalThis as Record<string, unknown>).chrome = { runtime: mockRuntime };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    container.remove();
    (globalThis as Record<string, unknown>).chrome = origChrome;
    vi.useRealTimers();
  });

  function mountSearchHarness(): HarnessHandle {
    let latestState: ReturnType<typeof useLibrarySearch> = {
      searchHits: null,
      searching: false,
      searchError: false,
    };
    let setQueryFn: (q: string) => void = () => {};

    const Harness: React.FC = () => {
      const [query, setQuery] = useState('');
      const state = useLibrarySearch(query);
      latestState = state;
      setQueryFn = setQuery;
      return React.createElement(LoreSearchBar, {
        searchQuery: query,
        setSearchQuery: setQuery,
        placeholder: 'Search library…',
        searching: state.searching,
        searchHits: state.searchHits,
        searchError: state.searchError,
        onDocumentClick: vi.fn(),
      });
    };

    act(() => { root.render(React.createElement(Harness)); });
    return {
      setQuery: (q: string) => { act(() => { setQueryFn(q); }); },
      getState: () => latestState,
    };
  }

  it('FILE-48-2 / XC-15-08: ignores stale in-flight SEARCH_LIBRARY responses after query changes or clears', () => {
    const h = mountSearchHarness();

    // Start query 1 ("alpha") and let debounce fire
    h.setQuery('alpha');
    act(() => { vi.advanceTimersByTime(350); });
    expect(pending).toHaveLength(1);
    expect(h.getState().searching).toBe(true);

    // User types query 2 ("beta") before query 1 returns
    h.setQuery('beta');
    act(() => { vi.advanceTimersByTime(350); });
    expect(pending).toHaveLength(2);
    expect(h.getState().searching).toBe(true);

    // Stale query 1 resolves late -> must NOT clear spinner or write alpha hits
    act(() => { pending[0].cb({ success: true, results: [HIT_ALPHA] }); });
    expect(h.getState().searching).toBe(true);
    expect(h.getState().searchHits).toBeNull();
    expect(container.textContent).toContain('Searching contents…');

    // Current query 2 resolves -> shows beta hits
    act(() => { pending[1].cb({ success: true, results: [HIT_BETA] }); });
    expect(h.getState().searching).toBe(false);
    expect(h.getState().searchHits).toEqual([HIT_BETA]);
    expect(container.textContent).toContain('Content matches (1)');
    expect(container.textContent).toContain('Beta Notes');

    // Start query 3 ("gamma"), then clear search before it returns
    h.setQuery('gamma');
    act(() => { vi.advanceTimersByTime(350); });
    expect(pending).toHaveLength(3);
    h.setQuery('');
    expect(h.getState().searching).toBe(false);
    expect(h.getState().searchHits).toBeNull();

    // Late response for query 3 must be ignored
    act(() => { pending[2].cb({ success: true, results: [HIT_ALPHA] }); });
    expect(h.getState().searching).toBe(false);
    expect(h.getState().searchHits).toBeNull();
  });

  it('FILE-48-3: clears stale hits and shows error state when chrome.runtime.lastError occurs', () => {
    const h = mountSearchHarness();

    // First query succeeds with 1 hit
    h.setQuery('alpha');
    act(() => { vi.advanceTimersByTime(350); });
    act(() => { pending[0].cb({ success: true, results: [HIT_ALPHA] }); });
    expect(h.getState().searchHits).toEqual([HIT_ALPHA]);
    expect(container.textContent).toContain('Alpha Guide');

    // Second query fails with chrome.runtime.lastError
    h.setQuery('gamma');
    act(() => { vi.advanceTimersByTime(350); });
    mockRuntime.lastError = { message: 'Service worker inactive' };
    act(() => { pending[1].cb(undefined); });
    mockRuntime.lastError = null;

    expect(h.getState().searching).toBe(false);
    expect(h.getState().searchHits).toEqual([]);
    expect(h.getState().searchError).toBe(true);
    expect(container.textContent).not.toContain('Alpha Guide');
    expect(container.textContent).toContain('Content search unavailable');
  });

  it('FILE-48-3: treats success: false responses and synchronous sendMessage throws as errors without blank count', () => {
    const h = mountSearchHarness();

    // First query returns { success: false, error: 'DB unavailable' } with no prior hits
    h.setQuery('quantum');
    act(() => { vi.advanceTimersByTime(350); });
    act(() => { pending[0].cb({ success: false, error: 'DB unavailable' }); });

    expect(h.getState().searching).toBe(false);
    expect(h.getState().searchHits).toEqual([]);
    expect(h.getState().searchError).toBe(true);
    expect(container.textContent).toContain('Content search unavailable');
    expect(container.textContent).not.toMatch(/Content matches\s*$/);

    // Synchronous throw from sendMessage (e.g. invalidated context)
    mockRuntime.sendMessage.mockImplementationOnce(() => {
      throw new Error('Extension context invalidated.');
    });
    h.setQuery('photonics');
    act(() => { vi.advanceTimersByTime(350); });
    expect(h.getState().searching).toBe(false);
    expect(h.getState().searchHits).toEqual([]);
    expect(h.getState().searchError).toBe(true);
  });

  it('FILE-48-3: never renders blank "Content matches " count when searchError prop is omitted', () => {
    act(() => {
      root.render(
        React.createElement(LoreSearchBar, {
          searchQuery: 'quantum',
          setSearchQuery: vi.fn(),
          placeholder: 'Search library…',
          searching: false,
          searchHits: null,
          onDocumentClick: vi.fn(),
        }),
      );
    });
    expect(container.textContent).toContain('Searching contents…');
    expect(container.textContent).not.toContain('Content matches');
  });
});
