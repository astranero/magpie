// ─────────────────────────────────────────────
// Pure / queue helpers for research-runner.ts
// ─────────────────────────────────────────────

import { getResearchQueue, removeQueuedResearch } from '../../lib/research-queue';

export interface DeepResearchRequest {
  projectId: string;
  topic: string;
  chatId?: string;
  mode: 'quick' | 'deep';
  sourceMode: 'auto' | 'academic';
  preResolved: boolean;
}

export function parseDeepResearchRequest(request: Record<string, unknown>): DeepResearchRequest {
  const projectId = request.projectId as string;
  const topic = request.topic as string;
  if (!projectId || !topic) throw new Error('projectId and topic are required');
  return {
    projectId,
    topic,
    chatId: request.chatId as string | undefined,
    mode: (request.mode as 'quick' | 'deep') || 'quick',
    sourceMode: (request.sourceMode as string) === 'academic' ? 'academic' : 'auto',
    preResolved: request.preResolved === true,
  };
}

function formatAbortReason(reason: unknown): string {
  const msg = typeof reason === 'string'
    ? reason
    : (reason as { message?: string } | null | undefined)?.message || '';
  const name = typeof reason === 'object' && reason !== null
    ? (reason as { name?: string }).name
    : undefined;
  if (msg === 'watchdog') return 'Research stalled — no progress for 8 minutes.';
  if (name === 'AbortError' || /aborted/i.test(msg)) return 'Cancelled';
  return msg || 'Cancelled';
}

export function resolveResearchErrorMessage(err: unknown, controller: AbortController): string {
  const errObj = err as { name?: string; message?: string } | null | undefined;
  const isAbortErr = errObj?.name === 'AbortError' || errObj?.message === 'AbortError';
  if (!controller.signal.aborted && !isAbortErr) {
    return errObj?.message || String(err);
  }
  return formatAbortReason(controller.signal.reason);
}

export async function removeQueuedResearchForProject(projectId: string): Promise<number> {
  const queue = await getResearchQueue().catch(() => []);
  const mine = queue.filter((item) => item.projectId === projectId);
  for (const item of mine) {
    await removeQueuedResearch(item.id).catch(() => {});
  }
  return mine.length;
}
