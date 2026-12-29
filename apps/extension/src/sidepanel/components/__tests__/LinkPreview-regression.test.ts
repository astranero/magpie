// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../components/ui/button', () => ({
  Button: ({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement('button', { type: 'button', ...rest }, children),
}));
vi.mock('@/components/ui/button', () => ({
  Button: ({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement('button', { type: 'button', ...rest }, children),
}));

import { LinkPreview, type LinkPreviewState } from '../LinkPreview';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

describe('LinkPreview regression tests (FILE-33-FILE-33-1 & FILE-33-FILE-33-2)', () => {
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
    vi.restoreAllMocks();
  });

  it('FILE-33-FILE-33-2: resets body scrollTop to 0 when following a link to a new preview.url', () => {
    const basePreview: LinkPreviewState = {
      url: 'https://example.com/page-1',
      title: 'Page 1',
      markdown: 'Some long markdown content on page 1.',
      loading: false,
    };

    act(() => {
      root.render(
        React.createElement(LinkPreview, {
          preview: basePreview,
          onClose: vi.fn(),
          onCapture: vi.fn(),
          onFollow: vi.fn(),
        }),
      );
    });

    const scrollBox = container.querySelector<HTMLDivElement>('.overflow-y-auto')!;
    expect(scrollBox).not.toBeNull();
    scrollBox.scrollTop = 260;
    expect(scrollBox.scrollTop).toBe(260);

    // Updating non-URL state on the same URL preserves scroll position
    act(() => {
      root.render(
        React.createElement(LinkPreview, {
          preview: { ...basePreview, captured: true },
          onClose: vi.fn(),
          onCapture: vi.fn(),
          onFollow: vi.fn(),
        }),
      );
    });
    expect(scrollBox.scrollTop).toBe(260);

    // Following an internal link changes preview.url -> scroll resets to 0
    act(() => {
      root.render(
        React.createElement(LinkPreview, {
          preview: {
            url: 'https://example.com/page-2',
            title: 'Page 2',
            markdown: 'Page 2 content.',
            loading: false,
          },
          onClose: vi.fn(),
          onCapture: vi.fn(),
          onFollow: vi.fn(),
        }),
      );
    });
    expect(scrollBox.scrollTop).toBe(0);
  });

  it('FILE-33-FILE-33-1 (already handled by useModalDialogFocus): inline onClose re-renders do not steal focus or break restoration', () => {
    const trigger = document.createElement('button');
    trigger.textContent = 'Open Preview';
    document.body.appendChild(trigger);
    trigger.focus();

    const onClose = vi.fn();
    const preview: LinkPreviewState = {
      url: 'https://example.com/article',
      title: 'Article',
      markdown: 'Body text',
      loading: false,
    };

    act(() => {
      root.render(
        React.createElement(LinkPreview, {
          preview,
          onClose: () => onClose(),
          onCapture: vi.fn(),
          onFollow: vi.fn(),
        }),
      );
    });

    const captureBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Capture to workspace'),
    )!;
    captureBtn.focus();
    expect(document.activeElement).toBe(captureBtn);

    // Re-render with a fresh inline onClose arrow function (like App.tsx:157)
    act(() => {
      root.render(
        React.createElement(LinkPreview, {
          preview: { ...preview, capturing: true },
          onClose: () => onClose(),
          onCapture: vi.fn(),
          onFollow: vi.fn(),
        }),
      );
    });
    expect(document.activeElement).toBe(captureBtn);

    // Unmounting restores focus to the original trigger button
    act(() => {
      root.render(null);
    });
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });
});
