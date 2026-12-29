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

function resolveExtensionOriginPrefix(
  extensionId: string,
  explicitPrefix?: string
): string {
  if (explicitPrefix) return explicitPrefix;
  if (typeof chrome !== 'undefined' && typeof chrome.runtime?.getURL === 'function') {
    const base = chrome.runtime.getURL('');
    if (typeof base === 'string' && /^(?:chrome|moz|safari-web)-extension:\/\/[^/]+\/$/.test(base)) {
      return base;
    }
  }
  return `chrome-extension://${extensionId}/`;
}

/**
 * Returns true ONLY when the sender belongs to this extension AND executes
 * in an extension-origin page (sidepanel, offscreen document, background page,
 * Safari slide-over drawer iframe, or an extension page opened in a tab).
 */
export function isExtensionOriginSender(
  sender: RuntimeSenderLike | undefined,
  extensionId: string,
  extensionOriginPrefix?: string
): boolean {
  if (!sender || !extensionId || sender.id !== extensionId) return false;
  if (!sender.tab) return true;
  const extPrefix = resolveExtensionOriginPrefix(extensionId, extensionOriginPrefix);
  return typeof sender.url === 'string' && sender.url.startsWith(extPrefix);
}

/**
 * Returns true if `sender` is permitted to invoke `action` via
 * `chrome.runtime.onMessage`.
 */
export function isAllowedRuntimeMessage(
  action: unknown,
  sender: RuntimeSenderLike | undefined,
  extensionId: string,
  extensionOriginPrefix?: string
): boolean {
  if (!sender || !extensionId || sender.id !== extensionId) return false;
  if (isExtensionOriginSender(sender, extensionId, extensionOriginPrefix)) return true;
  return typeof action === 'string' && CONTENT_SCRIPT_ALLOWED_ACTIONS.has(action);
}

/**
 * Returns true if `sender` is permitted to open long-lived privileged ports
 * (`chat-stream`, `sidepanel-lifecycle`) to the service worker.
 */
export function isAllowedPortSender(
  sender: RuntimeSenderLike | undefined,
  extensionId: string,
  extensionOriginPrefix?: string
): boolean {
  return isExtensionOriginSender(sender, extensionId, extensionOriginPrefix);
}
