// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalDocument } from '../../types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));
vi.mock('../../../components/ui/button', () => ({
  Button: ({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement('button', { type: 'button', ...rest }, children),
}));

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import { DocumentView } from '../DocumentView';
import { LoreView } from '../LoreView';
import { openBrowserShortcuts, ShortcutsSection } from '../settings/AppInfoSections';

function makeDoc(id: string, title: string, content: string, enabled = true): LocalDocument {
  return {
    id,
    title,
    url: 'https://example.com/' + id,
    capturedAt: '2026-06-01T00:00:00.000Z',
    wordCount: 40,
    syncedToDrive: false,
    enabled,
    content,
  };
}

describe('Slice 3 reader find bar, reader actions, and bulk source toggle', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    host.remove();
    vi.restoreAllMocks();
  });

  it('opens in-document find bar via button or Cmd/Ctrl+F, highlights matching blocks, and triggers Download / Ask', () => {
    Element.prototype.scrollIntoView = vi.fn();
    const onDownloadDoc = vi.fn();
    const onAskAboutDocument = vi.fn();
    const doc = makeDoc(
      'doc-1',
      'Sulfide Roadmap',
      '# Sulfide Roadmap\n\nArgyrodite electrolyte delivers 12.4 mS/cm.\n\nStack pressure stays under 5 MPa.\n\nAnother sulfide observation.',
    );

    act(() => {
      root.render(
        React.createElement(DocumentView, {
          document: doc,
          onBack: vi.fn(),
          timeAgo: () => 'now',
          onDownloadDoc,
          onAskAboutDocument,
        }),
      );
    });

    // Download & Ask quick buttons in header
    const dlBtn = host.querySelector('button[aria-label="Download as Markdown"]') as HTMLButtonElement;
    const askBtn = host.querySelector('button[aria-label="Ask Vesper about this source"]') as HTMLButtonElement;
    expect(dlBtn).not.toBeNull();
    expect(askBtn).not.toBeNull();
    act(() => { dlBtn.click(); });
    act(() => { askBtn.click(); });
    expect(onDownloadDoc).toHaveBeenCalledWith(doc);
    expect(onAskAboutDocument).toHaveBeenCalledWith(doc);

    // Open Find bar via Cmd+F
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', metaKey: true, cancelable: true }));
    });
    const findInput = host.querySelector('input[aria-label="Find in document"]') as HTMLInputElement;
    expect(findInput).not.toBeNull();

    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(findInput, 'sulfide');
      findInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    expect(host.querySelectorAll('.vesper-find-match').length).toBeGreaterThanOrEqual(2);
    expect(host.querySelectorAll('.vesper-find-active').length).toBe(1);
    expect(host.textContent).toContain('1/2');

    // Step to next match via Next button
    const nextBtn = host.querySelector('button[aria-label="Next match"]') as HTMLButtonElement;
    act(() => { nextBtn.click(); });
    expect(host.textContent).toContain('2/2');

    // Close find bar clears all highlights
    const closeBtn = host.querySelector('button[aria-label="Close find bar"]') as HTMLButtonElement;
    act(() => { closeBtn.click(); });
    expect(host.querySelector('input[aria-label="Find in document"]')).toBeNull();
    expect(host.querySelectorAll('.vesper-find-match').length).toBe(0);
  });

  it('renders bulk active count and Mute all / Enable all toggle in LoreView when >= 2 workspace sources exist', () => {
    const toggleAllDocs = vi.fn();
    const docs = [
      makeDoc('d1', 'First Paper', '# First', true),
      makeDoc('d2', 'Second Paper', '# Second', true),
    ];

    act(() => {
      root.render(
        React.createElement(LoreView, {
          documents: docs,
          globalDocuments: docs,
          authed: false,
          syncing: false,
          toggleDoc: vi.fn(),
          toggleAllDocs,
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
          timeAgo: () => 'now',
          onDocumentClick: vi.fn(),
          searchQuery: '',
          setSearchQuery: vi.fn(),
        }),
      );
    });

    expect(host.textContent).toContain('2/2 active in chat');
    const muteBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.trim() === 'Mute all',
    ) as HTMLButtonElement;
    expect(muteBtn).toBeDefined();
    act(() => { muteBtn.click(); });
    expect(toggleAllDocs).toHaveBeenCalledWith(['d1', 'd2'], false);

    // When all muted, shows Enable all
    act(() => {
      root.render(
        React.createElement(LoreView, {
          documents: docs.map((d) => ({ ...d, enabled: false })),
          globalDocuments: docs,
          authed: false,
          syncing: false,
          toggleDoc: vi.fn(),
          toggleAllDocs,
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
          timeAgo: () => 'now',
          onDocumentClick: vi.fn(),
          searchQuery: '',
          setSearchQuery: vi.fn(),
        }),
      );
    });
    expect(host.textContent).toContain('0/2 active in chat');
    const enableBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.trim() === 'Enable all',
    ) as HTMLButtonElement;
    expect(enableBtn).toBeDefined();
    act(() => { enableBtn.click(); });
    expect(toggleAllDocs).toHaveBeenCalledWith(['d1', 'd2'], true);

    // Partial state (1/2 active) offers BOTH Enable all and Mute all; search filter labels as matching active
    act(() => {
      root.render(
        React.createElement(LoreView, {
          documents: [
            makeDoc('d1', 'First Paper', '# First', true),
            makeDoc('d2', 'Second Paper', '# Second', false),
          ],
          globalDocuments: docs,
          authed: false,
          syncing: false,
          toggleDoc: vi.fn(),
          toggleAllDocs,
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
          timeAgo: () => 'now',
          onDocumentClick: vi.fn(),
          searchQuery: 'Paper',
          setSearchQuery: vi.fn(),
        }),
      );
    });
    expect(host.textContent).toContain('1/2 matching active');
    const btns = Array.from(host.querySelectorAll('button')).map((b) => b.textContent?.trim());
    expect(btns).toContain('Enable all');
    expect(btns).toContain('Mute all');
  });

  it('deduplicates nested blockquote/list blocks in DocumentFindBar, closes Find on Esc from anywhere, and re-focuses on repeat Cmd+F', () => {
    Element.prototype.scrollIntoView = vi.fn();
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    const doc = makeDoc(
      'doc-nested',
      'Nested Doc',
      '> Quoted argyrodite finding.\n\n- Loose argyrodite item\n\n- Second loose item\n\n- Argyrodite parent\n  - Argyrodite child',
    );
    const parentEscSpy = vi.fn();
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !e.defaultPrevented) parentEscSpy();
    });

    act(() => {
      root.render(
        React.createElement(DocumentView, {
          document: doc,
          onBack: vi.fn(),
          timeAgo: () => 'now',
        }),
      );
    });

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', metaKey: true, cancelable: true }));
    });
    const findInput = host.querySelector('input[aria-label="Find in document"]') as HTMLInputElement;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(findInput, 'argyrodite');
      findInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // Blockquote>p (1) + loose li>p (1) + nested parent li (1) + child li (1) = 4 (NOT 6!)
    expect(host.querySelectorAll('.vesper-find-match').length).toBe(4);
    expect(host.textContent).toContain('1/4');

    // Click Next button so focus leaves the input, then press Cmd+F -> must re-focus input
    const nextBtn = host.querySelector('button[aria-label="Next match"]') as HTMLButtonElement;
    nextBtn.focus();
    expect(document.activeElement).toBe(nextBtn);
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', metaKey: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(findInput);

    // Move focus back to Next button and press Escape -> closes Find bar WITHOUT bubbling to parent hotkeys
    nextBtn.focus();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    });
    expect(host.querySelector('input[aria-label="Find in document"]')).toBeNull();
    expect(parentEscSpy).not.toHaveBeenCalled();
    rafSpy.mockRestore();
  });

  it('openBrowserShortcuts shows inline Firefox about:addons guidance without illegal tabs.create', () => {
    const origChrome = (globalThis as Record<string, unknown>).chrome;
    const origBrowser = (globalThis as Record<string, unknown>).browser;
    const createTab = vi.fn();

    try {
      // Firefox target
      (globalThis as Record<string, unknown>).chrome = { tabs: { create: createTab } };
      (globalThis as Record<string, unknown>).browser = { sidebarAction: { open: vi.fn() } };
      const ffHint = openBrowserShortcuts();
      expect(ffHint).toContain('about:addons');
      expect(createTab).not.toHaveBeenCalled();

      // Safari target
      delete (globalThis as Record<string, unknown>).browser;
      (globalThis as Record<string, unknown>).chrome = { tabs: { create: createTab } };
      const safariHint = openBrowserShortcuts();
      expect(safariHint).toContain('Safari');
      expect(createTab).not.toHaveBeenCalled();

      // Chromium target
      (globalThis as Record<string, unknown>).chrome = {
        sidePanel: { open: vi.fn() },
        tabs: { create: createTab },
      };
      expect(openBrowserShortcuts()).toBeNull();
      expect(createTab).toHaveBeenCalledWith({ url: 'chrome://extensions/shortcuts' });
      expect(ShortcutsSection).toBeDefined();
    } finally {
      (globalThis as Record<string, unknown>).chrome = origChrome;
      (globalThis as Record<string, unknown>).browser = origBrowser;
    }
  });
});
