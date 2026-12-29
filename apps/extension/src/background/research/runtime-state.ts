import {
  RESEARCH_LIMITS,
  type ResearchLimits,
  type SourceQuality,
  type AcademicDepth,
} from '../../lib/research-limits';
import { sendToOffscreen } from '../../lib/offscreen-client';
import { updateJob } from '../../lib/research-store';
import { crumb } from '../../lib/crash-log';
import type { ResearchSourceMode } from './types';

// Active tier for the current run — set at run start from Settings. A single
// research job runs at a time (enforced by the job store), so module state
// is safe here.
let activeLimits: ResearchLimits = RESEARCH_LIMITS.standard;
let activeQuality: SourceQuality = 'all';
let activeAcademicDepth: AcademicDepth = 'abstract';
let activeSourceMode: ResearchSourceMode = 'auto';

export function getActiveLimits(): ResearchLimits {
  return activeLimits;
}

export function setActiveLimits(limits: ResearchLimits): void {
  activeLimits = limits;
}

export function getActiveQuality(): SourceQuality {
  return activeQuality;
}

export function setActiveQuality(quality: SourceQuality): void {
  activeQuality = quality;
}

export function getActiveAcademicDepth(): AcademicDepth {
  return activeAcademicDepth;
}

export function setActiveAcademicDepth(depth: AcademicDepth): void {
  activeAcademicDepth = depth;
}

export function getActiveSourceMode(): ResearchSourceMode {
  return activeSourceMode;
}

export function setActiveSourceMode(mode: ResearchSourceMode): void {
  activeSourceMode = mode;
}

/** Let queued extension messages (sidepanel clicks) run between heavy steps. */
export const yieldToEventLoop = (): Promise<void> => new Promise<void>(r => setTimeout(r, 0));

/** Mirrors AbortSignal.throwIfAborted() — propagate the real abort reason. */
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw ((signal as any).reason || new Error('AbortError'));
}

/** Today, spelled out — models otherwise guess a date from their training era. */
export function todayLine(): string {
  return `Today's date is ${new Date().toISOString().slice(0, 10)}.`;
}

/**
 * Cap every keyless academic-API request at 25s (combined with the run's
 * abort signal). A hung socket to S2/CrossRef/HF otherwise stalls the whole
 * gathering stage with no way to time out.
 */
export function apiSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(25_000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/**
 * Emit a quiet "still running" heartbeat every `intervalMs` while a long LLM
 * or gather promise is in flight, resetting the run-level watchdog.
 */
export async function withKeepAlive<T>(
  label: string,
  promise: Promise<T>,
  onProgress: ((status: string) => void) | undefined,
  intervalMs = 30_000
): Promise<T> {
  if (!onProgress) return promise;
  let ticks = 0;
  const timer = setInterval(() => {
    ticks++;
    onProgress(`${label} (still running${ticks > 1 ? ` — ${ticks * (intervalMs / 1000)}s` : ''}…)`);
  }, intervalMs);
  try {
    return await promise;
  } finally {
    clearInterval(timer);
  }
}

/** Current offscreen renderer main-thread heap (MB), or undefined if unavailable. */
export async function getOffscreenHeap(): Promise<number | undefined> {
  try {
    const res = await sendToOffscreen<{ ok: boolean; heapMB?: number }>(
      { action: 'OFFSCREEN_GET_HEAP' },
      10_000
    );
    return res?.heapMB;
  } catch {
    return undefined;
  }
}

/** Combined heap: offscreen + sidepanel (they share a renderer process). */
export async function getCombinedHeap(): Promise<number | undefined> {
  const offscreen = await getOffscreenHeap();
  let sidepanel = 0;
  try {
    const res = await chrome.runtime.sendMessage({ action: 'GET_HEAP' }).catch(() => undefined) as any;
    sidepanel = res?.heapMB ?? 0;
  } catch { /* no sidepanel open */ }
  if (offscreen === undefined) return undefined;
  return offscreen + sidepanel;
}

/**
 * Proactive heap reset before a stage pushes the shared renderer process past
 * Chrome's ~2 GB ceiling. Reloads + resumes from checkpoint; returns true if
 * a reload was triggered.
 */
export async function guardHeapOrReload(
  stage: number,
  rounds: number,
  onProgress: (s: string) => void
): Promise<boolean> {
  const combinedMB = await getCombinedHeap();
  if (combinedMB !== undefined && combinedMB >= 1000) {
    crumb('research', 'preemptive reload — combined heap in danger zone', { combinedMB, stage });
    onProgress(`[STAGE ${stage}/${rounds}] Memory high (${combinedMB} MB combined) — restarting to reclaim (resumes automatically)…`);
    await updateJob({ phase: 'gathering' }).catch(() => {});
    chrome.runtime.reload();
    await new Promise(() => {});
    return true;
  }
  return false;
}
