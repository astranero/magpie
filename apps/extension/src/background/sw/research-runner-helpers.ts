// ─────────────────────────────────────────────
// Pure / queue helpers for research-runner.ts
// ─────────────────────────────────────────────

import { enqueueResearch, getResearchQueue, removeQueuedResearch, type QueuedResearch } from '../../lib/research-queue';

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

export async function requeueResearchItem(item: QueuedResearch): Promise<void> {
  await enqueueResearch({
    projectId: item.projectId,
    chatId: item.chatId,
    topic: item.topic,
    mode: item.mode,
    sourceMode: item.sourceMode,
    preResolved: item.preResolved,
  }).catch(() => {});
}

export function formatResearchRules(effectiveTopic: string, workspaceRules?: string): string {
  const languageBlock =
    `--- REPORT LANGUAGE ---\n` +
    `The research topic is: "${effectiveTopic.slice(0, 300)}".\n` +
    `Write the ENTIRE report — headings, body, tables, and verdict — in the SAME language as that topic.\n` +
    `If the topic is clearly in English, output strictly in English. Never switch language mid-report.\n` +
    `--- END REPORT LANGUAGE ---\n\n`;
  const workspaceBlock = workspaceRules?.trim()
    ? `--- WORKSPACE INSTRUCTIONS (always follow these) ---\n${workspaceRules.trim()}\n--- END WORKSPACE INSTRUCTIONS ---\n\n`
    : '';
  return languageBlock + workspaceBlock;
}

export function formatResearchReportText(params: {
  topic: string;
  effectiveTopic: string;
  sourceMode?: 'auto' | 'academic';
}, synthesis: string): string {
  const interpretedNote = params.effectiveTopic !== params.topic ? `*Interpreted as: "${params.effectiveTopic}"*\n\n` : '';
  const headingTopic = params.topic.length > 120 ? params.topic.slice(0, 117) + '…' : params.topic;
  const headingPrefix = params.sourceMode === 'academic' ? 'Academic Research' : 'Deep Research';
  return `## ${headingPrefix}: ${headingTopic}\n\n${interpretedNote}${synthesis}`;
}

export function buildRefinePlanPrompts(
  effectiveTopic: string,
  subQuestions: string[],
  feedback: string
): { sys: string; user: string } {
  const sys = `You are revising a research plan based on user feedback. Apply the feedback faithfully: reword/add/remove sub-questions, narrow or broaden the topic — whatever the user asked. Keep 3-7 sub-questions.
Return STRICT JSON only: {"topic": "<revised research topic, one sentence>", "subQuestions": ["...", ...]}`;
  const user = `CURRENT PLAN
Topic: ${effectiveTopic}
Sub-questions:
${subQuestions.map((q, i) => `${i + 1}. ${q}`).join('\n') || '(none)'}

USER FEEDBACK: ${feedback}`;
  return { sys, user };
}

export function parseRefinedResearchPlan(
  raw: string,
  fallbackTopic: string,
  fallbackQuestions: string[]
): { effectiveTopic: string; subQuestions: string[] } {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('Could not parse revised plan');
  const json = JSON.parse(raw.slice(start, end + 1));
  const effectiveTopic = typeof json.topic === 'string' && json.topic.length > 3 ? json.topic : fallbackTopic;
  const subQuestions = Array.isArray(json.subQuestions)
    ? json.subQuestions.filter((q: unknown) => typeof q === 'string' && (q as string).length > 3).slice(0, 7)
    : fallbackQuestions;
  return { effectiveTopic, subQuestions };
}
