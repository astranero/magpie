// ─────────────────────────────────────────────
// "Ask Vesper about selection" Context Menu Helpers
// ─────────────────────────────────────────────

export const PENDING_ASK_PROMPT_KEY = 'vesper-pending-ask-prompt';
export const PENDING_ASK_TTL_MS = 30_000;
const MAX_SELECTION_CHARS = 1200;

export interface PendingAskPrompt {
  text: string;
  createdAt: number;
  tabId?: number;
}

/** Build a clean Markdown-quoted prompt from selected text on any web page. */
export function formatAskSelectionPrompt(selectionText: string, pageTitle?: string): string {
  const trimmed = (selectionText || '').trim();
  if (!trimmed) return '';
  const bounded = trimmed.length > MAX_SELECTION_CHARS
    ? `${trimmed.slice(0, MAX_SELECTION_CHARS).trimEnd()}…`
    : trimmed;
  const quoted = bounded
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join('\n');
  const sourceSuffix = pageTitle?.trim() ? ` (from "${pageTitle.trim().slice(0, 80)}")` : '';
  return `${quoted}\n\nExplain and analyze this excerpt${sourceSuffix}: `;
}

/** Validate that a stored pending prompt is non-empty and recent. */
export function isFreshPendingPrompt(
  raw: unknown,
  now = Date.now()
): raw is PendingAskPrompt {
  if (!raw || typeof raw !== 'object') return false;
  const entry = raw as Partial<PendingAskPrompt>;
  if (typeof entry.text !== 'string' || !entry.text.trim()) return false;
  if (typeof entry.createdAt !== 'number' || !Number.isFinite(entry.createdAt)) return false;
  const age = now - entry.createdAt;
  return age >= -5_000 && age <= PENDING_ASK_TTL_MS;
}

function getPendingStore(): chrome.storage.StorageArea | undefined {
  if (typeof chrome === 'undefined') return undefined;
  return chrome.storage?.session ?? chrome.storage?.local;
}

/** Persist a pending selection prompt so a newly opened side panel can consume it. */
export async function storePendingAskPrompt(text: string, tabId?: number): Promise<void> {
  const store = getPendingStore();
  if (!store || !text.trim()) return;
  const payload: PendingAskPrompt = {
    text,
    createdAt: Date.now(),
    ...(typeof tabId === 'number' ? { tabId } : {}),
  };
  await store.set({ [PENDING_ASK_PROMPT_KEY]: payload }).catch(() => {});
}

/** Read and immediately clear any fresh pending selection prompt matching this tab. */
export async function consumePendingAskPrompt(expectedTabId?: number): Promise<string | null> {
  const store = getPendingStore();
  if (!store) return null;
  try {
    const res = await store.get([PENDING_ASK_PROMPT_KEY]);
    const entry = res?.[PENDING_ASK_PROMPT_KEY];
    if (!entry) return null;
    if (!isFreshPendingPrompt(entry)) {
      await store.remove([PENDING_ASK_PROMPT_KEY]).catch(() => {});
      return null;
    }
    if (
      typeof expectedTabId === 'number' &&
      typeof entry.tabId === 'number' &&
      entry.tabId !== expectedTabId
    ) {
      return null;
    }
    await store.remove([PENDING_ASK_PROMPT_KEY]).catch(() => {});
    return entry.text;
  } catch {
    return null;
  }
}
