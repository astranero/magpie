// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../components/ui/button', () => ({
  Button: ({
    children,
    variant: _variant,
    size: _size,
    ...rest
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: string; size?: string }) =>
    React.createElement('button', { type: rest.type ?? 'button', ...rest }, children),
}));

vi.mock('../../../../components/ui/input', () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) =>
    React.createElement('input', props),
}));

import {
  buildCliModelEntries,
  CompanionTokenField,
  copyTokenToClipboard,
  DetectedCliOptions,
  resolveCliDisplayValue,
  resolveCliTemplate,
} from '../LocalCliSection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('LocalCliSection CompanionTokenField regressions', () => {
  let store: Record<string, unknown>;
  let setMock: ReturnType<typeof vi.fn>;
  let writeTextMock: ReturnType<typeof vi.fn>;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    store = {};
    setMock = vi.fn().mockImplementation(async (patch: Record<string, unknown>) => {
      Object.assign(store, patch);
    });
    (globalThis as unknown as { chrome: unknown }).chrome = {
      storage: {
        local: {
          get: vi.fn().mockImplementation(async (keys: string[]) => {
            const out: Record<string, unknown> = {};
            for (const k of keys) out[k] = store[k];
            return out;
          }),
          set: setMock,
        },
      },
    };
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
    delete (globalThis as unknown as { chrome?: unknown }).chrome;
  });

  it('associates the Companion token label with its input via htmlFor/id (FILE-79-3)', async () => {
    await act(async () => {
      root.render(React.createElement(CompanionTokenField, { visible: true }));
    });

    const label = container.querySelector<HTMLLabelElement>('label[for="companion-token-input"]');
    const input = container.querySelector<HTMLInputElement>('input#companion-token-input');
    expect(label).not.toBeNull();
    expect(input).not.toBeNull();
    expect(input?.type).toBe('password');
  });

  it('describes companion-mcp.js v1.4 ephemeral startup token and MAGPIE_COMPANION_TOKEN accurately (XC-19-05)', async () => {
    await act(async () => {
      root.render(React.createElement(CompanionTokenField, { visible: true }));
    });

    const text = container.textContent || '';
    expect(text).toContain('companion-mcp.js');
    expect(text).toContain('MAGPIE_COMPANION_TOKEN');
    expect(text).toMatch(/ephemeral token/i);
    expect(text).not.toMatch(/any web page you visit/i);
    expect(text).not.toMatch(/shell-exec/i);
  });

  it('supports show/hide toggle and surfaces clipboard copy success with auto-reset (FILE-79-4)', async () => {
    await act(async () => {
      root.render(React.createElement(CompanionTokenField, { visible: true }));
    });

    const input = container.querySelector<HTMLInputElement>('#companion-token-input')!;
    const toggleBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show companion token"]',
    )!;
    expect(toggleBtn).not.toBeNull();
    expect(toggleBtn.getAttribute('aria-pressed')).toBe('false');
    expect(input.type).toBe('password');

    act(() => {
      toggleBtn.click();
    });
    expect(input.type).toBe('text');
    expect(toggleBtn.getAttribute('aria-label')).toBe('Hide companion token');
    expect(toggleBtn.getAttribute('aria-pressed')).toBe('true');

    act(() => {
      toggleBtn.click();
    });
    expect(input.type).toBe('password');

    const genBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Generate + copy'),
    )!;
    await act(async () => {
      genBtn.click();
    });
    await flushMicrotasks();

    expect(writeTextMock).toHaveBeenCalledTimes(1);
    expect(store.companionToken).toBe(input.value);
    expect(genBtn.textContent?.trim()).toBe('Copied!');
    expect(container.querySelector('[role="status"]')?.textContent).toContain('copied to clipboard');

    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(genBtn.textContent?.trim()).toBe('Generate + copy');
    expect(container.querySelector('[role="status"]')).toBeNull();
  });

  it('surfaces clipboard failure and reveals the generated token for manual copy (FILE-79-4)', async () => {
    writeTextMock.mockRejectedValueOnce(new Error('Clipboard permission denied'));

    await act(async () => {
      root.render(React.createElement(CompanionTokenField, { visible: true }));
    });

    const input = container.querySelector<HTMLInputElement>('#companion-token-input')!;
    expect(input.type).toBe('password');

    const genBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Generate + copy'),
    )!;
    await act(async () => {
      genBtn.click();
    });
    await flushMicrotasks();

    expect(input.value.length).toBeGreaterThan(0);
    expect(input.type).toBe('text');
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Could not copy to clipboard');
  });

  it('copyTokenToClipboard returns false when clipboard API is missing or throws', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    expect(await copyTokenToClipboard('tok')).toBe(false);

    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
      configurable: true,
    });
    expect(await copyTokenToClipboard('tok')).toBe(false);
  });

  it('maps gh-only detection to gh copilot explain template and display label (C3-V1)', async () => {
    const entries = buildCliModelEntries(['gh']);
    expect(entries).toEqual([
      { model: 'Local CLI (Smart Auto-Select)', group: 'Local CLI', meta: 'cli-auto' },
      { model: 'Local CLI (GitHub Copilot via gh)', group: 'Local CLI', meta: 'cli-gh' },
    ]);
    expect(resolveCliTemplate('cli-gh')).toBe('gh copilot explain "{prompt}"');
    expect(resolveCliDisplayValue('gh copilot explain "{prompt}"')).toBe(
      'Local CLI (GitHub Copilot via gh)',
    );

    const onSelect = vi.fn();
    await act(async () => {
      root.render(
        React.createElement(DetectedCliOptions, {
          availableClis: ['gh'],
          routeChatThroughCli: 'enabled',
          cliCommandTemplate: 'gh copilot explain "{prompt}"',
          onSelectCliTemplate: onSelect,
        }),
      );
    });
    const ghButton = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('GitHub Copilot (gh)'),
    );
    expect(ghButton).toBeDefined();
    expect(ghButton!.textContent).toContain('Active');
    act(() => {
      ghButton!.click();
    });
    expect(onSelect).toHaveBeenCalledWith('gh copilot explain "{prompt}"');
  });
});
