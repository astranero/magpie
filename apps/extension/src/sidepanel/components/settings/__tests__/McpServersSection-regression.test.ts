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

import type { McpServerConfig } from '../../../../lib/mcp-client';
import { McpServersSection, probeOneServer } from '../McpServersSection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface MockChromeEnv {
  store: Record<string, unknown>;
  setMock: ReturnType<typeof vi.fn>;
}

function installMockChrome(servers: McpServerConfig[]): MockChromeEnv {
  const store: Record<string, unknown> = {
    mcpServers: servers,
    mcpSeeded: true,
    mcpSeedVersion: 2,
  };
  const setMock = vi.fn().mockImplementation(async (patch: Record<string, unknown>) => {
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
  return { store, setMock };
}

function setInputValue(el: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

const SAMPLE_SERVER: McpServerConfig = {
  id: 'srv-1',
  name: 'BioMCP Local',
  url: 'http://localhost:8080/mcp',
  enabled: true,
  healthUrl: 'http://localhost:8080/health',
  setupHint: 'pip install biomcp-cli\nbiomcp serve-http --port 8080',
};

function openSection(container: HTMLElement): void {
  const toggle = container.querySelector<HTMLButtonElement>('button[aria-expanded="false"]');
  if (toggle) {
    act(() => {
      toggle.click();
    });
  }
}

describe('McpServersSection reliability, cleanup, and accessibility regressions', () => {
  let env: MockChromeEnv;
  let container: HTMLDivElement;
  let root: Root;
  let writeTextMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    env = installMockChrome([SAMPLE_SERVER]);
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
    vi.unstubAllGlobals();
    delete (globalThis as unknown as { chrome?: unknown }).chrome;
  });

  it('aborts in-flight health probes on unmount and server removal without stale state updates (XC-15-09, FILE-33-7)', async () => {
    const signals: AbortSignal[] = [];
    let resolveProbe!: (res: { ok: boolean }) => void;
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return new Promise<{ ok: boolean }>((resolve) => {
        resolveProbe = resolve;
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(React.createElement(McpServersSection));
    });
    await flushMicrotasks();

    expect(signals.length).toBeGreaterThanOrEqual(1);
    const activeSignal = signals[signals.length - 1];
    expect(activeSignal.aborted).toBe(false);

    // Unmount while the probe is still in-flight: signal must abort immediately.
    act(() => {
      root.unmount();
    });
    expect(activeSignal.aborted).toBe(true);

    // Settling the aborted fetch afterwards must not throw or warn.
    await act(async () => {
      resolveProbe({ ok: true });
      await Promise.resolve();
    });
  });

  it('aborts in-flight health probe when a server is removed from the list (XC-15-09, FILE-33-7)', async () => {
    const signals: AbortSignal[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => {
        if (init?.signal) signals.push(init.signal);
        return new Promise(() => {});
      }),
    );

    await act(async () => {
      root.render(React.createElement(McpServersSection));
    });
    await flushMicrotasks();
    openSection(container);

    expect(signals.length).toBeGreaterThanOrEqual(1);
    const probeSignal = signals[signals.length - 1];
    expect(probeSignal.aborted).toBe(false);

    const removeBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Remove',
    )!;
    await act(async () => {
      removeBtn.click();
    });
    await flushMicrotasks();

    expect(probeSignal.aborted).toBe(true);
  });

  it('probeOneServer reports false on 3s timeout when parentSignal is not aborted (FILE-33-7)', async () => {
    let capturedSignal: AbortSignal | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => {
        capturedSignal = init?.signal ?? undefined;
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Timeout', 'AbortError'));
          });
        });
      }),
    );

    const parent = new AbortController();
    const onHealth = vi.fn();
    probeOneServer(SAMPLE_SERVER, onHealth, parent.signal);

    expect(capturedSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(3000);
    await flushMicrotasks();

    expect(capturedSignal?.aborted).toBe(true);
    expect(onHealth).toHaveBeenCalledWith(SAMPLE_SERVER.id, false);
  });

  it('probeOneServer aborts fetch when parentSignal aborts and suppresses onHealth callback (XC-15-09, FILE-33-7)', async () => {
    let capturedSignal: AbortSignal | undefined;
    let rejectFetch!: (err: unknown) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => {
        capturedSignal = init?.signal ?? undefined;
        return new Promise((_resolve, reject) => {
          rejectFetch = reject;
        });
      }),
    );

    const parent = new AbortController();
    const onHealth = vi.fn();
    probeOneServer(SAMPLE_SERVER, onHealth, parent.signal);

    expect(capturedSignal?.aborted).toBe(false);
    parent.abort();
    expect(capturedSignal?.aborted).toBe(true);

    rejectFetch(new DOMException('Aborted', 'AbortError'));
    await Promise.resolve();
    await Promise.resolve();
    expect(onHealth).not.toHaveBeenCalled();
  });

  it('reverts UI and surfaces alert error when saveMcpServers rejects (FILE-33-5)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })));

    await act(async () => {
      root.render(React.createElement(McpServersSection));
    });
    await flushMicrotasks();
    openSection(container);

    const switchBtn = container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Toggle BioMCP Local"]',
    )!;
    expect(switchBtn.getAttribute('aria-checked')).toBe('true');

    env.setMock.mockRejectedValueOnce(new Error('QUOTA_BYTES quota exceeded'));
    await act(async () => {
      switchBtn.click();
    });
    await flushMicrotasks();

    expect(switchBtn.getAttribute('aria-checked')).toBe('true');
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('QUOTA_BYTES quota exceeded');
  });

  it('clears prior copy timeout when copying a second setup line and cleans up on unmount (FILE-33-6)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })));

    await act(async () => {
      root.render(React.createElement(McpServersSection));
    });
    await flushMicrotasks();
    openSection(container);

    const copyBtns = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[aria-label="Copy command"]'),
    );
    expect(copyBtns).toHaveLength(2);

    // Click first copy button at t=0
    await act(async () => {
      copyBtns[0].click();
    });
    await flushMicrotasks();
    expect(copyBtns[0].getAttribute('aria-label')).toBe('Copied command');

    // Advance 1500ms, then click second copy button
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    await act(async () => {
      copyBtns[1].click();
    });
    await flushMicrotasks();
    expect(copyBtns[1].getAttribute('aria-label')).toBe('Copied command');

    // Advance 600ms (total 2100ms since click 1, only 600ms since click 2):
    // click 1's timer must have been cleared so button 2 stays "Copied command".
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(copyBtns[1].getAttribute('aria-label')).toBe('Copied command');

    // After the remaining 1400ms, button 2 resets cleanly.
    act(() => {
      vi.advanceTimersByTime(1400);
    });
    expect(copyBtns[1].getAttribute('aria-label')).toBe('Copy command');
  });

  it('applies WCAG AA status colors, reduced-motion guards, accessible switch/copy controls, and form submission (XC-14-05, FILE-33-3, FILE-33-4, XC-13-09, FILE-33-8)', async () => {
    let resolveHealth!: (res: { ok: boolean }) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<{ ok: boolean }>((resolve) => {
            resolveHealth = resolve;
          }),
      ),
    );

    await act(async () => {
      root.render(React.createElement(McpServersSection));
    });
    await flushMicrotasks();
    openSection(container);

    // Checking state reduced-motion guard
    const checkingDot = container.querySelector('.animate-pulse');
    expect(checkingDot?.className).toContain('motion-reduce:animate-none');

    // Resolve as running -> check emerald-700 dark:emerald-400 + motion-reduce on ping
    await act(async () => {
      resolveHealth({ ok: true });
      await Promise.resolve();
    });
    const runningLabel = Array.from(container.querySelectorAll('span')).find(
      (s) => s.textContent === 'Running',
    )!;
    expect(runningLabel.className).toContain('text-emerald-700');
    expect(runningLabel.className).toContain('dark:text-emerald-400');
    expect(runningLabel.className).not.toContain('text-emerald-500');
    expect(container.querySelector('.animate-ping')?.className).toContain('motion-reduce:animate-none');

    // Switch aria-label + focus-visible ring
    const switchBtn = container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Toggle BioMCP Local"]',
    )!;
    expect(switchBtn).not.toBeNull();
    expect(switchBtn.className).toContain('focus-visible:ring-2');

    // Token input aria-label
    const tokenInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Bearer token for BioMCP Local"]',
    );
    expect(tokenInput).not.toBeNull();

    // AddMcpServerForm labels and <form> Enter/submit behavior
    const form = container.querySelector('form')!;
    expect(form).not.toBeNull();
    const nameInput = form.querySelector<HTMLInputElement>('input[aria-label="MCP server name"]')!;
    const urlInput = form.querySelector<HTMLInputElement>('input[aria-label="MCP server URL"]')!;
    const apiKeyInput = form.querySelector<HTMLInputElement>(
      'input[aria-label="MCP server API key or bearer token"]',
    )!;
    const submitBtn = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(nameInput).not.toBeNull();
    expect(urlInput).not.toBeNull();
    expect(apiKeyInput).not.toBeNull();
    expect(submitBtn.textContent?.trim()).toBe('Add server');

    act(() => {
      setInputValue(nameInput, 'Local Test MCP');
      setInputValue(urlInput, 'http://127.0.0.1:3920/mcp');
    });
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flushMicrotasks();

    const stored = env.store.mcpServers as McpServerConfig[];
    expect(stored.some((s) => s.name === 'Local Test MCP' && s.url === 'http://127.0.0.1:3920/mcp')).toBe(
      true,
    );
  });

  it('applies accessible amber contrast and focus-visible copy button when server is not detected (XC-14-05, FILE-33-4, XC-13-09)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })));

    await act(async () => {
      root.render(React.createElement(McpServersSection));
    });
    await flushMicrotasks();
    openSection(container);

    const notDetected = Array.from(container.querySelectorAll('span')).find(
      (s) => s.textContent === 'Not detected:',
    )!;
    expect(notDetected.className).toContain('text-amber-700');
    expect(notDetected.className).toContain('dark:text-amber-400');
    expect(notDetected.className).not.toContain('text-amber-500');
    expect(container.querySelector('.animate-pulse')?.className).toContain(
      'motion-reduce:animate-none',
    );

    const copyBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Copy command"]')!;
    expect(copyBtn.className).toContain('focus-visible:opacity-100');
    expect(copyBtn.className).toContain('group-focus-within:opacity-100');
    expect(copyBtn.className).toContain('focus-visible:ring-2');

    await act(async () => {
      copyBtn.click();
    });
    await flushMicrotasks();

    expect(copyBtn.getAttribute('aria-label')).toBe('Copied command');
    expect(copyBtn.className).toContain('text-emerald-700');
    expect(copyBtn.className).toContain('dark:text-emerald-400');
    expect(copyBtn.className).not.toContain('text-green-500');
  });
});
