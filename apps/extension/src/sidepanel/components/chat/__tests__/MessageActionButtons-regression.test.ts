// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CopyButton } from '../MessageActionButtons';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('CopyButton timer lifecycle (FILE-68-3)', () => {
  let container: HTMLDivElement;
  let root: Root;
  let writeTextMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextMock },
      configurable: true,
    });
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

  it('resets the 2s timer on rapid re-clicks instead of clearing copied state early', async () => {
    act(() => {
      root.render(React.createElement(CopyButton, { text: 'Hello world [1]' }));
    });

    const btn = container.querySelector('button')!;
    await act(async () => {
      btn.click();
      await Promise.resolve();
    });
    expect(btn.textContent).toContain('Copied');

    // Click again at 1.5s — the original 2s timeout must be cleared.
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    await act(async () => {
      btn.click();
      await Promise.resolve();
    });
    expect(writeTextMock).toHaveBeenCalledTimes(2);

    // At 2.1s from first click (600ms after second click), it must still show Copied.
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(btn.textContent).toContain('Copied');

    // After full 2s from second click, it returns to Copy.
    act(() => {
      vi.advanceTimersByTime(1400);
    });
    expect(btn.textContent).toContain('Copy');
    expect(btn.textContent).not.toContain('Copied');
  });

  it('clears pending timeout on unmount without leaking timers', async () => {
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    act(() => {
      root.render(React.createElement(CopyButton, { text: 'Copy me' }));
    });

    await act(async () => {
      container.querySelector('button')!.click();
      await Promise.resolve();
    });
    expect(vi.getTimerCount()).toBe(1);

    act(() => {
      root.unmount();
    });
    expect(clearTimeoutSpy).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    clearTimeoutSpy.mockRestore();
  });
});
