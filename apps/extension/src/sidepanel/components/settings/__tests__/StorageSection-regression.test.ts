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
    React.createElement('button', { type: 'button', ...rest }, children),
}));

vi.mock('../../../../components/ui/input', () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) =>
    React.createElement('input', props),
}));

vi.mock('../SyncStatusPanel', () => ({
  SyncStatusPanel: () => React.createElement('div', { 'data-testid': 'sync-status-panel' }),
}));

import { StorageSection, type StorageSectionProps } from '../StorageSection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface MockChromeEnv {
  lastError: { message: string } | undefined;
  sendMessageMock: ReturnType<typeof vi.fn>;
}

function installMockChrome(): MockChromeEnv {
  const env: MockChromeEnv = {
    lastError: undefined,
    sendMessageMock: vi.fn(),
  };
  (globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: {
      get lastError() {
        return env.lastError;
      },
      sendMessage: (msg: unknown, cb?: (res: unknown) => void) => {
        env.sendMessageMock(msg, cb);
      },
    },
  };
  return env;
}

function makeProps(overrides: Partial<StorageSectionProps> = {}): StorageSectionProps {
  return {
    docCount: 3,
    globalDocCount: 10,
    onCleanupOrphans: vi.fn(),
    authed: true,
    profile: { name: 'User', email: 'user@example.com', picture: '' },
    login: vi.fn(),
    logout: vi.fn(),
    folderName: 'Magpie',
    setFolderName: vi.fn(),
    exportWorkspace: vi.fn(),
    saveSettings: vi.fn(),
    syncResearchSources: false,
    setSyncResearchSources: vi.fn(),
    forceResync: vi.fn(),
    reconcileFromDrive: vi.fn(),
    driveBusy: false,
    ...overrides,
  };
}

function openCollapsedSections(container: HTMLElement): void {
  const closed = container.querySelectorAll<HTMLButtonElement>('button[aria-expanded="false"]');
  closed.forEach((btn) => btn.click());
}

describe('StorageSection regressions (FILE-40-4, XC13-07, FILE-40-5, FILE-40-6, FILE-40-7)', () => {
  let env: MockChromeEnv;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    env = installMockChrome();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    act(() => {
      root.unmount();
    });
    container.remove();
    delete (globalThis as unknown as { chrome?: unknown }).chrome;
  });

  it('gives SyncRawSourcesToggle an accessible name and associates Sync Folder Name label (FILE-40-4, XC13-07, FILE-40-5)', () => {
    act(() => {
      root.render(React.createElement(StorageSection, makeProps()));
    });
    act(() => {
      openCollapsedSections(container);
    });

    const toggle = container.querySelector('button[role="switch"]') as HTMLButtonElement | null;
    expect(toggle).not.toBeNull();
    const labelledBy = toggle!.getAttribute('aria-labelledby');
    const ariaLabel = toggle!.getAttribute('aria-label');
    const accessibleName = labelledBy
      ? document.getElementById(labelledBy)?.textContent?.trim()
      : ariaLabel?.trim();
    expect(accessibleName).toBe('Sync raw research sources');

    const folderLabel = Array.from(container.querySelectorAll('label')).find(
      (l) => l.textContent?.trim() === 'Sync Folder Name',
    );
    expect(folderLabel).toBeDefined();
    const htmlFor = folderLabel!.getAttribute('for');
    expect(htmlFor).toBeTruthy();
    const input = document.getElementById(htmlFor!) as HTMLInputElement | null;
    expect(input).not.toBeNull();
    expect(input!.value).toBe('Magpie');
  });

  it('does not race saveSettings via setTimeout when toggling Sync raw research sources (FILE-40-7)', () => {
    vi.useFakeTimers();
    const props = makeProps({ syncResearchSources: false });

    act(() => {
      root.render(React.createElement(StorageSection, props));
    });
    act(() => {
      openCollapsedSections(container);
    });

    const toggle = container.querySelector('button[role="switch"]') as HTMLButtonElement;
    act(() => {
      toggle.click();
    });

    expect(props.setSyncResearchSources).toHaveBeenCalledTimes(1);
    expect(props.setSyncResearchSources).toHaveBeenCalledWith(true);

    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(props.saveSettings).not.toHaveBeenCalled();
  });

  it('surfaces REINDEX_LIBRARY error responses and runtime.lastError to the user (FILE-40-6)', () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);

    act(() => {
      root.render(React.createElement(StorageSection, makeProps()));
    });
    act(() => {
      openCollapsedSections(container);
    });

    const reindexBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Re-index',
    );
    expect(reindexBtn).toBeDefined();

    // 1. Background reports { success: false, error: 'Re-index already running' }
    env.sendMessageMock.mockImplementationOnce((_msg: unknown, cb?: (res: unknown) => void) => {
      env.lastError = undefined;
      cb?.({ success: false, error: 'Re-index already running' });
    });
    act(() => {
      reindexBtn!.click();
    });
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Re-index already running',
    );

    // 2. Transport fails via chrome.runtime.lastError
    env.sendMessageMock.mockImplementationOnce((_msg: unknown, cb?: (res: unknown) => void) => {
      env.lastError = { message: 'Service worker unavailable' };
      cb?.(undefined);
    });
    act(() => {
      reindexBtn!.click();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Service worker unavailable',
    );

    // 3. Background starts successfully
    env.sendMessageMock.mockImplementationOnce((_msg: unknown, cb?: (res: unknown) => void) => {
      env.lastError = undefined;
      cb?.({ success: true, started: true });
    });
    act(() => {
      reindexBtn!.click();
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('[role="status"]')?.textContent).toBeTruthy();

    // 4. User cancels confirmation dialog
    confirmSpy.mockReturnValueOnce(false);
    const callCountBefore = env.sendMessageMock.mock.calls.length;
    act(() => {
      reindexBtn!.click();
    });
    expect(env.sendMessageMock.mock.calls.length).toBe(callCountBefore);
  });
});
