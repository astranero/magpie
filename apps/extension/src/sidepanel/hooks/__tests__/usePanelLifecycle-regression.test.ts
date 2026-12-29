// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

const idbGetMock = vi.fn();
const idbSetMock = vi.fn();

vi.mock('idb-keyval', () => ({
  get: (...args: unknown[]) => idbGetMock(...args),
  set: (...args: unknown[]) => idbSetMock(...args),
}));

import type { LinkPreviewState } from '../../components/LinkPreview';
import {
  capturePreviewUrl,
  isHttpUrl,
  openUrlInActiveTab,
  shouldCloseSidepanelForMessage,
  useToast,
  useViewPersistence,
} from '../usePanelLifecycle';

const EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';
const originalChrome = globalThis.chrome;
const originalWindow = globalThis.window;

afterEach(() => {
  vi.useRealTimers();
  idbGetMock.mockReset();
  idbSetMock.mockReset();
  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    writable: true,
    value: originalChrome,
  });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: originalWindow,
  });
  vi.restoreAllMocks();
});

describe('shouldCloseSidepanelForMessage (XC-02-XC02-003)', () => {
  it('allows close_sidepanel from the extension service worker', () => {
    expect(
      shouldCloseSidepanelForMessage({ action: 'close_sidepanel' }, { id: EXT_ID }, EXT_ID)
    ).toBe(true);
  });

  it('allows close_sidepanel from an extension-origin tab', () => {
    const extTab = { id: EXT_ID, tab: { id: 3 }, url: `chrome-extension://${EXT_ID}/sidepanel.html` };
    expect(
      shouldCloseSidepanelForMessage({ action: 'close_sidepanel' }, extTab, EXT_ID)
    ).toBe(true);
  });

  it('rejects close_sidepanel from web-page content scripts', () => {
    const contentScript = { id: EXT_ID, tab: { id: 9 }, url: 'https://evil.example/page' };
    expect(
      shouldCloseSidepanelForMessage({ action: 'close_sidepanel' }, contentScript, EXT_ID)
    ).toBe(false);
  });

  it('rejects foreign extensions, missing sender, or unrelated actions', () => {
    const foreign = { id: 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz' };
    expect(shouldCloseSidepanelForMessage({ action: 'close_sidepanel' }, foreign, EXT_ID)).toBe(false);
    expect(shouldCloseSidepanelForMessage({ action: 'close_sidepanel' }, undefined, EXT_ID)).toBe(false);
    expect(shouldCloseSidepanelForMessage({ action: 'other' }, { id: EXT_ID }, EXT_ID)).toBe(false);
  });
});

describe('isHttpUrl and openUrlInActiveTab (FILE-75-03)', () => {
  it('accepts only http and https URLs', () => {
    expect(isHttpUrl('https://example.com/docs?q=1')).toBe(true);
    expect(isHttpUrl('http://localhost:3000/test')).toBe(true);
    expect(isHttpUrl('  https://example.com/trimmed  ')).toBe(true);

    expect(isHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isHttpUrl('chrome://settings')).toBe(false);
    expect(isHttpUrl('chrome-extension://abc/sidepanel.html')).toBe(false);
    expect(isHttpUrl('file:///etc/passwd')).toBe(false);
    expect(isHttpUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isHttpUrl('vbscript:msgbox(1)')).toBe(false);
    expect(isHttpUrl('about:blank')).toBe(false);
    expect(isHttpUrl('')).toBe(false);
    expect(isHttpUrl('not a url')).toBe(false);
    expect(isHttpUrl(undefined)).toBe(false);
  });

  it('blocks non-http(s) URLs from reaching chrome.tabs.update or window.open', () => {
    const update = vi.fn();
    const query = vi.fn((_q: unknown, cb: (tabs: Array<{ id?: number }>) => void) => cb([{ id: 7 }]));
    const open = vi.fn();
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: { tabs: { query, update } },
    });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: { open },
    });

    for (const bad of ['javascript:alert(1)', 'chrome://extensions', 'file:///etc/passwd', 'data:text/html,hi']) {
      openUrlInActiveTab(bad);
    }
    expect(query).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it('navigates active tab for valid https URL and falls back to window.open with noopener', () => {
    const update = vi.fn();
    const query = vi.fn((_q: unknown, cb: (tabs: Array<{ id?: number }>) => void) => cb([{ id: 12 }]));
    const open = vi.fn();
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: { tabs: { query, update } },
    });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: { open },
    });

    openUrlInActiveTab(' https://example.com/article ');
    expect(update).toHaveBeenCalledWith(12, { url: 'https://example.com/article' });
    expect(open).not.toHaveBeenCalled();

    query.mockImplementationOnce((_q: unknown, cb: (tabs: Array<{ id?: number }>) => void) => cb([]));
    openUrlInActiveTab('http://example.org');
    expect(open).toHaveBeenCalledWith('http://example.org', '_blank', 'noopener,noreferrer');
  });
});

describe('capturePreviewUrl race & double-click guards (FILE-75-FILE-75-01)', () => {
  it('does not mutate a newly opened linkPreview when an earlier CAPTURE_URL finishes', async () => {
    let resolveCapture!: (res: unknown) => void;
    const sendMessage = vi.fn((_payload: unknown, cb: (res: unknown) => void) => {
      resolveCapture = cb;
    });
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: { runtime: { sendMessage, lastError: undefined } },
    });

    let current: LinkPreviewState | null = { url: 'https://first.example', loading: false };
    const setPreview: React.Dispatch<React.SetStateAction<LinkPreviewState | null>> = (updater) => {
      current = typeof updater === 'function' ? updater(current) : updater;
    };
    const capturingUrlsRef = { current: new Set<string>() };

    const p = capturePreviewUrl(current, 'proj-1', setPreview, vi.fn(), vi.fn(async () => {}), capturingUrlsRef);
    expect(current?.capturing).toBe(true);

    // User navigates to another link before CAPTURE_URL resolves
    current = { url: 'https://second.example', loading: false };
    resolveCapture({ success: true, docId: 'doc-1', title: 'First' });
    await p;

    expect(current).toEqual({ url: 'https://second.example', loading: false });
    expect(capturingUrlsRef.current.size).toBe(0);
  });

  it('ignores rapid double-click before React re-renders', async () => {
    let resolveCapture!: (res: unknown) => void;
    const sendMessage = vi.fn((_payload: unknown, cb: (res: unknown) => void) => {
      resolveCapture = cb;
    });
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: { runtime: { sendMessage, lastError: undefined } },
    });

    const staleClosurePreview: LinkPreviewState = { url: 'https://dup.example', loading: false };
    const capturingUrlsRef = { current: new Set<string>() };

    const p1 = capturePreviewUrl(staleClosurePreview, 'proj-1', vi.fn(), vi.fn(), vi.fn(async () => {}), capturingUrlsRef);
    const p2 = capturePreviewUrl(staleClosurePreview, 'proj-1', vi.fn(), vi.fn(), vi.fn(async () => {}), capturingUrlsRef);

    expect(sendMessage).toHaveBeenCalledTimes(1);
    resolveCapture({ success: true, docId: 'doc-2', title: 'Dup' });
    await Promise.all([p1, p2]);
    expect(capturingUrlsRef.current.size).toBe(0);
  });
});

describe('useViewPersistence hydration guard (FILE-75-FILE-75-02)', () => {
  it('skips persisting default chat before hydration and restores saved view', async () => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    let resolveGet!: (v: unknown) => void;
    idbGetMock.mockImplementation(() => new Promise((r) => { resolveGet = r; }));
    idbSetMock.mockResolvedValue(undefined);

    let hook!: ReturnType<typeof useViewPersistence>;
    function Harness() {
      hook = useViewPersistence();
      return null;
    }

    const root = createRoot(document.createElement('div'));
    await act(async () => { root.render(React.createElement(Harness)); });

    expect(hook.view).toBe('chat');
    expect(idbSetMock).not.toHaveBeenCalled();

    await act(async () => { resolveGet('lore'); });
    expect(hook.view).toBe('lore');

    await act(async () => { root.unmount(); });
  });

  it('does not clobber early user navigation when persisted view resolves later', async () => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    let resolveGet!: (v: unknown) => void;
    idbGetMock.mockImplementation(() => new Promise((r) => { resolveGet = r; }));
    idbSetMock.mockResolvedValue(undefined);

    let hook!: ReturnType<typeof useViewPersistence>;
    function Harness() {
      hook = useViewPersistence();
      return null;
    }

    const root = createRoot(document.createElement('div'));
    await act(async () => { root.render(React.createElement(Harness)); });

    await act(async () => { hook.setView('settings'); });
    expect(hook.view).toBe('settings');
    expect(idbSetMock).toHaveBeenCalledWith('ara-last-view', 'settings');

    await act(async () => { resolveGet('lore'); });
    expect(hook.view).toBe('settings');

    await act(async () => { root.unmount(); });
  });
});

describe('useToast unmount cleanup (FILE-75-FILE-75-04)', () => {
  it('clears pending auto-dismiss timer on unmount', async () => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');

    let hook!: ReturnType<typeof useToast>;
    function Harness() {
      hook = useToast();
      return null;
    }

    const root = createRoot(document.createElement('div'));
    await act(async () => { root.render(React.createElement(Harness)); });
    await act(async () => { hook.showToast('info', 'Hello'); });

    expect(vi.getTimerCount()).toBe(1);
    await act(async () => { root.unmount(); });

    expect(clearSpy).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
