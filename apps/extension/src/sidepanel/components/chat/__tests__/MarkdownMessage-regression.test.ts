// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MarkdownMessage, type MarkdownMessageProps } from '../MarkdownMessage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('MarkdownMessage React.memo prop updates (FILE-21-003)', () => {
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

  const renderMessage = (props: MarkdownMessageProps) => {
    act(() => {
      root.render(React.createElement(MarkdownMessage, props));
    });
  };

  it('re-renders when sources change even if text and flags are unchanged', () => {
    const resolveCitations = vi.fn().mockResolvedValue([]);
    const base: MarkdownMessageProps = {
      text: 'Summary body',
      compact: false,
      streaming: false,
      renderLive: false,
      resolveCitations,
      sources: [{ docId: 'doc-1', docTitle: 'Initial Source' }],
    };

    renderMessage(base);
    expect(container.textContent).toContain('Initial Source');

    renderMessage({
      ...base,
      sources: [{ docId: 'doc-2', docTitle: 'Updated Source' }],
    });
    expect(container.textContent).toContain('Updated Source');
    expect(container.textContent).not.toContain('Initial Source');
  });

  it('uses updated onOpenDocument handler without stale closure', () => {
    const resolveCitations = vi.fn().mockResolvedValue([]);
    const firstHandler = vi.fn();
    const secondHandler = vi.fn();
    const sources = [{ docId: 'doc-42', docTitle: 'Research Paper' }];
    const base: MarkdownMessageProps = {
      text: 'Summary body',
      resolveCitations,
      sources,
      onOpenDocument: firstHandler,
    };

    renderMessage(base);
    renderMessage({ ...base, onOpenDocument: secondHandler });

    const btn = container.querySelector('button');
    expect(btn).not.toBeNull();
    act(() => {
      btn!.click();
    });

    expect(firstHandler).not.toHaveBeenCalled();
    expect(secondHandler).toHaveBeenCalledWith('doc-42');
  });

  it('uses updated onOpenExternalLink handler without stale closure', () => {
    const resolveCitations = vi.fn().mockResolvedValue([]);
    const firstExternal = vi.fn();
    const secondExternal = vi.fn();
    const base: MarkdownMessageProps = {
      text: 'Read [the spec](https://example.com/spec).',
      resolveCitations,
      onOpenExternalLink: firstExternal,
    };

    renderMessage(base);
    renderMessage({ ...base, onOpenExternalLink: secondExternal });

    const link = container.querySelector('a');
    expect(link).not.toBeNull();
    act(() => {
      link!.click();
    });

    expect(firstExternal).not.toHaveBeenCalled();
    expect(secondExternal).toHaveBeenCalledWith('https://example.com/spec');
  });

  it('uses updated resolveCitations prop when text is unchanged', async () => {
    vi.useFakeTimers();
    const firstResolve = vi.fn().mockResolvedValue([]);
    const secondResolve = vi.fn().mockResolvedValue([
      {
        anchorId: 'd1.s1.p1',
        docId: 'doc-1',
        docTitle: 'Cited Doc',
        docUrl: 'https://example.com/doc',
        chunkText: 'excerpt',
        sectionPath: 'Intro',
        heading: 'Intro',
      },
    ]);
    const base: MarkdownMessageProps = {
      text: 'Claim [d1.s1.p1].',
      resolveCitations: firstResolve,
    };

    renderMessage(base);
    await act(async () => {
      vi.advanceTimersByTime(350);
    });
    expect(firstResolve).toHaveBeenCalledTimes(1);

    renderMessage({ ...base, resolveCitations: secondResolve });
    await act(async () => {
      vi.advanceTimersByTime(350);
    });
    expect(secondResolve).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Cited Doc');
  });
});
