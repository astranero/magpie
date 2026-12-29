// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { LocalDocument } from '../../../types';

vi.mock('../../../../components/ui/button', () => ({
  Button: ({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement('button', { type: 'button', ...rest }, children),
}));

import { LoreDocumentCard } from '../LoreDocumentCard';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeDoc(url: string): LocalDocument {
  return {
    id: 'doc-1',
    title: 'Saved Source',
    url,
    capturedAt: '2026-01-01T00:00:00.000Z',
    wordCount: 120,
    syncedToDrive: false,
    enabled: true,
  };
}

describe('LoreDocumentCard external URL safety', () => {
  let container: HTMLDivElement;
  let root: Root;
  let openSpy: MockInstance<Parameters<typeof window.open>, ReturnType<typeof window.open>>;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    container.remove();
    openSpy.mockRestore();
  });

  function renderCard(url: string): void {
    act(() => {
      root.render(
        React.createElement(LoreDocumentCard, {
          doc: makeDoc(url),
          showLore: false,
          isLinked: true,
          deleteArmed: false,
          timeAgo: () => '2m ago',
          toggleDoc: vi.fn(),
          downloadDoc: vi.fn(),
          linkDocument: vi.fn(),
          unlinkDocument: vi.fn(),
          onDocumentClick: vi.fn(),
          onDeleteClick: vi.fn(),
        }),
      );
    });
  }

  it('opens valid http(s) URL with noopener,noreferrer', () => {
    renderCard('https://example.com/post?id=42');
    const btn = container.querySelector<HTMLButtonElement>('button[title="Open original source"]');
    expect(btn).not.toBeNull();
    act(() => { btn?.click(); });
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledWith(
      'https://example.com/post?id=42',
      '_blank',
      'noopener,noreferrer',
    );
  });

  it.each([
    'javascript:alert(1)',
    'javascript://x/%0aalert(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'chrome://settings',
    'vbscript:msgbox(1)',
    'mailto:test@example.com',
  ])('does not render external open button for unsafe URL %s', (unsafeUrl) => {
    renderCard(unsafeUrl);
    expect(container.querySelector('button[title="Open original source"]')).toBeNull();
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('FILE-46-05: sets type="button" on all card buttons and descriptive aria-labels on icon-only DocActionRow controls', () => {
    renderCard('https://example.com/article');

    const allButtons = Array.from(container.querySelectorAll<HTMLButtonElement>('button'));
    expect(allButtons.length).toBeGreaterThanOrEqual(6);
    for (const btn of allButtons) {
      expect(btn.getAttribute('type')).toBe('button');
    }

    const readBtn = container.querySelector<HTMLButtonElement>('button[title="Read full document text"]');
    const exportBtn = container.querySelector<HTMLButtonElement>('button[title="Export as Markdown"]');
    const sourceBtn = container.querySelector<HTMLButtonElement>('button[title="Open original source"]');

    expect(readBtn?.getAttribute('aria-label')).toBe('Read Saved Source');
    expect(exportBtn?.getAttribute('aria-label')).toBe('Export Saved Source as Markdown');
    expect(sourceBtn?.getAttribute('aria-label')).toBe('Open original source for Saved Source');
  });
});
