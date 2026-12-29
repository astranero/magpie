// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeBlockPre } from '../CodeBlockPre';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('CodeBlockPre copy timer cleanup and reset (FILE-30-FILE-30-06)', () => {
  let container: HTMLDivElement;
  let root: Root;
  let writeText: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('replaces the pending timeout on rapid repeat clicks so copied state does not reset early', async () => {
    act(() => {
      root.render(React.createElement(CodeBlockPre, null, React.createElement('code', null, 'const x = 1;')));
    });

    const btn = container.querySelector('button') as HTMLButtonElement;
    expect(btn.getAttribute('aria-label')).toBe('Copy code block');

    await act(async () => {
      btn.click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith('const x = 1;');
    expect(btn.getAttribute('aria-label')).toBe('Code copied');

    // Advance 1000ms (< 1800ms), click again to restart the 1800ms window.
    await act(async () => {
      vi.advanceTimersByTime(1000);
      btn.click();
      await Promise.resolve();
    });
    expect(btn.getAttribute('aria-label')).toBe('Code copied');

    // At +1000ms after second click (2000ms after first), must STILL show copied.
    act(() => { vi.advanceTimersByTime(1000); });
    expect(btn.getAttribute('aria-label')).toBe('Code copied');

    // After full 1800ms from second click, resets to uncopied.
    act(() => { vi.advanceTimersByTime(850); });
    expect(btn.getAttribute('aria-label')).toBe('Copy code block');
  });

  it('clears the reset timeout on unmount without leaving pending timers', async () => {
    act(() => {
      root.render(React.createElement(CodeBlockPre, null, React.createElement('code', null, 'echo hi')));
    });

    const btn = container.querySelector('button') as HTMLButtonElement;
    await act(async () => {
      btn.click();
      await Promise.resolve();
    });
    expect(vi.getTimerCount()).toBe(1);

    act(() => { root.unmount(); });
    expect(vi.getTimerCount()).toBe(0);
  });
});
