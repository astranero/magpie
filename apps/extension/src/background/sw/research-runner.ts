// ─────────────────────────────────────────────
// Deep Research Runner, Queue, Watchdog, Resume & Cancel
// ─────────────────────────────────────────────

import { listDocuments, getChatHistory, saveChatMessage, getProject } from '../../lib/db';
import { resetSessionIndex } from '../../lib/vector-store';
import { getResearchLimits } from '../../lib/research-limits';
import { crumb } from '../../lib/crash-log';
import {
  startJob as startResearchJob, getJob as getResearchJob,
  clearJob as clearResearchJob, appendJobLog, incrementResumeAttempts,
  markJobActive, markJobFinished, updateHeartbeat, JOB_MAX_AGE_MS, HEARTBEAT_STALE_MS,
  type ResearchJob
} from '../../lib/research-store';
import { enqueueResearch, dequeueResearch } from '../../lib/research-queue';
import {
  parseDeepResearchRequest,
  removeQueuedResearchForProject,
  resolveResearchErrorMessage,
  type DeepResearchRequest
} from './research-runner-helpers';

export { resolveResearchErrorMessage };
import { runDeepResearch, generateSubQuestions } from '../deep-researcher';
import { getProviderSettings, chatWithCustom, chatWithCustomStream } from '../llm-client';
import {
  SW_BOOT_AT, abortControllers, researchControllers, researchStartsPending,
  LLM_CALL_TIMEOUT_MS, LLM_STREAM_IDLE_MS, RESEARCH_STALL_MS, RESEARCH_MAX_WALL_MS,
  deadlineSignal, notifySidepanelSync
} from './state';
import { handleSyncToDrive } from './drive-sync';

interface ResearchParams {
  projectId: string;
  chatId?: string;
  topic: string;
  effectiveTopic: string;
  mode: 'quick' | 'deep';
  sourceMode?: 'auto' | 'academic';
}

async function resolveResearchTopic(
  topic: string,
  chatId: string | undefined,
  projectId: string,
  chatFn: (s: string, u: string) => Promise<string>
): Promise<string> {
  const history = chatId ? await getChatHistory(chatId) : [];
  const recent = history
    .filter((m: any) => m.role === 'user' || m.role === 'assistant')
    .slice(-6)
    .map((m: any) => `${m.role}: ${String(m.text).slice(0, 400)}`)
    .join('\n');
  const docs = await listDocuments(projectId);
  const titles = docs.filter(d => d.enabled !== false).slice(0, 10).map(d => d.title).join('; ');
  if (!recent && !titles) return topic;

  const res = await chatFn(
    `Today's date is ${new Date().toISOString().slice(0, 10)}. You rewrite a user's research request into ONE self-contained, web-searchable research topic. The request may reference the conversation or the user's workspace documents ("these", "this model", "the above"). Resolve those references using the provided context. Return ONLY the rewritten topic as a single sentence — no quotes, no explanation, and KEEP the language of the original request. If the request is already self-contained, return it unchanged.`,
    `Workspace documents: ${titles || '(none)'}\n\nRecent conversation:\n${recent || '(none)'}\n\nResearch request: ${topic}`
  );
  const cleaned = res.trim().replace(/^["']|["']$/g, '').split('\n')[0].trim();
  return (cleaned.length > 5 && cleaned.length < 300) ? cleaned : topic;
}

export async function handlePreviewDeepResearch(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { projectId, topic, chatId } = request;
  if (!projectId || !topic) throw new Error('projectId and topic are required');

  let effectiveTopic = topic as string;
  try {
    const topicSignal = AbortSignal.timeout(15000);
    const chatFn = (s: string, u: string) => chatWithCustom(s, [], u, topicSignal);
    effectiveTopic = await resolveResearchTopic(topic as string, chatId as string | undefined, projectId as string, chatFn);
  } catch { /* fallback to raw topic */ }

  let subQuestions: string[] = [];
  try {
    const planSignal = AbortSignal.timeout(15000);
    const chatFn = (s: string, u: string) => chatWithCustom(s, [], u, planSignal);
    subQuestions = await generateSubQuestions(effectiveTopic, chatFn);
  } catch { /* fallback */ }

  const limits = await getResearchLimits();
  const mode = (request.mode as string) === 'deep' ? 'deep' : 'quick';
  const sourceMode = (request.sourceMode as string) === 'academic' ? 'academic' : 'auto';
  const isStaged = mode === 'deep' || sourceMode === 'academic';
  const stages = isStaged ? limits.rounds : 1;
  const estMinutes = isStaged ? Math.max(8, stages * 6) : 4;

  return { effectiveTopic, subQuestions, stages, estMinutes, sourceMode };
}

export async function handleRefineResearchPlan(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  const effectiveTopic = request.effectiveTopic as string;
  const subQuestions = (request.subQuestions as string[]) || [];
  const feedback = request.feedback as string;
  if (!effectiveTopic || !feedback) throw new Error('effectiveTopic and feedback are required');

  const sys = `You are revising a research plan based on user feedback. Apply the feedback faithfully: reword/add/remove sub-questions, narrow or broaden the topic — whatever the user asked. Keep 3-7 sub-questions.
Return STRICT JSON only: {"topic": "<revised research topic, one sentence>", "subQuestions": ["...", ...]}`;
  const user = `CURRENT PLAN
Topic: ${effectiveTopic}
Sub-questions:
${subQuestions.map((q, i) => `${i + 1}. ${q}`).join('\n') || '(none)'}

USER FEEDBACK: ${feedback}`;

  const res = await chatWithCustom(sys, [], user);
  const start = res.indexOf('{');
  const end = res.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('Could not parse revised plan');
  const json = JSON.parse(res.slice(start, end + 1));
  const revisedTopic = typeof json.topic === 'string' && json.topic.length > 3 ? json.topic : effectiveTopic;
  const revisedQuestions = Array.isArray(json.subQuestions)
    ? json.subQuestions.filter((q: unknown) => typeof q === 'string' && (q as string).length > 3).slice(0, 7)
    : subQuestions;
  return { effectiveTopic: revisedTopic, subQuestions: revisedQuestions };
}

async function isResearchActive(): Promise<boolean> {
  const job = await getResearchJob().catch(() => null) as any;
  if (!job?.active) return false;
  const fresh = job.lastHeartbeatAt && (Date.now() - job.lastHeartbeatAt) < HEARTBEAT_STALE_MS;
  if (fresh) return true;
  console.warn('[RESEARCH] Reclaiming stale active job (heartbeat dead)');
  await clearResearchJob().catch(() => {});
  return false;
}

const pendingStartControllers = new Map<string, AbortController>();

async function startResearchRun(params: {
  projectId: string;
  chatId?: string;
  topic: string;
  mode: 'quick' | 'deep';
  sourceMode?: 'auto' | 'academic';
  preResolved?: boolean;
}): Promise<Record<string, unknown>> {
  const { projectId, chatId, topic, mode, sourceMode = 'auto', preResolved } = params;
  researchStartsPending.add(projectId);
  const startCtl = new AbortController();
  pendingStartControllers.set(projectId, startCtl);
  try {
    const chatFn = (s: string, u: string) => chatWithCustom(s, [], u, startCtl.signal);
    let effectiveTopic = topic;
    if (!preResolved) {
      try {
        effectiveTopic = await resolveResearchTopic(topic, chatId, projectId, chatFn);
      } catch (e) {
        if (!startCtl.signal.aborted) console.warn('Topic resolution failed, using raw topic', e);
      }
    }
    if (startCtl.signal.aborted || !researchStartsPending.has(projectId)) {
      return { success: false, error: 'Cancelled' };
    }
    await startResearchJob({ projectId, chatId, topic, effectiveTopic, mode, sourceMode }).catch(() => {});
    await markJobActive().catch(() => {});
    if (startCtl.signal.aborted || !researchStartsPending.has(projectId)) {
      await finishJobRecords(projectId);
      return { success: false, error: 'Cancelled' };
    }
    return await executeResearch({ projectId, chatId, topic, effectiveTopic, mode, sourceMode });
  } finally {
    if (pendingStartControllers.get(projectId) === startCtl) pendingStartControllers.delete(projectId);
    researchStartsPending.delete(projectId);
  }
}

let queueDraining = false;

async function drainResearchQueue(): Promise<void> {
  if (queueDraining) return;
  queueDraining = true;
  try {
    if (researchControllers.size > 0 || researchStartsPending.size > 0 || await isResearchActive()) return;
    const next = await dequeueResearch();
    if (!next) return;
    chrome.runtime.sendMessage({
      action: 'DEEP_RESEARCH_LOG', projectId: next.projectId, status: '[QUEUE] Starting next queued research…'
    }).catch(() => {});
    await startResearchRun(next);
  } catch (e) {
    console.warn('[QUEUE] drain failed', e);
  } finally {
    queueDraining = false;
  }
}

function scheduleQueueDrain(): void {
  setTimeout(() => { void drainResearchQueue(); }, 0);
}

async function persistResearchCommand(
  chatId: string | undefined,
  topic: string,
  mode: 'quick' | 'deep',
  sourceMode: 'auto' | 'academic'
): Promise<void> {
  if (!chatId) return;
  const cmd = sourceMode === 'academic' ? '/academic' : mode === 'deep' ? '/deepresearch' : '/research';
  await saveChatMessage({
    chatId,
    role: 'user',
    text: `${cmd} ${topic}`,
    timestamp: new Date().toISOString(),
    provider: 'custom'
  });
}

async function queueBusyResearch(params: {
  projectId: string;
  chatId?: string;
  topic: string;
  mode: 'quick' | 'deep';
  sourceMode: 'auto' | 'academic';
  preResolved: boolean;
}): Promise<Record<string, unknown>> {
  const position = await enqueueResearch(params);
  if (params.chatId) {
    await saveChatMessage({
      chatId: params.chatId,
      role: 'system',
      text: `🕓 Queued (position ${position}) — this research will start automatically when the current run finishes.`,
      timestamp: new Date().toISOString(),
      provider: 'custom'
    }).catch(() => {});
  }
  chrome.runtime.sendMessage({ action: 'DEEP_RESEARCH_QUEUED', projectId: params.projectId, position }).catch(() => {});
  return { success: true, queued: true, position };
}

async function tryClaimAndRunResearch(params: DeepResearchRequest): Promise<Record<string, unknown>> {
  const { projectId } = params;
  researchStartsPending.add(projectId);
  let handedOff = false;
  try {
    await persistResearchCommand(params.chatId, params.topic, params.mode, params.sourceMode);
    if (!researchStartsPending.has(projectId)) return { success: false, error: 'Cancelled' };
    if (researchControllers.size > 0 || await isResearchActive()) {
      researchStartsPending.delete(projectId);
      return await queueBusyResearch(params);
    }
    if (!researchStartsPending.has(projectId)) return { success: false, error: 'Cancelled' };
    handedOff = true;
    return await startResearchRun(params);
  } finally {
    if (!handedOff) researchStartsPending.delete(projectId);
  }
}

export async function handleDeepResearch(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  const params = parseDeepResearchRequest(request);
  if (researchStartsPending.size > 0 || researchControllers.size > 0) {
    await persistResearchCommand(params.chatId, params.topic, params.mode, params.sourceMode);
    return await queueBusyResearch(params);
  }
  return tryClaimAndRunResearch(params);
}

async function buildResearchRules(projectId: string, effectiveTopic: string): Promise<string> {
  const rp = await getProject(projectId).catch(() => null);
  const languageBlock =
    `--- REPORT LANGUAGE ---\n` +
    `The research topic is: "${effectiveTopic.slice(0, 300)}".\n` +
    `Write the ENTIRE report — headings, body, tables, and verdict — in the SAME language as that topic.\n` +
    `If the topic is clearly in English, output strictly in English. Never switch language mid-report.\n` +
    `--- END REPORT LANGUAGE ---\n\n`;
  const workspaceBlock = rp?.rules?.trim()
    ? `--- WORKSPACE INSTRUCTIONS (always follow these) ---\n${rp.rules.trim()}\n--- END WORKSPACE INSTRUCTIONS ---\n\n`
    : '';
  return languageBlock + workspaceBlock;
}

function createResearchChatFn(
  researchRules: string,
  signal: AbortSignal
): (s: string, u: string) => Promise<string> {
  return async (s: string, u: string) => {
    const d = deadlineSignal(signal, LLM_CALL_TIMEOUT_MS);
    try {
      return await chatWithCustom(researchRules + s, [], u, d.signal);
    } finally {
      d.done();
    }
  };
}

function createResearchSynthesisFn(
  projectId: string,
  researchRules: string,
  signal: AbortSignal,
  chatFn: (s: string, u: string) => Promise<string>
): (sys: string, user: string) => Promise<string> {
  return async (sys: string, user: string): Promise<string> => {
    let full = '';
    const ctl = new AbortController();
    const onAbort = () => ctl.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    let idleTimer = setTimeout(() => ctl.abort(new Error('stream idle timeout')), LLM_STREAM_IDLE_MS);
    try {
      await chatWithCustomStream(researchRules + sys, [], user, ctl.signal, (delta) => {
        full += delta;
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => ctl.abort(new Error('stream idle timeout')), LLM_STREAM_IDLE_MS);
        chrome.runtime.sendMessage({ action: 'DEEP_RESEARCH_DELTA', projectId, delta }).catch(() => {});
      });
    } catch (e) {
      if (signal.aborted || full.length === 0) throw e;
      return chatFn(sys, user);
    } finally {
      clearTimeout(idleTimer);
      signal.removeEventListener('abort', onAbort);
    }
    return full;
  };
}

function startResearchWatchdog(
  controller: AbortController,
  getLastProgressAt: () => number,
  runStartedAt: number,
  onProgress: (status: string) => void
): ReturnType<typeof setInterval> {
  return setInterval(() => {
    chrome.runtime.getPlatformInfo?.().catch(() => {});
    updateHeartbeat().catch(() => {});
    crumb('sw', 'heartbeat', { upSec: Math.round((Date.now() - SW_BOOT_AT) / 1000) });

    const stalled = Date.now() - getLastProgressAt() > RESEARCH_STALL_MS;
    const overtime = Date.now() - runStartedAt > RESEARCH_MAX_WALL_MS;
    if (stalled || overtime) {
      onProgress(stalled
        ? `[WATCHDOG] No progress for ${Math.round(RESEARCH_STALL_MS / 60000)} min — aborting the stuck run.`
        : `[WATCHDOG] Run exceeded ${Math.round(RESEARCH_MAX_WALL_MS / 60000)} min wall-clock budget — aborting.`);
      controller.abort(new Error('watchdog'));
    }
  }, 20000);
}

async function persistResearchResult(params: ResearchParams, synthesis: string, researchModel: string): Promise<void> {
  if (!params.chatId) return;
  const interpretedNote = params.effectiveTopic !== params.topic ? `*Interpreted as: "${params.effectiveTopic}"*\n\n` : '';
  const headingTopic = params.topic.length > 120 ? params.topic.slice(0, 117) + '…' : params.topic;
  const headingPrefix = params.sourceMode === 'academic' ? 'Academic Research' : 'Deep Research';
  await saveChatMessage({
    chatId: params.chatId,
    role: 'assistant',
    text: `## ${headingPrefix}: ${headingTopic}\n\n${interpretedNote}${synthesis}`,
    timestamp: new Date().toISOString(),
    provider: researchModel
  });
}

async function finishJobRecords(projectId?: string): Promise<void> {
  if (projectId) {
    const job = await getResearchJob().catch(() => null);
    if (job && job.projectId !== projectId) return;
  }
  await markJobFinished().catch(() => {});
  await clearResearchJob().catch(() => {});
}

function finalizeResearchRun(
  projectId: string,
  chatId: string | undefined,
  controller: AbortController,
  doneError?: string
): void {
  if (researchControllers.get(projectId) === controller) {
    researchControllers.delete(projectId);
    resetSessionIndex(projectId);
  }
  chrome.runtime.sendMessage({
    action: 'DEEP_RESEARCH_DONE',
    projectId,
    chatId,
    error: doneError === 'Cancelled' ? undefined : doneError,
    cancelled: doneError === 'Cancelled'
  }).catch(() => {});
  notifySidepanelSync();
  scheduleQueueDrain();
  handleSyncToDrive().catch(() => {});
}

async function recordResearchFailure(
  projectId: string,
  chatId: string | undefined,
  message: string,
  err: unknown
): Promise<void> {
  if (message !== 'Cancelled') console.error('[executeResearch] failure', message, (err as Error)?.stack);
  if (chatId) {
    await saveChatMessage({
      chatId, role: 'system',
      text: message === 'Cancelled' ? 'Research cancelled.' : `Deep research failed: ${message}`,
      timestamp: new Date().toISOString(), provider: 'custom'
    }).catch(() => {});
  }
  await finishJobRecords(projectId);
}

/** Run (or resume) a research job. Job checkpoint must already exist. */
export async function executeResearch(params: ResearchParams): Promise<Record<string, unknown>> {
  const { projectId, chatId, topic, effectiveTopic, mode, sourceMode = 'auto' } = params;
  const controller = new AbortController();
  researchControllers.set(projectId, controller);
  researchStartsPending.delete(projectId);

  let heartbeatInterval: ReturnType<typeof setInterval> | undefined;
  let doneError: string | undefined;

  try {
    const researchModel = (await getProviderSettings().catch(() => ({ model: '' }))).model || 'custom';
    const researchRules = await buildResearchRules(projectId, effectiveTopic);
    if (controller.signal.aborted) {
      throw (controller.signal.reason ?? new DOMException('Aborted', 'AbortError'));
    }
    const chatFn = createResearchChatFn(researchRules, controller.signal);
    const synthesisFn = createResearchSynthesisFn(projectId, researchRules, controller.signal, chatFn);

    let lastProgressAt = Date.now();
    const onProgress = (status: string) => {
      lastProgressAt = Date.now();
      crumb('research', status.slice(0, 200));
      chrome.runtime.sendMessage({ action: 'DEEP_RESEARCH_LOG', projectId, status }).catch(() => {});
      appendJobLog(status).catch(() => {});
    };
    if (effectiveTopic !== topic) onProgress(`[PLANNING] Interpreted request as: "${effectiveTopic}"`);

    heartbeatInterval = startResearchWatchdog(controller, () => lastProgressAt, Date.now(), onProgress);
    const result = await runDeepResearch(projectId, effectiveTopic, chatFn, onProgress, controller.signal, mode, synthesisFn, undefined, sourceMode);
    await persistResearchResult(params, result.synthesis, researchModel);
    await finishJobRecords(projectId);
    return { success: true, synthesis: result.synthesis, sources: result.sources };
  } catch (err: unknown) {
    const message = resolveResearchErrorMessage(err, controller);
    doneError = message;
    await recordResearchFailure(projectId, chatId, message, err);
    return { success: false, error: message };
  } finally {
    if (heartbeatInterval !== undefined) clearInterval(heartbeatInterval);
    finalizeResearchRun(projectId, chatId, controller, doneError);
  }
}

async function handleExceededResumeAttempts(job: { chatId?: string }): Promise<void> {
  const message =
    `Research stopped: the run was interrupted too many times to finish (Chrome recycles the extension's background worker roughly every 5 minutes, and this run needed more segments than that allows). Try a lower research depth, or split the topic into narrower queries.`;
  if (job.chatId) {
    await saveChatMessage({
      chatId: job.chatId, role: 'system', text: message,
      timestamp: new Date().toISOString(), provider: 'custom'
    }).catch(() => {});
  }
  await clearResearchJob();
}

async function announceResumedResearch(job: any, attemptCount: number): Promise<void> {
  const status = `[RESUME] Interrupted research detected — resuming from checkpoint (attempt ${attemptCount})…`;
  chrome.runtime.sendMessage({ action: 'DEEP_RESEARCH_LOG', projectId: job.projectId, status }).catch(() => {});
  await appendJobLog(status).catch(() => {});

  if (attemptCount === 1 && job.chatId) {
    await saveChatMessage({
      chatId: job.chatId,
      role: 'system',
      text: `↻ Resuming your earlier research on “${job.effectiveTopic || job.topic}”. Chrome restarts the extension's background worker about every 5 minutes, which interrupts long runs — Magpie picks them back up from where they stopped. If you didn't mean to continue this, press Stop in the field log.`,
      timestamp: new Date().toISOString(),
      provider: 'custom',
    }).catch(() => {});
  }
}

export async function shouldResumeJob(job: ResearchJob): Promise<boolean> {
  if (researchControllers.size > 0 || researchStartsPending.size > 0) return false;
  if (!job.active) {
    console.log('[Research Diagnostics] Job not marked active — clearing stale record');
    await clearResearchJob().catch(() => {});
    return false;
  }
  if (Date.now() - new Date(job.startedAt).getTime() > JOB_MAX_AGE_MS) {
    await clearResearchJob();
    return false;
  }
  return true;
}

let resumeChecked = false;

export async function resumePendingResearch(): Promise<void> {
  if (resumeChecked) return;
  resumeChecked = true;
  try {
    const job = await getResearchJob();
    if (!job) return;
    console.log('[Research Diagnostics] Detected pending job:', job);
    if (!await shouldResumeJob(job)) return;

    researchStartsPending.add(job.projectId);
    try {
      const attemptCount = await incrementResumeAttempts();
      if (attemptCount > 12) {
        await handleExceededResumeAttempts(job);
        return;
      }
      if (!researchStartsPending.has(job.projectId)) return;
      await announceResumedResearch(job, attemptCount);
      if (!researchStartsPending.has(job.projectId)) return;
      await executeResearch({
        projectId: job.projectId,
        chatId: job.chatId,
        topic: job.topic,
        effectiveTopic: job.effectiveTopic,
        mode: job.mode,
        sourceMode: job.sourceMode
      });
    } finally {
      researchStartsPending.delete(job.projectId);
    }
  } catch (e) {
    console.warn('Research resume failed', e);
  } finally {
    scheduleQueueDrain();
  }
}

async function cancelProjectResearch(projectId: string): Promise<void> {
  const activeController = researchControllers.get(projectId);
  const wasPending = researchStartsPending.delete(projectId);
  pendingStartControllers.get(projectId)?.abort();

  const removedCount = await removeQueuedResearchForProject(projectId);
  if (removedCount > 0) {
    chrome.runtime.sendMessage({
      action: 'DEEP_RESEARCH_LOG',
      projectId,
      status: `[QUEUE] Stopped — cleared ${removedCount} queued research run(s).`
    }).catch(() => {});
  }

  if (activeController) {
    activeController.abort();
    return;
  }

  const storedJob = await getResearchJob().catch(() => null);
  const ownsStoredJob = storedJob?.projectId === projectId;
  if (ownsStoredJob) await finishJobRecords(projectId);

  if (wasPending || ownsStoredJob || removedCount > 0) {
    chrome.runtime.sendMessage({
      action: 'DEEP_RESEARCH_DONE',
      projectId,
      chatId: ownsStoredJob ? storedJob?.chatId : undefined,
      cancelled: true
    }).catch(() => {});
    scheduleQueueDrain();
  }
}

export async function handleCancelTask(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  const chatId = request.chatId as string | undefined;
  const projectId = request.projectId as string | undefined;

  if (chatId && abortControllers.has(chatId)) {
    abortControllers.get(chatId)?.abort();
    abortControllers.delete(chatId);
  }
  if (projectId) {
    await cancelProjectResearch(projectId);
  }
  return {};
}
