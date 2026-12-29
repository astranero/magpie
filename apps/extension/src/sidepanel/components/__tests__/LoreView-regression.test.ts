// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));
vi.mock('../../../components/ui/button', () => ({
  Button: ({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement('button', rest, children),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { LoreView } from '../LoreView';

describe('LoreView Drive footer visibility in empty workspace (FILE-64-FILE64-1)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    container.remove();
    vi.restoreAllMocks();
  });

  const makeProps = (overrides: Partial<React.ComponentProps<typeof LoreView>> = {}) => ({
    documents: [],
    globalDocuments: [],
    authed: true,
    syncing: false,
    syncStatus: '',
    toggleDoc: vi.fn(),
    downloadDoc: vi.fn(),
    deleteDoc: vi.fn(),
    linkDocument: vi.fn(),
    unlinkDocument: vi.fn(),
    syncToDrive: vi.fn(),
    importFromDrive: vi.fn(),
    importing: false,
    importMarkdownFiles: vi.fn(),
    importMarkdownFolder: vi.fn(),
    importPdfFiles: vi.fn(),
    timeAgo: () => 'just now',
    onDocumentClick: vi.fn(),
    searchQuery: '',
    setSearchQuery: vi.fn(),
    ...overrides,
  });

  it('renders Import from Drive and syncStatus when authed even in an empty workspace', () => {
    const importFromDrive = vi.fn();
    act(() => {
      root.render(
        React.createElement(
          LoreView,
          makeProps({
            authed: true,
            documents: [],
            syncStatus: 'Restoring 3 files from Drive…',
            importFromDrive,
          }),
        ),
      );
    });

    const buttons = Array.from(container.querySelectorAll('button'));
    const importBtn = buttons.find(b => b.textContent?.includes('Import from Drive'));
    expect(importBtn).toBeDefined();
    expect(container.textContent).toContain('Restoring 3 files from Drive…');

    act(() => { importBtn!.click(); });
    expect(importFromDrive).toHaveBeenCalledTimes(1);
  });

  it('hides Drive footer when user is not authenticated', () => {
    act(() => {
      root.render(React.createElement(LoreView, makeProps({ authed: false, documents: [] })));
    });

    expect(container.textContent).not.toContain('Import from Drive');
    expect(container.textContent).not.toContain('Sync to Drive');
  });

  it('C3-V2: forwards searchError from useLibrarySearch to LoreSearchBar when content search fails', async () => {
    vi.useFakeTimers();
    const origChrome = (globalThis as { chrome?: unknown }).chrome;
    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        lastError: undefined,
        sendMessage: vi.fn((_msg: unknown, cb: (res: unknown) => void) => {
          cb({ success: false, error: 'index offline' });
        }),
      },
    };
    try {
      await act(async () => {
        root.render(React.createElement(LoreView, makeProps({ searchQuery: 'quantum' })));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
      expect(container.textContent).toContain('Content search unavailable');
      expect(container.querySelector('[role="status"]')?.textContent).toContain(
        'Could not search document contents',
      );
    } finally {
      vi.useRealTimers();
      (globalThis as { chrome?: unknown }).chrome = origChrome;
    }
  });
});
