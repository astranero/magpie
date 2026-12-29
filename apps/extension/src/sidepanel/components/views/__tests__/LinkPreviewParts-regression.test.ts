// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../components/ui/button', () => ({
  Button: ({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement('button', { type: 'button', ...rest }, children),
}));

import { LinkPreviewBody, type LinkPreviewState } from '../LinkPreviewParts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('LinkPreviewBody markdown link handling and HAST node stripping (FILE-61-003, FILE-61-004)', () => {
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

  const renderPreview = (markdown: string, url = 'https://docs.example.com/guide/intro', onFollow = vi.fn()) => {
    const preview: LinkPreviewState = {
      url,
      title: 'Example',
      markdown,
      loading: false,
    };
    act(() => {
      root.render(React.createElement(LinkPreviewBody, { preview, onFollow }));
    });
    return onFollow;
  };

  it('resolves relative paths against preview.url and routes clicks through onFollow', () => {
    const onFollow = renderPreview(
      'Visit [pricing](/pricing), [next](setup.md), and [parent](../faq?v=2#q1).',
    );

    const links = Array.from(container.querySelectorAll('a'));
    expect(links).toHaveLength(3);
    expect(links[0].getAttribute('href')).toBe('https://docs.example.com/pricing');
    expect(links[1].getAttribute('href')).toBe('https://docs.example.com/guide/setup.md');
    expect(links[2].getAttribute('href')).toBe('https://docs.example.com/faq?v=2#q1');

    act(() => {
      links[0].click();
      links[1].click();
      links[2].click();
    });
    expect(onFollow).toHaveBeenNthCalledWith(1, 'https://docs.example.com/pricing');
    expect(onFollow).toHaveBeenNthCalledWith(2, 'https://docs.example.com/guide/setup.md');
    expect(onFollow).toHaveBeenNthCalledWith(3, 'https://docs.example.com/faq?v=2#q1');
  });

  it('renders #fragment and GFM footnote links without target="_blank"', () => {
    renderPreview('Jump to [section](#details) or note[^1].\n\n[^1]: Detail.');

    const links = Array.from(container.querySelectorAll('a'));
    expect(links.length).toBeGreaterThanOrEqual(3);
    for (const link of links) {
      expect(link.getAttribute('href')?.startsWith('#')).toBe(true);
      expect(link.hasAttribute('target')).toBe(false);
    }
  });

  it('renders sanitized unsafe URLs and unresolvable relative URLs as non-navigating spans', () => {
    renderPreview(
      'Bad [js](javascript:alert(1)), [data](data:text/html,x), [rel](/pricing).',
      'not-a-valid-base-url',
    );

    expect(container.querySelectorAll('a')).toHaveLength(0);
    expect(container.textContent).toContain('js');
    expect(container.textContent).toContain('data');
    expect(container.textContent).toContain('rel');
  });

  it('does not leak react-markdown HAST node prop onto rendered <a> elements', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    renderPreview('Read [spec](https://example.org/spec) and [sec](#top).');

    const links = Array.from(container.querySelectorAll('a'));
    expect(links).toHaveLength(2);
    for (const link of links) {
      expect(link.hasAttribute('node')).toBe(false);
    }
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
