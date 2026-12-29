// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SyncStatusPanel, subscribeSyncProgress } from '../SyncStatusPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';

type RuntimeListener = (
  msg: { action?: string } | undefined,
  sender: chrome.runtime.MessageSender
) => void;

describe('SyncStatusPanel sender origin guard (XC02-006)', () => {
  let capturedListener: RuntimeListener | null = null;
  let removeListenerMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    capturedListener = null;
    removeListenerMock = vi.fn();
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: {
        id: EXT_ID,
        onMessage: {
          addListener: vi.fn((fn: RuntimeListener) => {
            capturedListener = fn;
          }),
          removeListener: removeListenerMock,
        },
      },
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (globalThis as unknown as { chrome?: unknown }).chrome;
  });

  it('ignores SYNC_PROGRESS messages from web-page content scripts and foreign extensions', () => {
    const onRefresh = vi.fn();
    const unsubscribe = subscribeSyncProgress(onRefresh);
    expect(capturedListener).not.toBeNull();

    // Content script on an arbitrary web page
    capturedListener!(
      { action: 'SYNC_PROGRESS' },
      { id: EXT_ID, tab: { id: 7 } as chrome.tabs.Tab, url: 'https://untrusted.example/page' }
    );
    // Foreign extension
    capturedListener!(
      { action: 'SYNC_PROGRESS' },
      { id: 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz' }
    );
    // Missing sender
    capturedListener!({ action: 'SYNC_PROGRESS' }, {} as chrome.runtime.MessageSender);

    vi.advanceTimersByTime(1000);
    expect(onRefresh).not.toHaveBeenCalled();

    unsubscribe();
    expect(removeListenerMock).toHaveBeenCalledWith(capturedListener);
  });

  it('refreshes when SYNC_PROGRESS arrives from the extension background worker or extension tab', () => {
    const onRefresh = vi.fn();
    const unsubscribe = subscribeSyncProgress(onRefresh);
    expect(capturedListener).not.toBeNull();

    // Background service worker (no tab)
    capturedListener!({ action: 'SYNC_PROGRESS' }, { id: EXT_ID });
    vi.advanceTimersByTime(400);
    expect(onRefresh).toHaveBeenCalledTimes(1);

    // Extension page in a tab (e.g. Playwright E2E)
    capturedListener!(
      { action: 'SYNC_PROGRESS' },
      {
        id: EXT_ID,
        tab: { id: 42 } as chrome.tabs.Tab,
        url: `chrome-extension://${EXT_ID}/sidepanel.html`,
      }
    );
    vi.advanceTimersByTime(400);
    expect(onRefresh).toHaveBeenCalledTimes(2);

    unsubscribe();
  });
});

describe('SyncStatusPanel WCAG AA contrast tones (XC-14-XC14-07)', () => {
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
    delete (globalThis as unknown as { chrome?: unknown }).chrome;
  });

  function installSyncMock(snapshot: { synced: number; pending: number; total: number; lastSyncAt: string | null }) {
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: {
        id: EXT_ID,
        lastError: undefined,
        sendMessage: vi.fn((_msg: unknown, cb?: (resp: unknown) => void) => {
          cb?.({ success: true, ...snapshot });
        }),
        onMessage: {
          addListener: vi.fn(),
          removeListener: vi.fn(),
        },
      },
    };
  }

  it('uses emerald-700 dark:emerald-400 (not emerald-600) for Up to date badge', () => {
    installSyncMock({ synced: 12, pending: 0, total: 12, lastSyncAt: null });

    act(() => {
      root.render(React.createElement(SyncStatusPanel));
    });

    const badge = Array.from(container.querySelectorAll('span')).find(
      (el) => el.textContent?.includes('Up to date'),
    );
    expect(badge).toBeDefined();
    expect(badge?.className).toContain('text-emerald-700');
    expect(badge?.className).toContain('dark:text-emerald-400');
    expect(badge?.className).not.toContain('text-emerald-600');
  });

  it('uses amber-800 dark:text-highlight (not amber-700) for pending badge and count', () => {
    installSyncMock({ synced: 9, pending: 3, total: 12, lastSyncAt: null });

    act(() => {
      root.render(React.createElement(SyncStatusPanel));
    });

    const badge = Array.from(container.querySelectorAll('span')).find(
      (el) => el.textContent?.includes('3 pending'),
    );
    expect(badge).toBeDefined();
    expect(badge?.className).toContain('text-amber-800');
    expect(badge?.className).toContain('dark:text-highlight');
    expect(badge?.className).not.toContain('text-amber-700');

    const pendingCount = Array.from(container.querySelectorAll('div')).find(
      (el) => el.children.length === 0 && el.textContent?.trim() === '3',
    );
    expect(pendingCount).toBeDefined();
    expect(pendingCount?.className).toContain('text-amber-800');
    expect(pendingCount?.className).toContain('dark:text-highlight');
    expect(pendingCount?.className).not.toContain('text-amber-700');
  });
});
