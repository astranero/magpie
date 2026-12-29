// ─────────────────────────────────────────────
// Safari & Fallback Shadow DOM Slide-Over Drawer
// ─────────────────────────────────────────────
// On browsers without a native Side Panel / Sidebar API (Safari macOS/iOS),
// Vesper mounts an isolated Shadow DOM right-edge drawer hosting `sidepanel.html`
// so the user gets the full Linear/Arc side-panel experience on any web page.

export const VESPER_DRAWER_HOST_ID = 'vesper-side-drawer-host';

const MIN_DRAWER_WIDTH = 340;
const MAX_DRAWER_WIDTH = 720;
const DEFAULT_DRAWER_WIDTH = 440;

let activeHost: HTMLDivElement | null = null;
let drawerPanelEl: HTMLDivElement | null = null;
let listenersAttached = false;

function getExpectedExtensionOrigin(): string | null {
  try {
    const baseUrl = chrome.runtime?.getURL?.('');
    if (!baseUrl) return null;
    const match = /^((?:chrome|moz|safari-web)-extension:\/\/[^/]+)/i.exec(baseUrl);
    if (match) return match[1];
    const origin = new URL(baseUrl).origin;
    return origin && origin !== 'null' ? origin : null;
  } catch {
    return null;
  }
}

const DRAWER_CSS = `
  :host {
    all: initial;
    position: fixed;
    top: 0;
    right: 0;
    bottom: 0;
    z-index: 2147483647;
    pointer-events: none;
  }
  .vesper-drawer {
    position: fixed;
    top: 0;
    right: 0;
    height: 100vh;
    width: min(${DEFAULT_DRAWER_WIDTH}px, 100vw);
    display: flex;
    background: #0d0f14;
    border-left: 1px solid rgba(255, 255, 255, 0.12);
    box-shadow: -12px 0 36px rgba(0, 0, 0, 0.45);
    pointer-events: auto;
    transition: transform 180ms cubic-bezier(0.16, 1, 0.3, 1);
  }
  .vesper-resize {
    width: 5px;
    cursor: ew-resize;
    flex-shrink: 0;
    background: transparent;
  }
  .vesper-resize:hover {
    background: rgba(123, 138, 255, 0.45);
  }
  .vesper-frame {
    flex: 1;
    width: 100%;
    height: 100%;
    border: none;
    background: #0d0f14;
  }
`;

function wireResizeHandle(handle: HTMLDivElement, panel: HTMLDivElement): void {
  handle.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();
    const onMove = (moveEv: PointerEvent) => {
      const width = Math.max(
        MIN_DRAWER_WIDTH,
        Math.min(MAX_DRAWER_WIDTH, window.innerWidth - moveEv.clientX)
      );
      panel.style.width = `${width}px`;
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  });
}

function handleDrawerWindowMessage(ev: MessageEvent): void {
  if (!activeHost) return;
  if (ev.data?.type !== 'VESPER_CLOSE_DRAWER') return;
  const expectedOrigin = getExpectedExtensionOrigin();
  if (!expectedOrigin || ev.origin !== expectedOrigin) return;
  closeVesperDrawer();
}

function handleDrawerEscape(ev: KeyboardEvent): void {
  if (activeHost && ev.key === 'Escape') {
    closeVesperDrawer();
  }
}

function ensureGlobalListeners(): void {
  if (listenersAttached) return;
  listenersAttached = true;
  window.addEventListener('message', handleDrawerWindowMessage);
  window.addEventListener('keydown', handleDrawerEscape);
}

export function isVesperDrawerOpen(): boolean {
  return Boolean(activeHost && activeHost.isConnected);
}

export function closeVesperDrawer(): void {
  if (activeHost) {
    activeHost.remove();
    activeHost = null;
    drawerPanelEl = null;
  }
}

export function openVesperDrawer(): boolean {
  if (isVesperDrawerOpen()) return true;
  const panelUrl = chrome.runtime?.getURL?.('sidepanel.html');
  const mountTarget = document.documentElement || document.body;
  if (!panelUrl || !mountTarget) return false;

  ensureGlobalListeners();

  const host = document.createElement('div');
  host.id = VESPER_DRAWER_HOST_ID;
  const shadow = host.attachShadow({ mode: 'open' });

  const style = document.createElement('style');
  style.textContent = DRAWER_CSS;

  const panel = document.createElement('div');
  panel.className = 'vesper-drawer';
  panel.setAttribute('role', 'complementary');
  panel.setAttribute('aria-label', 'Vesper research companion');

  const resizeHandle = document.createElement('div');
  resizeHandle.className = 'vesper-resize';
  resizeHandle.setAttribute('aria-hidden', 'true');
  wireResizeHandle(resizeHandle, panel);

  const iframe = document.createElement('iframe');
  iframe.className = 'vesper-frame';
  iframe.src = panelUrl;
  iframe.setAttribute('title', 'Vesper');
  iframe.setAttribute('allow', 'clipboard-read; clipboard-write');

  panel.appendChild(resizeHandle);
  panel.appendChild(iframe);
  shadow.appendChild(style);
  shadow.appendChild(panel);
  mountTarget.appendChild(host);

  activeHost = host;
  drawerPanelEl = panel;
  return Boolean(drawerPanelEl);
}

export function toggleVesperDrawer(): boolean {
  if (isVesperDrawerOpen()) {
    closeVesperDrawer();
    return false;
  }
  return openVesperDrawer();
}
