// @vitest-environment jsdom
import React, { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalDocument } from '../../../types';

vi.mock('../../../../components/ui/button', () => ({
  Button: ({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement('button', { type: 'button', ...rest }, children),
}));

import {
  DocumentHeader,
  DocumentMetadataCard,
  useChunkHighlight,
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
});
