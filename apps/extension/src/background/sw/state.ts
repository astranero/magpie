// ─────────────────────────────────────────────
// Shared runtime state, timers, and broadcast helpers for the service worker
// ─────────────────────────────────────────────

export const SW_BOOT_AT = Date.now();

export const abortControllers = new Map<string, AbortController>();

// Research runs get their OWN controller map (keyed by projectId). Previously
// chat turns and research shared `abortControllers`, so any in-flight chat
// stream made the research-queue drainer think a run was busy — a wedged chat
// parked the whole queue forever.
export const researchControllers = new Map<string, AbortController>();

// ProjectIds whose research run is in its STARTUP window (claimed but not yet
// registered in researchControllers / marked active). Claimed SYNCHRONOUSLY at
// message entry so two rapid START_DEEP_RESEARCH messages can't both pass the
// busy check before the first one's awaits land.
export const researchStartsPending = new Set<string>();

// Accumulated answer text for chats currently streaming, keyed by chatId. Lets a
// sidepanel that mounts mid-answer (a per-tab panel just switched to) pull the
// in-flight text and keep streaming, instead of missing the whole answer.
export const liveChatStreams = new Map<string, string>();

// Per-tab open state and live lifecycle ports for the side panel.
export const sidePanelOpen = new Map<number, boolean>();
export const sidePanelPorts = new Map<number, Set<chrome.runtime.Port>>();
export const SIDEPANEL_SESSION_KEY = 'vesper_sidepanel_open_tabs';
const LEGACY_SIDEPANEL_SESSION_KEY = 'magpie_sidepanel_open_tabs';

function persistSidePanelOpen(): void {
  const session = typeof chrome !== 'undefined' ? chrome.storage?.session : undefined;
  if (!session?.set) return;
  const openTabs: number[] = [];
  for (const [tabId, isOpen] of sidePanelOpen) {
    if (isOpen) openTabs.push(tabId);
  }
  try {
    void Promise.resolve(session.set({ [SIDEPANEL_SESSION_KEY]: openTabs })).catch(() => {});
  } catch { /* session storage unavailable */ }
}

export function setSidePanelOpen(tabId: number, open: boolean): void {
  sidePanelOpen.set(tabId, open);
  persistSidePanelOpen();
}

export function deleteSidePanelOpen(tabId: number): void {
  sidePanelOpen.delete(tabId);
  sidePanelPorts.delete(tabId);
  persistSidePanelOpen();
}

export function registerSidePanelPort(tabId: number, port: chrome.runtime.Port): void {
  let ports = sidePanelPorts.get(tabId);
  if (!ports) {
    ports = new Set();
    sidePanelPorts.set(tabId, ports);
  }
  ports.add(port);
  setSidePanelOpen(tabId, true);
}

export function unregisterSidePanelPort(tabId: number, port: chrome.runtime.Port): void {
  const ports = sidePanelPorts.get(tabId);
  if (ports) {
    ports.delete(port);
    if (ports.size > 0) return;
    sidePanelPorts.delete(tabId);
  }
  setSidePanelOpen(tabId, false);
}

/** Restore open sidepanel tabs persisted before an MV3 service worker eviction. */
export async function hydrateSidePanelOpen(): Promise<void> {
  const session = typeof chrome !== 'undefined' ? chrome.storage?.session : undefined;
  if (!session?.get) return;
  try {
    const data = await session.get([SIDEPANEL_SESSION_KEY, LEGACY_SIDEPANEL_SESSION_KEY]);
    const stored = data?.[SIDEPANEL_SESSION_KEY] ?? data?.[LEGACY_SIDEPANEL_SESSION_KEY];
    if (!Array.isArray(stored)) return;
    for (const rawId of stored) {
      if (typeof rawId === 'number' && !sidePanelOpen.has(rawId)) {
        sidePanelOpen.set(rawId, true);
      }
    }
  } catch { /* session storage unavailable */ }
}

// Depth counter set while an interactive chat turn is assembling context.
// The embedder is one serialized WASM context (see offscreen-client mutex);
// during a deep-research run the queue fills with the run's batches. Marking a
// chat turn's embeds `priority` lets them jump ahead so the panel never freezes
// waiting minutes for the run to release the model.
let interactiveDepth = 0;

export function beginInteractiveTurn(): void {
  interactiveDepth++;
}

export function endInteractiveTurn(): void {
  interactiveDepth = Math.max(0, interactiveDepth - 1);
}

export const embedOpts = (): { priority: boolean } => ({ priority: interactiveDepth > 0 });

// A single LLM call may not run forever: a stalled connection (provider
// hangs, socket half-open) is indistinguishable from "thinking" without a
// deadline, and one stuck call freezes the whole run while the heartbeat
// keeps reporting it healthy.
export const LLM_CALL_TIMEOUT_MS = 4 * 60 * 1000;
// Streaming variant: reset on every delta — generous silence budget so slow
// models survive, but a dead stream gets cut.
export const LLM_STREAM_IDLE_MS = 3 * 60 * 1000;
// Run-level watchdog: no progress line for this long = the run is wedged in
// something a per-call deadline didn't cover. Abort loudly.
export const RESEARCH_STALL_MS = 8 * 60 * 1000;
// Absolute wall-clock cap per run (incl. resumes within this worker).
export const RESEARCH_MAX_WALL_MS = 60 * 60 * 1000;
// Hard deadline for intermediate LLM calls (intent resolution, routing, page
// relevance). Prevents "Understanding the question…" from hanging forever when
// the provider is unresponsive. Falls back gracefully on timeout.
export const INTENT_LLM_TIMEOUT_MS = 15_000;
// Max conversation turns fed into the context window. Long chats balloon the
// prompt (each message ~200+ tokens) → slow TTFT. A 16-turn window preserves
// recent context while keeping prefill under ~3K tokens.
export const MAX_HISTORY_TURNS = 16;

export function notifySidepanelSync(): void {
  const channel = new BroadcastChannel('ai_research_assistant_sync');
  channel.postMessage('SYNC_STATE');
  channel.close();
}

/** Notify the side panel of import progress via BroadcastChannel */
export function notifyImportProgress(data: Record<string, unknown>): void {
  try {
    const ch = new BroadcastChannel('ai_research_assistant_import');
    ch.postMessage(data);
    ch.close();
  } catch { /* BroadcastChannel not available */ }
}

/** Flash a short-lived badge on the extension icon (capture feedback). */
export function flashBadge(text: string, ok: boolean): void {
  try {
    chrome.action.setBadgeBackgroundColor({ color: ok ? '#16a34a' : '#dc2626' });
    chrome.action.setBadgeText({ text });
    setTimeout(() => chrome.action.setBadgeText({ text: '' }), 2500);
  } catch { /* badge is cosmetic */ }
}

/** Child signal that fires on parent abort OR a deadline. */
export function deadlineSignal(parent: AbortSignal, ms: number): { signal: AbortSignal; done: () => void } {
  const ctl = new AbortController();
  const onAbort = () => ctl.abort();
  if (parent.aborted) ctl.abort();
  else parent.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => ctl.abort(new Error('deadline')), ms);
  return {
    signal: ctl.signal,
    done: () => {
      clearTimeout(timer);
      parent.removeEventListener('abort', onAbort);
    }
  };
}

/**
 * Race a promise against a hard timeout. If the promise wins, clear the timer;
 * if the timeout fires first, reject with a descriptive error.
 */
export async function withTimeout<T>(promise: PromiseLike<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
