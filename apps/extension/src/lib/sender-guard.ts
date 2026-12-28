// ─────────────────────────────────────────────
// Extension Message & Port Sender Privilege Guard
// ─────────────────────────────────────────────
// Enforces a strict trust boundary between privileged extension contexts
// (sidepanel, offscreen document, extension pages) and untrusted web-page
// content scripts running in arbitrary tabs.

export interface RuntimeSenderLike {
  id?: string;
  url?: string;
  tab?: { id?: number } | undefined;
}

/**
 * Complete allowlist of actions that content scripts running in web pages
 * are permitted to invoke on the background service worker.
 */
export const CONTENT_SCRIPT_ALLOWED_ACTIONS: ReadonlySet<string> = new Set([
  'GET_MAIN_WORLD_YT_RESPONSE',
  'toggle_sidepanel',
  'capture_current_page_via_hotkey',
]);

/**
 * Returns true ONLY when the sender belongs to this extension AND executes
 * in an extension-origin page (sidepanel, offscreen document, or an extension
 * page opened in a tab such as during Playwright E2E).
 */
export function isExtensionOriginSender(
  sender: RuntimeSenderLike | undefined,
  extensionId: string
): boolean {
  if (!sender || !extensionId || sender.id !== extensionId) return false;
  if (!sender.tab) return true;
  const extPrefix = `chrome-extension://${extensionId}/`;
  return typeof sender.url === 'string' && sender.url.startsWith(extPrefix);
}

/**
 * Returns true if `sender` is permitted to invoke `action` via
 * `chrome.runtime.onMessage`.
 */
export function isAllowedRuntimeMessage(
  action: unknown,
  sender: RuntimeSenderLike | undefined,
  extensionId: string
): boolean {
  if (!sender || !extensionId || sender.id !== extensionId) return false;
  if (isExtensionOriginSender(sender, extensionId)) return true;
  return typeof action === 'string' && CONTENT_SCRIPT_ALLOWED_ACTIONS.has(action);
}

/**
 * Returns true if `sender` is permitted to open long-lived privileged ports
 * (`chat-stream`, `sidepanel-lifecycle`) to the service worker.
 */
export function isAllowedPortSender(
  sender: RuntimeSenderLike | undefined,
  extensionId: string
): boolean {
  return isExtensionOriginSender(sender, extensionId);
}
