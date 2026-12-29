import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { subscribeSyncProgress } from '../SyncStatusPanel';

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
