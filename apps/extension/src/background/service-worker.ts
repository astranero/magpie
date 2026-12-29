// ─────────────────────────────────────────────
// Background Service Worker — AI Research Assistant v2
// ─────────────────────────────────────────────
// Local-first storage (IndexedDB), multi-provider AI,
// source-grounded citation prompts, optional Drive sync.

import { isAllowedRuntimeMessage, isAllowedPortSender } from '../lib/sender-guard';
import { CHAT_STREAM_PORT } from '../lib/messages';
import { sidePanelOpen } from './sw/state';
import { initializeWorkerLifecycle, handleToggleSidepanel, handleHotkeyCapture } from './sw/lifecycle';
import { attachChatStreamPort } from './sw/chat-stream-port';
import { chatAndUtilityHandlers, type MessageHandler } from './sw/chat-handlers';
import { coreMessageHandlers } from './sw/core-handlers';

export { isWebDataAgentEnabled } from './sw/media-utils';
export type { SourceMode } from './sw/chat-prompts';

// ─────────────────────────────────────────────
// Worker Initialization (health checks, alarms, menus, crash logs)
// ─────────────────────────────────────────────
initializeWorkerLifecycle();

// ─────────────────────────────────────────────
// Port Connections (sidepanel lifecycle + streaming chat)
// ─────────────────────────────────────────────
chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'sidepanel-lifecycle') {
    if (!isAllowedPortSender(port.sender, chrome.runtime.id)) {
      try { port.disconnect(); } catch { /* ignore */ }
      return;
    }
    let trackedTabId: number | null = null;
    port.onMessage.addListener((m) => {
      if (m?.type === 'OPEN' && typeof m.tabId === 'number') {
        trackedTabId = m.tabId;
        sidePanelOpen.set(m.tabId, true);
      }
    });
    port.onDisconnect.addListener(() => {
      if (trackedTabId !== null) sidePanelOpen.set(trackedTabId, false);
    });
    return;
  }

  if (port.name === CHAT_STREAM_PORT) {
    if (!isAllowedPortSender(port.sender, chrome.runtime.id)) {
      try { port.disconnect(); } catch { /* ignore */ }
      return;
    }
    attachChatStreamPort(port);
  }
});

// ─────────────────────────────────────────────
// Message Router
// ─────────────────────────────────────────────
const messageHandlers: Record<string, MessageHandler> = {
  ...coreMessageHandlers,
  ...chatAndUtilityHandlers,
};

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (!isAllowedRuntimeMessage(request?.action, sender, chrome.runtime.id)) {
    sendResponse({ ok: false, success: false, error: 'Unauthorized message sender' });
    return false;
  }
  if (request.action === 'toggle_sidepanel') {
    handleToggleSidepanel(sender, sendResponse);
    return true;
  }
  if (request.action === 'CLOSE_OFFSCREEN_DOCUMENT') {
    (chrome.offscreen as any)?.closeDocument?.().catch(() => {});
    sendResponse?.({ success: true });
    return true;
  }
  if (request.action === 'capture_current_page_via_hotkey') {
    handleHotkeyCapture(sender, sendResponse);
    return true;
  }

  const handler = messageHandlers[request.action];
  if (!handler) return false;
  handler(request, sender)
    .then((result: unknown) => sendResponse({ success: true, ...(result as object) }))
    .catch((err: unknown) => sendResponse({
      success: false,
      error: err instanceof Error || err instanceof DOMException ? err.message : String(err)
    }));
  return true;
});
