// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { LocalDocument } from '../../../types';

vi.mock('../../../../components/ui/button', () => ({
  Button: ({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement('button', { type: 'button', ...rest }, children),
}));

import { ResearchSourcesGroup } from '../LoreViewParts';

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
