// ─────────────────────────────────────────────
// Background Service Worker — AI Research Assistant v2
// ─────────────────────────────────────────────
// Local-first storage (IndexedDB), multi-provider AI,
// source-grounded citation prompts, optional Drive sync.

import { isAllowedRuntimeMessage, isAllowedPortSender } from '../lib/sender-guard';
import { CHAT_STREAM_PORT } from '../lib/messages';
import { closeOffscreenIfIdle } from '../lib/offscreen-client';
import { closeOffscreenDocument } from '../lib/pdf-parser';
import { registerSidePanelPort, unregisterSidePanelPort } from './sw/state';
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
        if (trackedTabId !== null && trackedTabId !== m.tabId) {
          unregisterSidePanelPort(trackedTabId, port);
        }
        trackedTabId = m.tabId;
        registerSidePanelPort(m.tabId, port);
      }
    });
    port.onDisconnect.addListener(() => {
      if (trackedTabId !== null) unregisterSidePanelPort(trackedTabId, port);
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
    void closeOffscreenIfIdle(closeOffscreenDocument)
      .then((closed) => sendResponse?.({ success: true, closed }))
      .catch(() => sendResponse?.({ success: false, closed: false }));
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
