// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { LocalDocument } from '../../../types';

vi.mock('../../../../components/ui/button', () => ({
  Button: ({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement('button', { type: 'button', ...rest }, children),
}));

import i18n from '../../../../i18n';
import { filterLoreDocuments, LoreEmptyState, LoreTabToggle, ResearchSourcesGroup } from '../LoreViewParts';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeDoc(id: string, title: string, url: string): LocalDocument {
  return {
    id,
    title,
    url,
    capturedAt: '2026-01-01T00:00:00.000Z',
    wordCount: 300,
    syncedToDrive: false,
  };
}

describe('ResearchSourcesGroup external URL safety', () => {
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

  it('opens valid http(s) URLs with noopener,noreferrer and hides button for unsafe schemes', () => {
    const docs: LocalDocument[] = [
      makeDoc('safe', 'Valid Paper', 'https://example.org/paper'),
      makeDoc('js', 'JS Payload', 'javascript:alert(1)'),
      makeDoc('data', 'Data Payload', 'data:text/html,<script>alert(1)</script>'),
      makeDoc('file', 'File Payload', 'file:///etc/passwd'),
      makeDoc('chrome', 'Chrome Payload', 'chrome://extensions'),
    ];

    act(() => {
      root.render(
        React.createElement(ResearchSourcesGroup, {
          docs,
          onDocumentClick: vi.fn(),
        }),
      );
    });

    const buttons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[title="Open original source"]'),
    );
    expect(buttons).toHaveLength(1);
    expect(buttons[0].getAttribute('aria-label')).toBe('Open source for Valid Paper');

    act(() => { buttons[0].click(); });
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledWith(
      'https://example.org/paper',
      '_blank',
      'noopener,noreferrer',
    );
  });
});

describe('filterLoreDocuments tag: filtering (FILE-51-2)', () => {
  function makeTaggedDoc(id: string, title: string, content: string): LocalDocument {
    return {
      id,
      title,
      url: `https://example.com/${id}`,
      content,
      capturedAt: '2026-01-01T00:00:00.000Z',
      wordCount: 100,
      syncedToDrive: false,
    };
  }

  const docs: LocalDocument[] = [
    makeTaggedDoc(
      'tagged-ai',
      'Transformer Paper',
      '---\ntitle: "Transformer Paper"\ntags:\n  - research-assistant\n  - ai-safety\n---\n\nAttention is all you need.',
    ),
    makeTaggedDoc(
      'body-only-ai',
      'Cooking Recipes',
      '---\ntitle: "Cooking Recipes"\ntags:\n  - culinary\n---\n\nContains the letters ai inside main body text and https://ai.example.com.',
    ),
    makeTaggedDoc(
      'no-frontmatter',
      'Plain Note',
      'Plain markdown mentioning ai without any frontmatter.',
    ),
  ];

  it('matches only frontmatter tags and ignores matches in body text or URLs', () => {
    const matched = filterLoreDocuments(docs, 'tag:ai');
    expect(matched.map(d => d.id)).toEqual(['tagged-ai']);
  });

  it('matches frontmatter tags case-insensitively', () => {
    const matched = filterLoreDocuments(docs, 'TAG:CULINARY');
    expect(matched.map(d => d.id)).toEqual(['body-only-ai']);
  });

  it('returns the full list when tag: query has no tag value', () => {
    expect(filterLoreDocuments(docs, 'tag:').map(d => d.id)).toEqual([
      'tagged-ai',
      'body-only-ai',
      'no-frontmatter',
    ]);
    expect(filterLoreDocuments(docs, 'tag:   ')).toHaveLength(3);
  });
});

describe('LoreTabToggle aria-pressed semantics (FILE-51-4)', () => {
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
  });

  it('sets aria-pressed accurately on Workspace and Global Lore buttons', () => {
    const onSelect = vi.fn();
    act(() => {
      root.render(
        React.createElement(LoreTabToggle, {
          showLore: false,
          workspaceLabel: 'Workspace',
          globalLabel: 'Global Lore',
          onSelect,
        }),
      );
    });

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button'));
    expect(buttons).toHaveLength(2);
    expect(buttons[0].getAttribute('aria-pressed')).toBe('true');
    expect(buttons[1].getAttribute('aria-pressed')).toBe('false');

    act(() => {
      root.render(
        React.createElement(LoreTabToggle, {
          showLore: true,
          workspaceLabel: 'Workspace',
          globalLabel: 'Global Lore',
          onSelect,
        }),
      );
    });
    expect(buttons[0].getAttribute('aria-pressed')).toBe('false');
    expect(buttons[1].getAttribute('aria-pressed')).toBe('true');
  });
});

describe('LoreEmptyState i18n integration (XC-12-04)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    await i18n.changeLanguage('en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    act(() => { root.unmount(); });
    container.remove();
    await i18n.changeLanguage('en');
  });

  it('renders t("lore.noDocuments") for both workspace and global empty states in en and fi', async () => {
    act(() => {
      root.render(
        React.createElement(LoreEmptyState, {
          searchQuery: '',
          showLore: false,
          onClearSearch: vi.fn(),
        }),
      );
    });
    expect(container.textContent).toContain('No documents yet');

    await act(async () => {
      await i18n.changeLanguage('fi');
    });
    expect(container.textContent).toContain('Ei dokumentteja vielä');
    expect(container.textContent).toContain('Kaappaa');

    act(() => {
      root.render(
        React.createElement(LoreEmptyState, {
          searchQuery: '',
          showLore: true,
          onClearSearch: vi.fn(),
        }),
      );
    });
    expect(container.textContent).toContain('Ei dokumentteja vielä');
  });
});
