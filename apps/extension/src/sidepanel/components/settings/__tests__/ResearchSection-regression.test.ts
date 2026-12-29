// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../components/ui/input', () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) =>
    React.createElement('input', props),
}));

vi.mock('../../../../components/ui/select', () => ({
  Select: ({ children }: { children: React.ReactNode }) =>
    React.createElement('div', { 'data-mock-select': 'true' }, children),
  SelectTrigger: ({
    children,
    ...rest
  }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement('button', { type: 'button', role: 'combobox', ...rest }, children),
  SelectValue: () => React.createElement('span', null),
  SelectContent: ({ children }: { children: React.ReactNode }) =>
    React.createElement('div', null, children),
  SelectItem: ({ children, value }: { children: React.ReactNode; value: string }) =>
    React.createElement('div', { 'data-value': value }, children),
}));

import i18n from '../../../../i18n';
import {
  normalizeContextTokens,
  ResearchApisSection,
  ResearchSection,
} from '../ResearchSection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function installMockChrome() {
  const store: Record<string, unknown> = {};
  const getMock = vi.fn(async (keys: string[]) => {
    const out: Record<string, unknown> = {};
    for (const k of keys) {
      if (k in store) out[k] = store[k];
    }
    return out;
  });
  const setMock = vi.fn(async (patch: Record<string, unknown>) => {
    Object.assign(store, patch);
  });
  (globalThis as unknown as { chrome: unknown }).chrome = {
    storage: {
      local: { get: getMock, set: setMock },
    },
  };
  return { store, getMock, setMock };
}

type MockStorageEnv = ReturnType<typeof installMockChrome>;

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function openCollapsedSections(container: HTMLElement): void {
  const closed = container.querySelectorAll<HTMLButtonElement>('button[aria-expanded="false"]');
  closed.forEach((btn) => btn.click());
}

describe('ResearchSection & ResearchApisSection regressions (FILE-49-1, FILE-49-2, FILE-49-4, XC-12-02)', () => {
  let env: MockStorageEnv;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    await i18n.changeLanguage('en');
    env = installMockChrome();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    act(() => {
      root.unmount();
    });
    container.remove();
    delete (globalThis as unknown as { chrome?: unknown }).chrome;
    await i18n.changeLanguage('en');
  });

  it('associates every form label with its control via unique htmlFor/id in both sections (FILE-49-2)', async () => {
    await act(async () => {
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(ResearchSection),
          React.createElement(ResearchApisSection),
        ),
      );
    });
    await act(async () => {
      openCollapsedSections(container);
    });

    const labels = Array.from(container.querySelectorAll('label'));
    // 4 selects + 2 advanced inputs in ResearchSection + 8 API key inputs in ResearchApisSection
    expect(labels.length).toBe(14);

    const seenIds = new Set<string>();
    for (const label of labels) {
      const targetId = label.getAttribute('for');
      expect(targetId, `Missing htmlFor on label "${label.textContent}"`).toBeTruthy();
      expect(seenIds.has(targetId!), `Duplicate id "${targetId}"`).toBe(false);
      seenIds.add(targetId!);
      const control = document.getElementById(targetId!);
      expect(control, `Missing control for label "${label.textContent}"`).not.toBeNull();
    }
  });

  it('syncs displayed contextTokens input state when clamping or defaulting onBlur (FILE-49-1)', async () => {
    await act(async () => {
      root.render(React.createElement(ResearchSection));
    });
    await act(async () => {
      openCollapsedSections(container);
    });

    const input = container.querySelector('input[type="number"]') as HTMLInputElement;
    expect(input).not.toBeNull();

    // Below minimum (1000) -> clamped to 2048 in storage AND displayed input
    await act(async () => {
      setInputValue(input, '1000');
    });
    await act(async () => {
      input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(env.setMock).toHaveBeenLastCalledWith({ contextTokens: 2048 });
    expect(input.value).toBe('2048');

    // Zero -> defaults to 32768 in storage AND displayed input
    await act(async () => {
      setInputValue(input, '0');
    });
    await act(async () => {
      input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(env.setMock).toHaveBeenLastCalledWith({ contextTokens: 32768 });
    expect(input.value).toBe('32768');

    // Blank -> defaults to 32768 in storage AND displayed input
    await act(async () => {
      setInputValue(input, '');
    });
    await act(async () => {
      input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(env.setMock).toHaveBeenLastCalledWith({ contextTokens: 32768 });
    expect(input.value).toBe('32768');
  });

  it('logs and displays an error when saving search API keys fails, then clears on retry success (FILE-49-4)', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    env.setMock.mockRejectedValueOnce(new Error('QUOTA_BYTES exceeded'));

    await act(async () => {
      root.render(React.createElement(ResearchApisSection));
    });
    await act(async () => {
      openCollapsedSections(container);
    });

    const tavilyInput = container.querySelector('input[placeholder="tvly-…"]') as HTMLInputElement;
    expect(tavilyInput).not.toBeNull();

    await act(async () => {
      setInputValue(tavilyInput, 'tvly-secret-key');
    });
    await act(async () => {
      tavilyInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      await Promise.resolve();
    });

    expect(errorSpy).toHaveBeenCalled();
    const alert = container.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert!.textContent).toContain('QUOTA_BYTES exceeded');

    // Subsequent successful save clears the error banner
    await act(async () => {
      tavilyInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      await Promise.resolve();
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('uses i18n settings.research title translation (XC-12-02 owned slice)', async () => {
    await i18n.changeLanguage('fi');
    await act(async () => {
      root.render(React.createElement(ResearchSection));
    });
    expect(container.textContent).toContain('Tutkimus');
  });

  it('normalizeContextTokens clamps low/negative values and defaults empty/zero/invalid inputs', () => {
    expect(normalizeContextTokens('1000')).toBe(2048);
    expect(normalizeContextTokens('-500')).toBe(2048);
    expect(normalizeContextTokens('0')).toBe(32768);
    expect(normalizeContextTokens('')).toBe(32768);
    expect(normalizeContextTokens('not-a-number')).toBe(32768);
    expect(normalizeContextTokens('65536')).toBe(65536);
  });
});
