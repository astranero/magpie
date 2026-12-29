// ─────────────────────────────────────────────
// Crash-surviving breadcrumb log
// ─────────────────────────────────────────────
// A renderer/worker OOM kills the process and takes the console with it — so an
// error logged AT the crash is lost. Instead we persist small breadcrumbs to
// chrome.storage.local BEFORE each risky operation. When the process dies, the
// LAST breadcrumb that committed tells us what it was doing (e.g. "parsing PDF
// 48MB"). On the next startup we dump them to the console.
//
// Available wherever chrome.storage is (service worker, offscreen doc, sidepanel)
// — NOT inside a Worker (no chrome.*). Non-SW contexts (offscreen doc and
// sidepanel) forward crumbs to the service worker so a single writer owns the
// ring buffer and avoids cross-context overwrites.

import { isExtensionOriginSender } from './sender-guard';

const KEY = 'crashLog';
// A tiny SEPARATE single-key record of the most recent crumb. Rewriting the
// whole 300-element ring buffer on every crumb is a big, slow write that may not
// commit to disk before an imminent OOM. Overwriting one small key is far more
// likely to flush in time — so this is the record most likely to survive the
// crash, and dumpCrashLog surfaces it first.
const LAST = 'crashLastOp';
const MAX = 300;
const RING_FLUSH_MS = 2000;
const MAX_SCOPE_LEN = 64;
const MAX_MSG_LEN = 200;
const MAX_DATA_LEN = 500;

export interface Crumb { t: number; s: string; m: string; d?: string }

let buf: Crumb[] | null = null; // in-memory mirror, lazily hydrated
let loadPromise: Promise<Crumb[]> | null = null;
let ringDirty = false;
let ringTimer: ReturnType<typeof setTimeout> | null = null;
let appendQueue: Promise<void> = Promise.resolve();
let clearEpoch = 0;
let inCrumb = false;
let inCrashHandler = false;
let receiverOnMessageTarget: unknown = null;
let storageOnChangedTarget: unknown = null;

// chrome.storage is NOT available in every extension context — an offscreen
// document only exposes chrome.runtime, so touching chrome.storage.local there
// throws "Cannot read properties of undefined (reading 'local')" and, if it's at
// module top-level, kills the whole document. Feature-detect instead of assuming.
function localStore(): chrome.storage.StorageArea | null {
  try { return (chrome as any)?.storage?.local ?? null; } catch { return null; }
}

function cancelRingTimer(): void {
  if (ringTimer) {
    clearTimeout(ringTimer);
    ringTimer = null;
  }
}

function ensureStorageSync(): void {
  try {
    const onChanged = (chrome as any)?.storage?.onChanged;
    if (!onChanged?.addListener || onChanged === storageOnChangedTarget) return;
    storageOnChangedTarget = onChanged;
    onChanged.addListener((changes: Record<string, { newValue?: unknown }>, area: string) => {
      if (area !== 'local' || !(KEY in changes)) return;
      if (changes[KEY]?.newValue === undefined) {
        clearEpoch++;
        buf = null;
        loadPromise = null;
        ringDirty = false;
        cancelRingTimer();
        return;
      }
      if (!ringDirty) {
        buf = null;
        loadPromise = null;
      }
    });
  } catch { /* ignore */ }
}

async function load(): Promise<Crumb[]> {
  if (buf) return buf;
  if (loadPromise) return loadPromise;
  const store = localStore();
  if (!store) { buf = []; return buf; }
  ensureStorageSync();
  const epochAtStart = clearEpoch;
  const pending = Promise.resolve(store.get(KEY))
    .then((r) => (Array.isArray(r?.[KEY]) ? (r[KEY] as Crumb[]) : []))
    .catch(() => [] as Crumb[])
    .then((loaded) => {
      if (clearEpoch === epochAtStart) buf = loaded;
      return loaded;
    })
    .finally(() => {
      if (loadPromise === pending) loadPromise = null;
    });
  loadPromise = pending;
  return pending;
}

// The 300-element ring buffer is expensive to serialize; writing it on EVERY
// crumb means hundreds of chrome.storage.local writes over a research run, which
// is real churn on the service worker. So we write only the TINY "last op" key
// per crumb (immediate — this is what survives a crash), and DEBOUNCE the full
// ring-buffer write to at most once per interval. A crash between flushes loses a
// little history but never the last op.
function scheduleRingFlush(store: chrome.storage.StorageArea): void {
  if (ringTimer) return;
  ringTimer = setTimeout(() => {
    ringTimer = null;
    if (!ringDirty || !buf) return;
    ringDirty = false;
    const snapshot = buf.slice();
    try {
      void Promise.resolve(store.set({ [KEY]: snapshot })).catch(() => {});
    } catch { /* best-effort */ }
  }, RING_FLUSH_MS);
}

/** Append + persist a crumb in the authoritative storage writer context. */
function append(c: Crumb): void {
  const epochAtCall = clearEpoch;
  appendQueue = appendQueue.then(async () => {
    if (clearEpoch !== epochAtCall) return;
    const store = localStore();
    if (!store) return;
    ensureStorageSync();
    // Tiny "last op" key — immediate, smallest write, best flush odds on a crash.
    try { await store.set({ [LAST]: c }); } catch { /* best-effort */ }
    if (clearEpoch !== epochAtCall) return;
    const b = await load();
    if (clearEpoch !== epochAtCall) return;
    b.push(c);
    if (b.length > MAX) b.splice(0, b.length - MAX);
    ringDirty = true;
    scheduleRingFlush(store);
  }).catch(() => {});
}

function shouldForwardToSw(): boolean {
  if (!localStore()) return true;
  const hasSendMessage = typeof (chrome as any)?.runtime?.sendMessage === 'function';
  const isReceiver = receiverOnMessageTarget !== null
    && receiverOnMessageTarget === (chrome as any)?.runtime?.onMessage;
  return typeof document !== 'undefined' && !isReceiver && hasSendMessage;
}

function isValidTimestamp(t: unknown): t is number {
  return typeof t === 'number' && Number.isFinite(t) && !Number.isNaN(new Date(t).getTime());
}

function sanitizeIncomingCrumb(raw: unknown): Crumb | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (!isValidTimestamp(obj.t)) return null;
  if (typeof obj.s !== 'string' || !obj.s.trim()) return null;
  if (typeof obj.m !== 'string' || !obj.m.trim()) return null;
  const clean: Crumb = {
    t: obj.t,
    s: obj.s.slice(0, MAX_SCOPE_LEN),
    m: obj.m.slice(0, MAX_MSG_LEN),
  };
  if (obj.d !== undefined) {
    if (typeof obj.d !== 'string') return null;
    clean.d = obj.d.slice(0, MAX_DATA_LEN);
  }
  return clean;
}

function formatTimestamp(t: unknown): string {
  return isValidTimestamp(t) ? new Date(t).toISOString().slice(11, 23) : '??:??:??.???';
}

function fmt(c: Crumb): string {
  return `[${c.s}] ${c.m}${c.d ? ' — ' + c.d : ''}`;
}

/**
 * Record a breadcrumb. Persisted immediately (not debounced) so it survives a
 * crash in the very next operation — keep call sites COARSE (per PDF, per embed
 * batch, per research stage), not per-item, to bound storage churn.
 *
 * Non-SW contexts (offscreen doc without chrome.storage, and sidepanel document
 * contexts) forward crumbs to the service worker over runtime messaging so a
 * single context owns ring-buffer persistence.
 */
export function crumb(scope: string, msg: string, data?: unknown): void {
  if (inCrumb) return;
  inCrumb = true;
  try {
    const c: Crumb = {
      t: Date.now(),
      s: String(scope).slice(0, MAX_SCOPE_LEN),
      m: String(msg).slice(0, MAX_MSG_LEN),
    };
    if (data !== undefined) {
      try { c.d = typeof data === 'string' ? data : JSON.stringify(data); }
      catch { c.d = String(data); }
      if (c.d.length > MAX_DATA_LEN) c.d = c.d.slice(0, MAX_DATA_LEN);
    }
    try { console.log(`[crumb] ${fmt(c)}`); } catch { /* ignore */ }
    if (!shouldForwardToSw()) { append(c); return; }
    try {
      void Promise.resolve(
        (chrome as any)?.runtime?.sendMessage?.({ action: 'CRASH_CRUMB', crumb: c })
      ).catch(() => {});
    } catch { /* nothing else we can do from here */ }
  } finally {
    inCrumb = false;
  }
}

/** Register a receiver so crumbs forwarded from non-SW contexts (offscreen doc,
 *  sidepanel) get persisted here. Call ONCE from the service worker. */
export function installCrumbReceiver(): void {
  try {
    const onMessage = (chrome as any)?.runtime?.onMessage;
    if (!onMessage?.addListener || onMessage === receiverOnMessageTarget) return;
    receiverOnMessageTarget = onMessage;
    ensureStorageSync();
    onMessage.addListener((req: any, sender: any) => {
      if (req?.action !== 'CRASH_CRUMB') return;
      const extId = (chrome as any)?.runtime?.id || '';
      if (!isExtensionOriginSender(sender, extId)) return;
      const clean = sanitizeIncomingCrumb(req.crumb);
      if (!clean) return;
      // Log in the SW console too — this is where offscreen crumbs become
      // visible after the offscreen console has died with its process.
      try { console.log(`[crumb→sw] ${fmt(clean)}`); } catch { /* ignore */ }
      append(clean);
      // Don't return true — this is fire-and-forget, no response.
    });
  } catch { /* ignore */ }
}

export async function getCrashLog(): Promise<Crumb[]> {
  await appendQueue;
  const store = localStore();
  if (!store) return buf ? buf.slice() : [];
  ensureStorageSync();
  if (ringDirty && buf) {
    const snapshot = buf.slice();
    ringDirty = false;
    cancelRingTimer();
    try { await store.set({ [KEY]: snapshot }); } catch { /* best-effort */ }
    return snapshot;
  }
  try {
    const r = await store.get(KEY);
    const fresh = Array.isArray(r?.[KEY]) ? (r[KEY] as Crumb[]) : [];
    buf = fresh;
    return fresh.slice();
  } catch {
    return [];
  }
}

export async function clearCrashLog(): Promise<void> {
  clearEpoch++;
  buf = null;
  loadPromise = null;
  ringDirty = false;
  cancelRingTimer();
  try { await localStore()?.remove([KEY, LAST]); } catch { /* ignore */ }
}

/** Human-readable dump (also the format the Settings "copy" button produces). */
export function formatCrashLog(crumbs: Crumb[]): string {
  return crumbs.map(c => {
    const ts = formatTimestamp(c.t);
    return `${ts} [${c.s}] ${c.m}${c.d ? ' — ' + c.d : ''}`;
  }).join('\n');
}

/** Print the persisted breadcrumbs to the console — call on startup so a reload
 *  after a crash surfaces what came just before it. */
export async function dumpCrashLog(label = '[crashlog]'): Promise<void> {
  const store = localStore();
  let last: Crumb | null = null;
  try { last = ((await store?.get(LAST))?.[LAST] as Crumb) ?? null; } catch { /* ignore */ }
  const b = await getCrashLog();
  // The single-key "last op" is the record most likely to have survived a hard
  // crash — surface it prominently even when the ring buffer lost its tail.
  if (last) {
    const ts = formatTimestamp(last.t);
    console.log(`${label} LAST OP before restart: ${ts} ${fmt(last)}`);
  }
  if (!b.length) return;
  console.log(`${label} ${b.length} breadcrumb(s) persisted before this start (most recent last):\n${formatCrashLog(b.slice(-60))}`);
}

function recordCrashEvent(scope: string, msg: string, detail: unknown): void {
  if (inCrashHandler) return;
  inCrashHandler = true;
  try {
    crumb(scope, msg, detail);
  } catch { /* ignore */ }
  finally {
    inCrashHandler = false;
  }
}

/** Route uncaught errors + unhandled rejections into breadcrumbs. */
export function installCrashHandlers(scope: string): void {
  try {
    (self as any).addEventListener?.('error', (e: any) => {
      recordCrashEvent(scope, 'uncaught error', e?.message || String(e?.error || e));
    });
    (self as any).addEventListener?.('unhandledrejection', (e: any) => {
      recordCrashEvent(scope, 'unhandled rejection', e?.reason?.message || String(e?.reason));
    });
  } catch { /* ignore */ }
}
