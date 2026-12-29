import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  detectBrowserTarget,
  openBrowserPanel,
  openOrToggleBrowserPanel,
  requestCollapsePanel,
} from '../browser-compat';

const origChrome = (globalThis as { chrome?: unknown }).chrome;
const origBrowser = (globalThis as { browser?: unknown }).browser;

afterEach(() => {
  (globalThis as { chrome?: unknown }).chrome = origChrome;
  (globalThis as { browser?: unknown }).browser = origBrowser;
  vi.restoreAllMocks();
});

describe('browser-compat cross-browser runtime adapter', () => {
  it('detects chromium, firefox, and safari runtime targets accurately', () => {
    (globalThis as any).chrome = { sidePanel: { open: vi.fn() } };
    delete (globalThis as any).browser;
    expect(detectBrowserTarget()).toBe('chromium');

    (globalThis as any).chrome = {};
    (globalThis as any).browser = { sidebarAction: { toggle: vi.fn() } };
    expect(detectBrowserTarget()).toBe('firefox');

    (globalThis as any).chrome = {};
    delete (globalThis as any).browser;
    expect(detectBrowserTarget()).toBe('safari');
  });

  it('toggles Firefox sidebarAction synchronously when available', async () => {
    const toggle = vi.fn().mockResolvedValue(undefined);
    (globalThis as any).chrome = {};
    (globalThis as any).browser = { sidebarAction: { toggle } };
    const onState = vi.fn();

    const ok = await openOrToggleBrowserPanel(7, false, onState);
    expect(ok).toBe(true);
    expect(toggle).toHaveBeenCalledTimes(1);
  });

  it('toggles Safari in-page drawer via tab message and falls back to popup window on restricted pages', async () => {
    const sendMessage = vi.fn().mockResolvedValueOnce({ open: true });
    const createWindow = vi.fn().mockResolvedValue({ id: 99 });
    (globalThis as any).chrome = {
      tabs: { sendMessage },
      windows: { create: createWindow },
      runtime: { getURL: (p: string) => `safari-web-extension://abc/${p}` },
    };
    delete (globalThis as any).browser;
    const onState = vi.fn();

    expect(await openOrToggleBrowserPanel(5, false, onState)).toBe(true);
    expect(sendMessage).toHaveBeenCalledWith(5, { action: 'TOGGLE_INPAGE_DRAWER' });
    expect(onState).toHaveBeenCalledWith(true);
    expect(createWindow).not.toHaveBeenCalled();

    // Restricted tab (e.g., about:blank / Start Page) rejects sendMessage -> fallback popup window
    sendMessage.mockRejectedValueOnce(new Error('Could not establish connection'));
    expect(await openOrToggleBrowserPanel(5, false, onState)).toBe(true);
    expect(createWindow).toHaveBeenCalledWith({
      url: 'safari-web-extension://abc/sidepanel.html',
      type: 'popup',
      width: 440,
      height: 780,
    });
  });

  it('requestCollapsePanel posts VESPER_CLOSE_DRAWER when embedded in Safari drawer iframe', () => {
    const postMessage = vi.fn();
    const closeSpy = vi.fn();
    const mockParent = { postMessage };
    const mockWindow = { parent: mockParent, close: closeSpy };
    delete (globalThis as any).browser;

    requestCollapsePanel(mockWindow as unknown as Window);
    expect(postMessage).toHaveBeenCalledWith({ type: 'VESPER_CLOSE_DRAWER' }, '*');
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it('requestCollapsePanel closes Firefox sidebarAction when not embedded in an iframe', () => {
    const sidebarClose = vi.fn();
    (globalThis as any).browser = { sidebarAction: { close: sidebarClose } };
    const closeSpy = vi.fn();
    const mockWindow: Record<string, unknown> = { close: closeSpy };
    mockWindow.parent = mockWindow;

    requestCollapsePanel(mockWindow as unknown as Window);
    expect(sidebarClose).toHaveBeenCalledTimes(1);
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it('openBrowserPanel is idempotent across Chromium, Firefox, and Safari without toggling closed', async () => {
    const g = globalThis as Record<string, unknown>;
    const onState = vi.fn();

    // Chromium: always calls setOptions + open even if isKnownOpen=true
    const crOpen = vi.fn().mockResolvedValue(undefined);
    const crSetOptions = vi.fn().mockResolvedValue(undefined);
    g.chrome = { sidePanel: { open: crOpen, setOptions: crSetOptions } };
    delete g.browser;
    expect(await openBrowserPanel(11, onState, true)).toBe(true);
    expect(crOpen).toHaveBeenCalledWith({ tabId: 11 });

    // Firefox: prefers sidebarAction.open() and never calls toggle()
    const ffOpen = vi.fn().mockResolvedValue(undefined);
    const ffToggle = vi.fn().mockResolvedValue(undefined);
    g.chrome = {};
    g.browser = { sidebarAction: { open: ffOpen, toggle: ffToggle } };
    expect(await openBrowserPanel(11, onState, true)).toBe(true);
    expect(ffOpen).toHaveBeenCalledTimes(1);
    expect(ffToggle).not.toHaveBeenCalled();

    // Safari: sends OPEN_INPAGE_DRAWER (never TOGGLE_INPAGE_DRAWER)
    const sendMessage = vi.fn().mockResolvedValue({ open: true });
    g.chrome = { tabs: { sendMessage } };
    delete g.browser;
    expect(await openBrowserPanel(11, onState, true)).toBe(true);
    expect(sendMessage).toHaveBeenCalledWith(11, { action: 'OPEN_INPAGE_DRAWER' });
  });
});
