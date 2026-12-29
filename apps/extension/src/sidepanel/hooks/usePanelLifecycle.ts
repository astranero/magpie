import { useCallback, useEffect, useRef, useState } from 'react';
import { get, set } from 'idb-keyval';
import { isExtensionOriginSender, type RuntimeSenderLike } from '../../lib/sender-guard';
import type { LinkPreviewState } from '../components/LinkPreview';
import type { TabInfo, View } from '../types';
import { msg, type ActiveDeckState, type ShowToastFn, type ToastState } from './sidepanelUtils';

type SetPreviewFn = React.Dispatch<React.SetStateAction<LinkPreviewState | null>>;

function isRestorableView(v: unknown): v is 'lore' | 'chat' | 'settings' {
  return v === 'lore' || v === 'chat' || v === 'settings';
}

function extractHttpTabInfo(tab?: chrome.tabs.Tab): TabInfo | null {
  if (!tab?.url) return null;
  if (!tab.url.startsWith('http://') && !tab.url.startsWith('https://')) return null;
  return { title: tab.title || 'Untitled', url: tab.url, favIconUrl: tab.favIconUrl };
}

function isSameTabInfo(prev: TabInfo | null, next: TabInfo | null): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  return prev.url === next.url && prev.title === next.title && prev.favIconUrl === next.favIconUrl;
}

function attachTabRefreshListeners(refreshTabInfo: () => void): (() => void) | undefined {
  if (typeof chrome === 'undefined' || !chrome.tabs) return undefined;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const schedule = () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      refreshTabInfo();
    }, 300);
  };
  const onActivated = () => schedule();
  const onUpdated = (_tabId: number, info: chrome.tabs.TabChangeInfo, tab?: chrome.tabs.Tab) => {
    if (!tab?.active) return;
    if (info.status === 'complete' || info.title || info.url) schedule();
  };
  chrome.tabs.onActivated.addListener(onActivated);
  chrome.tabs.onUpdated.addListener(onUpdated);
  return () => {
    if (timer) clearTimeout(timer);
    chrome.tabs.onActivated.removeListener(onActivated);
    chrome.tabs.onUpdated.removeListener(onUpdated);
  };
}

export function isHttpUrl(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function openUrlInActiveTab(url: string): void {
  if (!isHttpUrl(url)) return;
  const safeUrl = url.trim();
  if (typeof chrome !== 'undefined' && chrome.tabs?.query) {
    chrome.tabs.query({ active: true, lastFocusedWindow: true }, (tabs) => {
      const t = tabs?.[0];
      if (t?.id != null) chrome.tabs.update(t.id, { url: safeUrl });
      else window.open(safeUrl, '_blank', 'noopener,noreferrer');
    });
  } else {
    window.open(safeUrl, '_blank', 'noopener,noreferrer');
  }
}

async function fetchUrlPreview(url: string, setLinkPreview: SetPreviewFn): Promise<void> {
  setLinkPreview({ url, loading: true });
  const res = await msg('FETCH_URL_PREVIEW', { url });
  setLinkPreview((prev) => {
    if (!prev || prev.url !== url) return prev;
    return res.success !== false && res.markdown
      ? { url, title: res.title as string, markdown: res.markdown as string, loading: false }
      : { url, loading: false, error: (res.error as string) || 'Fetch failed' };
  });
}

function patchPreviewState(setLinkPreview: SetPreviewFn, patch: Partial<LinkPreviewState>): void {
  setLinkPreview((prev) => (prev ? { ...prev, ...patch } : prev));
}

async function capturePreviewUrl(
  preview: LinkPreviewState | null,
  activeProjectId: string,
  setLinkPreview: SetPreviewFn,
  showToast: ShowToastFn,
  loadDocuments: (projectId: string) => Promise<void>
): Promise<void> {
  if (!preview?.url || preview.capturing) return;
  patchPreviewState(setLinkPreview, { capturing: true });
  const res = await msg('CAPTURE_URL', { url: preview.url, projectId: activeProjectId });
  if (res.success !== false && res.docId) {
    patchPreviewState(setLinkPreview, { capturing: false, captured: true });
    const title = String(res.title || '').slice(0, 40);
    const toastText = res.isDuplicate
      ? 'Already in your library — linked to this workspace'
      : `✓ Captured: "${title}"`;
    showToast('success', toastText);
    if (activeProjectId) void loadDocuments(activeProjectId);
    return;
  }
  patchPreviewState(setLinkPreview, { capturing: false });
  showToast('error', (res.error as string) || 'Capture failed');
}

export function useToast() {
  const [toast, setToast] = useState<ToastState | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const dismissToast = useCallback(() => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast(null);
  }, []);

  const showToast = useCallback<ShowToastFn>((type, text) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast({ type, text });
    toastTimerRef.current = setTimeout(() => setToast(null), 4000);
  }, []);

  return { toast, showToast, dismissToast };
}

function useViewPersistence() {
  const [view, setView] = useState<View>('chat');

  useEffect(() => {
    get('ara-last-view')
      .then((v) => { if (isRestorableView(v)) setView(v); })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (isRestorableView(view)) set('ara-last-view', view).catch(() => {});
  }, [view]);

  return { view, setView };
}

export function shouldCloseSidepanelForMessage(
  message: { action?: string } | undefined,
  sender: RuntimeSenderLike | undefined,
  extensionId: string
): boolean {
  if (!isExtensionOriginSender(sender, extensionId)) return false;
  return message?.action === 'close_sidepanel';
}

function useCloseSidepanelListener() {
  useEffect(() => {
    if (typeof chrome === 'undefined' || !chrome.runtime?.onMessage) return undefined;
    const handleMessage = (message: { action?: string }, sender: chrome.runtime.MessageSender) => {
      if (shouldCloseSidepanelForMessage(message, sender, chrome.runtime?.id || '')) {
        window.close();
      }
    };
    chrome.runtime.onMessage.addListener(handleMessage);
    return () => chrome.runtime.onMessage.removeListener(handleMessage);
  }, []);
}

function useTabInfo() {
  const [tabInfo, setTabInfo] = useState<TabInfo | null>(null);

  const refreshTabInfo = useCallback(() => {
    if (typeof chrome === 'undefined' || !chrome.tabs) return;
    chrome.tabs.query({ active: true, lastFocusedWindow: true }, (tabs) => {
      const next = extractHttpTabInfo(tabs?.[0]);
      setTabInfo((prev) => (isSameTabInfo(prev, next) ? prev : next));
    });
  }, []);

  useEffect(() => {
    refreshTabInfo();
    return attachTabRefreshListeners(refreshTabInfo);
  }, [refreshTabInfo]);

  return tabInfo;
}

export function usePanelLifecycle() {
  const { view, setView } = useViewPersistence();
  useCloseSidepanelListener();
  const tabInfo = useTabInfo();
  const { toast, showToast, dismissToast } = useToast();
  const [activeDeck, setActiveDeck] = useState<ActiveDeckState | null>(null);

  const docReturnViewRef = useRef<'lore' | 'chat'>('lore');
  const chatScrollTopRef = useRef<number | null>(null);
  const chatScrollToBottomRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    navigator.storage?.persist?.().catch(() => {});
  }, []);

  return {
    view, setView, tabInfo, toast, showToast, dismissToast,
    activeDeck, setActiveDeck, docReturnViewRef, chatScrollTopRef, chatScrollToBottomRef,
  };
}

export function useLinkPreview(
  activeProjectId: string,
  showToast: ShowToastFn,
  loadDocuments: (projectId: string) => Promise<void>
) {
  const [linkPreview, setLinkPreview] = useState<LinkPreviewState | null>(null);

  const openLinkPreview = useCallback((url: string) => fetchUrlPreview(url, setLinkPreview), []);
  const openLinkInTab = useCallback((url: string) => openUrlInActiveTab(url), []);
  const captureLinkPreview = useCallback(
    () => capturePreviewUrl(linkPreview, activeProjectId, setLinkPreview, showToast, loadDocuments),
    [linkPreview, activeProjectId, showToast, loadDocuments]
  );

  return { linkPreview, setLinkPreview, openLinkPreview, openLinkInTab, captureLinkPreview };
}
