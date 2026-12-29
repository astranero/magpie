// @vitest-environment jsdom
import React, { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalDocument, ResolvedCitation } from '../../../types';

vi.mock('../../../../components/ui/button', () => ({
  Button: ({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement('button', { type: 'button', ...rest }, children),
}));

import {
  DocumentHeader,
  DocumentMetadataCard,
  useChunkHighlight,
  useDocumentCitations,
} from '../DocumentChrome';
import type { ChunkHighlight } from '../documentHighlight';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeDoc(overrides: Partial<LocalDocument> = {}): LocalDocument {
  return {
    id: 'doc-1',
    title: 'Sample Doc',
    url: 'https://example.com/article',
    capturedAt: '2026-01-01T00:00:00.000Z',
    wordCount: 42,
    syncedToDrive: false,
    content: 'Alpha paragraph.\n\nBeta paragraph.',
    ...overrides,
  };
}

describe('DocumentHeader & DocumentMetadataCard URL safety', () => {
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

  it('renders external link for valid http(s) URL with rel="noopener noreferrer"', () => {
    act(() => {
      root.render(
        React.createElement(DocumentHeader, {
          document: makeDoc({ url: 'https://example.com/article' }),
          hostname: 'example.com',
          timeAgo: () => '1m ago',
          onBack: vi.fn(),
        }),
      );
    });
    const link = container.querySelector('a[aria-label="Open original URL"]');
    expect(link).not.toBeNull();
    expect(link?.getAttribute('href')).toBe('https://example.com/article');
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it.each([
    ['javascript://x/%0aalert(1)', 'x'],
    ['data://text/html,<script>alert(1)</script>', 'text'],
    ['chrome://extensions', 'extensions'],
    ['file://localhost/etc/passwd', 'localhost'],
  ])('refuses to render <a href> for unsafe URL %s even when hostname=%s is passed', (url, hostname) => {
    act(() => {
      root.render(
        React.createElement(DocumentHeader, {
          document: makeDoc({ url }),
          hostname,
          timeAgo: () => '1m ago',
          onBack: vi.fn(),
        }),
      );
    });
    expect(container.querySelector('a[aria-label="Open original URL"]')).toBeNull();
    expect(container.querySelector('a')).toBeNull();
  });

  it('renders only validated http(s) links in DocumentMetadataCard', () => {
    act(() => {
      root.render(
        React.createElement(DocumentMetadataCard, {
          fmFields: [
            ['source', 'https://example.org/paper'],
            ['evil', 'javascript://x/%0aalert(1)'],
          ],
          fmTags: [],
          showRaw: false,
          onToggleRaw: vi.fn(),
        }),
      );
    });
    const links = Array.from(container.querySelectorAll('a'));
    expect(links).toHaveLength(1);
    expect(links[0].getAttribute('href')).toBe('https://example.org/paper');
    expect(links[0].getAttribute('rel')).toBe('noopener noreferrer');
  });
});

describe('useChunkHighlight stale IPC cancellation', () => {
  let container: HTMLDivElement;
  let root: Root;
  const origChrome = (globalThis as unknown as { chrome?: unknown }).chrome;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    container.remove();
    (globalThis as unknown as { chrome?: unknown }).chrome = origChrome;
  });

  it('ignores out-of-order GET_CHUNK_BY_ANCHOR response after anchor changes or clears', () => {
    const callbacks = new Map<string, (res: { success: boolean; chunk?: { text: string } }) => void>();
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: {
        lastError: undefined,
        sendMessage: (
          payload: { action: string; anchorId: string },
          cb: (res: { success: boolean; chunk?: { text: string } }) => void,
        ) => {
          callbacks.set(payload.anchorId, cb);
        },
      },
    };

    const doc = makeDoc({ content: 'Alpha paragraph.\n\nBeta paragraph.' });
    const latest: { current: ChunkHighlight | null } = { current: null };

    const Harness: React.FC<{ anchorId: string | null }> = ({ anchorId }) => {
      const ref = useRef<HTMLDivElement>(null);
      latest.current = useChunkHighlight(anchorId, doc, ref);
      return React.createElement('div', { ref }, latest.current?.text ?? 'none');
    };

    act(() => { root.render(React.createElement(Harness, { anchorId: 'a1' })); });
    act(() => { root.render(React.createElement(Harness, { anchorId: 'a2' })); });

    // Response for a2 arrives first, then stale a1 arrives late.
    act(() => {
      callbacks.get('a2')?.({ success: true, chunk: { text: 'Beta paragraph.' } });
    });
    expect(latest.current?.text).toBe('Beta paragraph.');

    act(() => {
      callbacks.get('a1')?.({ success: true, chunk: { text: 'Alpha paragraph.' } });
    });
    expect(latest.current?.text).toBe('Beta paragraph.');

    // Navigating away (anchor -> null) clears highlight and ignores further late replies.
    act(() => { root.render(React.createElement(Harness, { anchorId: null })); });
    expect(latest.current).toBeNull();
    act(() => {
      callbacks.get('a2')?.({ success: true, chunk: { text: 'Beta paragraph.' } });
    });
    expect(latest.current).toBeNull();
  });

  it('clears stale highlight when chrome.runtime.lastError occurs (FILE-60-3)', () => {
    const callbacks = new Map<string, (res: { success?: boolean; chunk?: { text?: string } }) => void>();
    const runtimeMock: {
      lastError?: { message: string };
      sendMessage: (
        payload: { action: string; anchorId: string },
        cb: (res: { success?: boolean; chunk?: { text?: string } }) => void,
      ) => void;
    } = {
      lastError: undefined,
      sendMessage: (payload, cb) => {
        callbacks.set(payload.anchorId, cb);
      },
    };
    (globalThis as unknown as { chrome: unknown }).chrome = { runtime: runtimeMock };

    const doc = makeDoc({ content: 'Alpha paragraph.\n\nBeta paragraph.' });
    const latest: { current: ChunkHighlight | null } = { current: null };

    const Harness: React.FC<{ anchorId: string | null }> = ({ anchorId }) => {
      const ref = useRef<HTMLDivElement>(null);
      latest.current = useChunkHighlight(anchorId, doc, ref);
      return React.createElement('div', { ref }, latest.current?.text ?? 'none');
    };

    act(() => {
      root.render(React.createElement(Harness, { anchorId: 'a1' }));
    });
    act(() => {
      callbacks.get('a1')?.({ success: true, chunk: { text: 'Alpha paragraph.' } });
    });
    expect(latest.current?.text).toBe('Alpha paragraph.');

    // Switch to a2 and simulate runtime lastError -> stale a1 highlight must be cleared.
    act(() => {
      root.render(React.createElement(Harness, { anchorId: 'a2' }));
    });
    runtimeMock.lastError = { message: 'Receiving end does not exist' };
    act(() => {
      callbacks.get('a2')?.({});
    });
    expect(latest.current).toBeNull();
  });

  it('respects prefers-reduced-motion when scrolling highlight into view and on DocumentMetadataCard (XC13-11)', () => {
    vi.useFakeTimers();
    const scrollIntoViewMock = vi.fn();
    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockReturnValue({ matches: true }) as unknown as typeof window.matchMedia;

    let cbRef: ((res: { success: boolean; chunk: { text: string } }) => void) | undefined;
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: {
        lastError: undefined,
        sendMessage: (
          _payload: unknown,
          cb: (res: { success: boolean; chunk: { text: string } }) => void,
        ) => {
          cbRef = cb;
        },
      },
    };

    const doc = makeDoc({ content: 'Alpha paragraph.\n\nBeta paragraph.' });
    const Harness: React.FC = () => {
      const ref = useRef<HTMLDivElement>(null);
      useChunkHighlight('a1', doc, ref);
      return React.createElement(
        'div',
        {
          ref: (el: HTMLDivElement | null) => {
            if (el) el.scrollIntoView = scrollIntoViewMock;
            (ref as React.MutableRefObject<HTMLDivElement | null>).current = el;
          },
        },
        React.createElement(DocumentMetadataCard, {
          fmFields: [['author', 'Ada']],
          fmTags: ['ai'],
          showRaw: false,
          onToggleRaw: vi.fn(),
        }),
      );
    };

    try {
      act(() => {
        root.render(React.createElement(Harness));
      });
      act(() => {
        cbRef?.({ success: true, chunk: { text: 'Alpha paragraph.' } });
      });
      act(() => {
        vi.advanceTimersByTime(120);
      });
      expect(scrollIntoViewMock).toHaveBeenCalledWith({ behavior: 'auto', block: 'center' });

      const metaCard = container.querySelector('.animate-in');
      expect(metaCard).not.toBeNull();
      expect(metaCard!.className).toContain('motion-reduce:animate-none');
    } finally {
      window.matchMedia = origMatchMedia;
      vi.useRealTimers();
    }
  });
});

describe('CiteButton clipboard safety and timer management (FILE-60-7)', () => {
  let container: HTMLDivElement;
  let root: Root;
  const origClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    if (origClipboardDescriptor) {
      Object.defineProperty(navigator, 'clipboard', origClipboardDescriptor);
    } else {
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });

  it('does not throw when navigator.clipboard is unavailable', () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    act(() => {
      root.render(
        React.createElement(DocumentHeader, {
          document: makeDoc(),
          hostname: 'example.com',
          timeAgo: () => '1m ago',
          onBack: vi.fn(),
        }),
      );
    });
    const citeBtn = container.querySelector<HTMLButtonElement>('button[title="Copy BibTeX citation to clipboard"]');
    expect(citeBtn).not.toBeNull();
    expect(() => {
      act(() => {
        citeBtn!.click();
      });
    }).not.toThrow();
    expect(citeBtn!.textContent).toContain('Cite');
  });

  it('resets the 2s Copied timer on subsequent clicks and clears it on unmount', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    act(() => {
      root.render(
        React.createElement(DocumentHeader, {
          document: makeDoc(),
          hostname: 'example.com',
          timeAgo: () => '1m ago',
          onBack: vi.fn(),
        }),
      );
    });

    const citeBtn = container.querySelector<HTMLButtonElement>('button[title="Copy BibTeX citation to clipboard"]');
    expect(citeBtn).not.toBeNull();

    await act(async () => {
      citeBtn!.click();
      await Promise.resolve();
    });
    expect(citeBtn!.textContent).toContain('Copied');

    // Click again at t=1500ms; the old 2000ms timer must be cleared so Copied stays active at t=2100ms.
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    await act(async () => {
      citeBtn!.click();
      await Promise.resolve();
    });
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(citeBtn!.textContent).toContain('Copied');

    // Full 2000ms after the second click resets back to Cite.
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(citeBtn!.textContent).toContain('Cite');
  });
});

describe('useDocumentCitations error cleanup (FILE-60-8)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
  });

  it('clears stale citations from previous document when resolveCitations rejects', async () => {
    vi.useFakeTimers();
    let latestMap = new Map<string, { anchorId: string; docTitle: string }>();

    const Harness: React.FC<{
      body: string;
      anchors: string[];
      resolveCitations: (text: string) => Promise<ResolvedCitation[]>;
    }> = ({ body, anchors, resolveCitations }) => {
      latestMap = useDocumentCitations(body, anchors, resolveCitations);
      return React.createElement('div', null, String(latestMap.size));
    };

    const resolveOk = vi.fn().mockResolvedValue([
      {
        anchorId: 'a1',
        docId: 'd1',
        docTitle: 'Doc One',
        docUrl: 'https://example.com/1',
        chunkText: 'txt',
        sectionPath: 'Intro',
        heading: 'Intro',
      },
    ]);
    const anchors1 = ['a1'];
    act(() => {
      root.render(React.createElement(Harness, { body: 'Doc 1 [a1]', anchors: anchors1, resolveCitations: resolveOk }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(latestMap.size).toBe(1);
    expect(latestMap.get('a1')?.docTitle).toBe('Doc One');

    // Switch to another document whose resolveCitations rejects -> previous doc's citations must clear!
    const resolveFail = vi.fn().mockRejectedValue(new Error('network error'));
    const anchors2 = ['b1'];
    act(() => {
      root.render(React.createElement(Harness, { body: 'Doc 2 [b1]', anchors: anchors2, resolveCitations: resolveFail }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(resolveFail).toHaveBeenCalledTimes(1);
    expect(latestMap.size).toBe(0);
  });
});
