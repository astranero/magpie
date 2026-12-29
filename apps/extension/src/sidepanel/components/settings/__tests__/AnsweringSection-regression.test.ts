// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const getCrashLogMock = vi.fn().mockResolvedValue([{ ts: '2026-01-01', msg: 'boot' }]);
const clearCrashLogMock = vi.fn().mockResolvedValue(undefined);

vi.mock('../../../../lib/crash-log', () => ({
  getCrashLog: () => getCrashLogMock(),
  clearCrashLog: () => clearCrashLogMock(),
  formatCrashLog: (log: unknown[]) => JSON.stringify(log),
}));

vi.mock('../../../../components/ui/select', () => ({
  Select: ({ children }: { children: React.ReactNode }) => React.createElement('div', null, children),
  SelectTrigger: ({
    children,
    ...rest
  }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement('button', { type: 'button', ...rest }, children),
  SelectValue: () => React.createElement('span', null, 'Agentic'),
  SelectContent: ({ children }: { children: React.ReactNode }) => React.createElement('div', null, children),
  SelectItem: ({ children }: { children: React.ReactNode }) => React.createElement('div', null, children),
}));

import i18n from '../../../../i18n';
import { AnsweringSection } from '../AnsweringSection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function setInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function findButton(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find((b) =>
    b.textContent?.includes(text),
  );
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    removeItem: (k: string) => { map.delete(k); },
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
  };
}

describe('AnsweringSection form labels, location persistence, and diagnostics timers (FILE-65-6, FILE-65-5)', () => {
  let container: HTMLDivElement;
  let root: Root;
  let setStorageMock: ReturnType<typeof vi.fn>;
  let writeTextMock: ReturnType<typeof vi.fn>;
  let memStorage: Storage;

  beforeEach(() => {
    vi.useFakeTimers();
    memStorage = createMemoryStorage();
    Object.defineProperty(globalThis, 'localStorage', { value: memStorage, configurable: true });
    memStorage.setItem('ara-section-answering', 'true');
    setStorageMock = vi.fn();
    writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextMock },
      configurable: true,
    });
    (globalThis as unknown as { chrome: unknown }).chrome = {
      storage: {
        local: {
          get: vi.fn().mockResolvedValue({}),
          set: setStorageMock,
        },
      },
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    memStorage.clear();
    delete (globalThis as unknown as { chrome?: unknown }).chrome;
    vi.useRealTimers();
  });

  it('associates labels for Your location and Page context, syncs trimmed value on blur, and flushes unsaved edits on unmount (FILE-65-6)', async () => {
    await act(async () => {
      root.render(React.createElement(AnsweringSection));
      await Promise.resolve();
    });

    const locLabel = container.querySelector<HTMLLabelElement>('label[for="answering-user-location"]');
    const locInput = container.querySelector<HTMLInputElement>('#answering-user-location');
    expect(locLabel?.textContent?.trim()).toBe('Your location');
    expect(locInput).not.toBeNull();

    const ctxLabel = container.querySelector<HTMLLabelElement>('label[for="answering-page-context"]');
    const ctxTrigger = container.querySelector<HTMLButtonElement>('#answering-page-context');
    expect(ctxLabel?.id).toBe('answering-page-context-label');
    expect(ctxTrigger?.getAttribute('aria-labelledby')).toBe('answering-page-context-label');

    // Typing and blurring trims both UI state and persisted setting.
    act(() => {
      locInput!.focus();
      setInputValue(locInput!, '  Helsinki  ');
    });
    act(() => {
      locInput!.blur();
    });
    expect(locInput!.value).toBe('Helsinki');
    expect(setStorageMock).toHaveBeenLastCalledWith({ userLocation: 'Helsinki' });

    // Typing without blurring still flushes trimmed location on unmount.
    setStorageMock.mockClear();
    act(() => {
      setInputValue(locInput!, '  Tampere  ');
    });
    act(() => {
      root.unmount();
    });
    expect(setStorageMock).toHaveBeenCalledWith({ userLocation: 'Tampere' });
  });

  it('clears overlapping DiagnosticsControl timers and cancels pending timers on unmount (FILE-65-5)', async () => {
    await act(async () => {
      root.render(React.createElement(AnsweringSection));
      await Promise.resolve();
    });

    const copyBtn = findButton(container, 'Copy crash log')!;
    const clearBtn = findButton(container, 'Clear')!;

    await act(async () => {
      copyBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Copied 1 breadcrumb(s)');

    // Click Clear at 2.5s; copy's original 3s timer must NOT wipe "Cleared" at 3.0s.
    act(() => {
      vi.advanceTimersByTime(2500);
    });
    await act(async () => {
      clearBtn.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Cleared');

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(container.textContent).toContain('Cleared');

    // Unmounting clears the remaining timer.
    expect(vi.getTimerCount()).toBe(1);
    act(() => {
      root.unmount();
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses i18n settings.answering, settings.webFallback, and settings.webFallbackDesc translations (XC-12-02)', async () => {
    try {
      await i18n.changeLanguage('fi');
      await act(async () => {
        root.render(React.createElement(AnsweringSection));
        await Promise.resolve();
      });
      expect(container.textContent).toContain('Vastaaminen');
      expect(container.textContent).toContain('Hae verkosta kun työtilasta ei löydy (keskustelu)');
      expect(container.textContent).toContain('Käyttää hakukoneita keskustelussa');
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});
