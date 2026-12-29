// ─────────────────────────────────────────────
// Research Job Store — Vesper
// ─────────────────────────────────────────────
// Crash-safe research job state:
//   - job state (topic, plan, phase, logs)  → chrome.storage.local (small)
//   - scraped page cache                    → IndexedDB (large)
//
// The service worker can die at any time. Every mutation is written to
// persistent storage so `resumePendingResearch` can pick up where we left off.

import { BRAND } from './brand';

export const JOB_KEY = 'vesper-research-job';
const LEGACY_JOB_KEY = 'magpie-research-job';
export const HEARTBEAT_STALE_MS = 3 * 60 * 1000;      // 3 min — stale heartbeat → resumable
export const JOB_MAX_AGE_MS = 12 * 60 * 60 * 1000;    // 12 h — hard age ceiling

const MAX_LOGS = 300;

export interface ResearchJob {
  projectId: string;
  chatId?: string;
  topic: string;
  effectiveTopic: string;
  mode: 'quick' | 'deep';
  /** Source corpus: 'academic' = papers-only (/academic). Checkpointed so a
   *  resumed run keeps its corpus rules. Absent = 'auto' (older jobs). */
  sourceMode?: 'auto' | 'academic';
  startedAt: string;
  phase: 'planning' | 'gathering' | 'synthesizing';
  subQuestions?: string[];
  webQueries?: string[];
  processedQueries?: string[];  // track which queries have been processed for deduplication
  /** Per-stage markdown briefs — each entry is the full brief for that stage (0-indexed). */
  stageBriefs?: string[];
  /** Index (1-based) of the last fully completed stage. 0 = none done yet. */
  currentStage?: number;
  /** Living report outline (co-evolves with gathering) — trimmed ≤8k serialized. */
  outline?: import('./outline').ResearchOutline;
  /** Rendered handoff markdown for the next stage's brief prompt. */
  handoffContext?: string;
  /** Research spec JSON — was silently LOST on resume before this field. */
  researchSpec?: string;
  /** All source docIds gathered so far — final-synthesis retrieval scope on resume
   *  (without it, a resumed synthesis had an empty filter and could pull prior
   *  runs' reports into the new one). */
  gatheredDocIds?: string[];
  /** Section-scoped synthesis: outline-section id → written markdown, so a SW
   *  death mid-final-synthesis resumes without rewriting finished sections. */
  sectionDrafts?: Record<string, string>;
  logs: string[];
  resumeAttempts?: number;
  active?: boolean;
  lastHeartbeatAt?: number;
}

export interface CachedPage {
  url: string;
  title: string;
  markdown: string;
  label: string; // WEB | ACADEMIC | NEWS
}

// ── Job state (chrome.storage.local) ──
//
// SINGLE-WRITER CHAIN: every read-modify-write below is get→set. Two concurrent
// mutations (a progress log append racing a stage checkpoint update) each read
// the pre-other-write state and the second set clobbers the first's field. The
// service worker is single-threaded but the awaits interleave — so all mutators
// serialize through this promise chain. Reads (getJob) stay unsynchronized.
let mutationChain: Promise<unknown> = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const p = mutationChain.then(fn, fn); // run even if the previous mutation failed
  mutationChain = p.catch(() => {});
  return p;
}

export async function getJob(): Promise<ResearchJob | null> {
  const s = await chrome.storage.local.get([JOB_KEY, LEGACY_JOB_KEY]);
  return (s[JOB_KEY] as ResearchJob) ?? (s[LEGACY_JOB_KEY] as ResearchJob) ?? null;
}

/** Start (or replace) the current research job. */
export async function startJob(seed: Omit<ResearchJob, 'startedAt' | 'phase' | 'logs'>): Promise<void> {
  return serialized(async () => {
    const full: ResearchJob = {
      ...seed,
      startedAt: new Date().toISOString(),
      phase: 'planning',
      logs: [],
      resumeAttempts: 0,
      active: false
    };
    await chrome.storage.local.set({ [JOB_KEY]: full });
    // A NEW job invalidates the scraped-page cache: it exists so a RESUMED run
    // (which never passes through startJob) can replay its own pages — not so
    // pages from a previous topic leak into an unrelated one. Without this,
    // the academic agent's cache-restore imported stale papers into every run.
    await clearPages().catch(() => {});
  });
}

/** Merge-patch the current job. No-op if there is no job. */
export async function updateJob(patch: Partial<ResearchJob>): Promise<void> {
  return serialized(async () => {
    const job = await getJob();
    if (!job) return;
    await chrome.storage.local.set({ [JOB_KEY]: { ...job, ...patch } });
  });
}

/** Append a log line (bounded to MAX_LOGS most-recent entries). */
export async function appendJobLog(line: string): Promise<void> {
  return serialized(async () => {
    const job = await getJob();
    if (!job) return;
    const logs = [...(job.logs ?? []), line].slice(-MAX_LOGS);
    await chrome.storage.local.set({ [JOB_KEY]: { ...job, logs } });
  });
}

/** Clear the current job entirely. */
export async function clearJob(): Promise<void> {
  return serialized(() => chrome.storage.local.remove([JOB_KEY, LEGACY_JOB_KEY]));
}

/** Mark the job as actively running and refresh heartbeat. */
export async function markJobActive(): Promise<void> {
  return serialized(async () => {
    const job = await getJob();
    if (!job) return;
    await chrome.storage.local.set({ [JOB_KEY]: { ...job, active: true, lastHeartbeatAt: Date.now() } });
  });
}

/** Explicit finished marker — clearJob races can otherwise resurrect a done job. */
export async function markJobFinished(): Promise<void> {
  return serialized(async () => {
    const job = await getJob();
    if (!job) return;
    await chrome.storage.local.set({ [JOB_KEY]: { ...job, active: false } });
  });
}

/** Refresh heartbeat timestamp. Called periodically during execution. */
export async function updateHeartbeat(): Promise<void> {
  return serialized(async () => {
    const job = await getJob();
    if (!job) return;
    await chrome.storage.local.set({ [JOB_KEY]: { ...job, lastHeartbeatAt: Date.now(), active: true } });
  });
}

/** Increment resume attempt counter; returns the new count. */
export async function incrementResumeAttempts(): Promise<number> {
  return serialized(async () => {
    const job = await getJob();
    if (!job) return 0;
    const newCount = (job.resumeAttempts ?? 0) + 1;
    await chrome.storage.local.set({ [JOB_KEY]: { ...job, resumeAttempts: newCount } });
    return newCount;
  });
}

/** True when a running job's heartbeat has gone stale (worker died mid-run). */
export async function isJobStale(): Promise<boolean> {
  const job = await getJob();
  if (!job || !job.lastHeartbeatAt) return true;
  const now = Date.now();
  const started = Date.parse(job.startedAt);
  if (isNaN(started) || started + JOB_MAX_AGE_MS < now) return true;
  if (!job.active) return false;
  const elapsed = now - job.lastHeartbeatAt;
  return elapsed > HEARTBEAT_STALE_MS;
}

// ── Scraped page cache (own IndexedDB — independent of the main app DB) ──

const DB_NAME = BRAND.dbNameResearchCache;
const STORE = 'pages';
let dbPromise: Promise<IDBDatabase> | null = null;

function clearCachedDb(pending: Promise<IDBDatabase>): void {
  if (dbPromise === pending) dbPromise = null;
}

function ensurePagesStore(db: IDBDatabase): void {
  if (!db.objectStoreNames.contains(STORE)) {
    db.createObjectStore(STORE, { keyPath: 'url' });
  }
}

function bindDbLifecycle(db: IDBDatabase, pending: Promise<IDBDatabase>): void {
  db.onclose = () => clearCachedDb(pending);
  db.onversionchange = () => {
    db.close();
    clearCachedDb(pending);
  };
}

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  let req: IDBOpenDBRequest;
  try {
    req = indexedDB.open(DB_NAME, 1);
  } catch (err) {
    return Promise.reject(err);
  }
  let failedSync = false;
  const pending = new Promise<IDBDatabase>((resolve, reject) => {
    req.onupgradeneeded = () => ensurePagesStore(req.result);
    req.onsuccess = () => {
      bindDbLifecycle(req.result, pending);
      resolve(req.result);
    };
    req.onerror = () => {
      failedSync = true;
      clearCachedDb(pending);
      reject(req.error || new Error('Failed to open IndexedDB'));
    };
  });
  if (!failedSync) dbPromise = pending;
  return pending;
}

export async function savePage(page: CachedPage): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(page);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Transaction error'));
    tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
  });
}

export async function getPage(url: string): Promise<CachedPage | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).get(url);
    req.onsuccess = () => resolve((req.result as CachedPage) ?? null);
    req.onerror = () => reject(req.error || new Error('Request error'));
    tx.onerror = () => reject(tx.error || new Error('Transaction error'));
    tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
  });
}

export async function listPages(): Promise<CachedPage[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).getAll();
    req.onsuccess = () => resolve((req.result as CachedPage[]) ?? []);
    req.onerror = () => reject(req.error || new Error('Request error'));
    tx.onerror = () => reject(tx.error || new Error('Transaction error'));
    tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
  });
}

export async function clearPages(): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Transaction error'));
    tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
  });
}
