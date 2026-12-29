import { searchSessionChunks, resetSessionIndex } from '../../lib/vector-store';
import { updateJob, listPages } from '../../lib/research-store';
import { recreateOffscreenSafe } from '../../lib/offscreen-client';
import { isAcademicQuery } from '../../lib/query-intent';
import { harvestReferences } from '../../lib/reference-harvest';
import { crumb } from '../../lib/crash-log';
import { computeRemainingSourceBudget } from '../../lib/research-perf';
import {
  formatOutlineSkeleton,
  formatHandoff,
  type ReflectResult,
  type ResearchOutline,
} from '../../lib/outline';
import { runAcademicAgent } from './academic-agent';
import { indexResearchDoc } from './indexing';
import { followReferences, runMcpAgent } from './mcp-and-refs';
import { reflectOnStage } from './refine-queries';
import {
  getActiveLimits,
  getActiveSourceMode,
  throwIfAborted,
  withKeepAlive,
} from './runtime-state';
import { synthesizeStageBrief } from './section-synthesis';
import { isJunkUrl, qualityBoostValue } from './sources';
import type {
  AgentLabel,
  AgentOutcome,
  LlmChatFn,
  ResearchSourceMode,
  SynthesisStreamFn,
} from './types';
import { runNewsAgent, runWebAgent } from './web-gathering';

export interface DeeperResearchOptions {
  projectId: string;
  topic: string;
  llmChatFn: LlmChatFn;
  onProgress: (status: string) => void;
  signal?: AbortSignal;
  synthesisFn?: SynthesisStreamFn;
  evaluatorFn?: LlmChatFn;
}

export interface DeepRunState {
  opts: DeeperResearchOptions;
  priorJob: any;
  rounds: number;
  resumeFromStage: number;
  subQuestions: string[];
  specPreamble: string;
  stageBriefs: string[];
  stageQueries: string[];
  handoffContext: string;
  outline: ResearchOutline | null;
  gatheredDocIds: Set<string>;
  agents: AgentOutcome[];
  labelByDoc: Map<string, AgentLabel>;
  qualityByDoc: Map<string, number>;
  gatherStartedAt: number;
}

/** Pure agent routing per stage: auto vs /academic papers-only mode. */
export function planStageAgents(
  stage: number,
  sourceMode: ResearchSourceMode,
  topicIsAcademic: boolean
): { web: boolean; academic: boolean; news: boolean; mcp: boolean } {
  if (sourceMode === 'academic') {
    return { web: false, academic: true, news: false, mcp: false };
  }
  return {
    web: true,
    academic: stage === 1 && topicIsAcademic,
    news: stage === 1,
    mcp: stage === 1,
  };
}

function recordOutcomeQuality(state: DeepRunState, outcome: AgentOutcome): void {
  outcome.sources.forEach(s =>
    state.qualityByDoc.set(s.docId, qualityBoostValue(s.tier, s.citations, s.url))
  );
}

function allocateStageBudgets(stage: number, gatheredCount: number, topic: string) {
  const limits = getActiveLimits();
  const sourceMode = getActiveSourceMode();
  const remainingRunBudget = computeRemainingSourceBudget(limits.totalSourcesCap, gatheredCount, limits.totalSourcesCap);
  const agentPlan = planStageAgents(stage, sourceMode, isAcademicQuery(topic));
  const newsCap = agentPlan.news ? Math.min(6, Math.max(0, Math.floor(remainingRunBudget * 0.15))) : 0;
  const acadCap = agentPlan.academic
    ? (agentPlan.web ? Math.floor((remainingRunBudget - newsCap) / 2) : remainingRunBudget - newsCap)
    : 0;
  const webCap = agentPlan.web ? Math.min(20, Math.max(0, remainingRunBudget - newsCap - acadCap)) : 0;
  return { agentPlan, remainingRunBudget, newsCap, acadCap, webCap };
}

function buildAcademicAgentJob(
  stage: number,
  state: DeepRunState,
  acadCap: number
): Promise<AgentOutcome> {
  const { projectId, topic, onProgress, signal, llmChatFn } = state.opts;
  const academicExtras = getActiveSourceMode() === 'academic'
    ? { queries: stage === 1 ? [topic, ...state.stageQueries] : state.stageQueries, restoreCache: stage === 1 }
    : {};
  return runAcademicAgent({
    projectId, topic, onProgress, signal, llmChatFn, maxSources: acadCap, ...academicExtras,
  });
}

function buildStageAgentJobs(
  stage: number,
  state: DeepRunState,
  budgets: ReturnType<typeof allocateStageBudgets>
): Promise<AgentOutcome>[] {
  const { projectId, topic, onProgress, signal } = state.opts;
  const jobs: Promise<AgentOutcome>[] = [];

  if (budgets.agentPlan.web && budgets.webCap > 0) {
    jobs.push(runWebAgent({
      projectId, queries: state.stageQueries, onProgress, signal, label: 'WEB',
      maxSources: budgets.webCap, topicForRanking: topic,
    }));
  }
  if (budgets.agentPlan.mcp && budgets.remainingRunBudget > 0) {
    jobs.push(runMcpAgent(projectId, topic, onProgress, signal));
  }
  if (budgets.agentPlan.news && budgets.newsCap > 0) {
    jobs.push(runNewsAgent({ projectId, topic, onProgress, signal, maxSources: budgets.newsCap }));
  }
  if (budgets.agentPlan.academic && budgets.acadCap > 0) {
    jobs.push(buildAcademicAgentJob(stage, state, budgets.acadCap));
  } else if (stage === 1 && getActiveSourceMode() === 'auto') {
    onProgress('[ACADEMIC] Skipped — topic is practical, not scholarly (web/news only)');
  }
  return jobs;
}

function mergeStageOutcomes(
  outcomes: PromiseSettledResult<AgentOutcome>[],
  state: DeepRunState
): string[] {
  const stageDocIds: string[] = [];
  for (const o of outcomes) {
    if (o.status !== 'fulfilled') {
      state.opts.onProgress(`[AGENTS] An agent failed: ${o.reason}`);
      continue;
    }
    if (o.value.label === 'MCP' && o.value.docIds.length === 0) continue;
    state.agents.push(o.value);
    recordOutcomeQuality(state, o.value);
    stageDocIds.push(...o.value.docIds);
    o.value.docIds.forEach(d => state.labelByDoc.set(d, o.value.label));
  }
  return stageDocIds;
}

export async function runStageGather(stage: number, state: DeepRunState): Promise<string[]> {
  const { onProgress, signal, topic } = state.opts;
  const stageStartedAt = Date.now();
  const budgets = allocateStageBudgets(stage, state.gatheredDocIds.size, topic);
  const stageJobs = buildStageAgentJobs(stage, state, budgets);

  const outcomes = await withKeepAlive(
    `[STAGE ${stage}/${state.rounds}] Gathering`,
    Promise.allSettled(stageJobs),
    onProgress,
    30_000
  );
  crumb('stage-timing', 'gather done', {
    stage, gatherMs: Date.now() - stageStartedAt, remainingRunBudget: budgets.remainingRunBudget,
  });
  if (signal?.aborted) throwIfAborted(signal);

  const stageDocIds = mergeStageOutcomes(outcomes, state);
  if (getActiveSourceMode() === 'academic' && stage === 1) {
    const paperCount = new Set(stageDocIds).size;
    if (paperCount < 5) {
      throw new Error(
        `Only ${paperCount} academic paper(s) found — this topic doesn't have enough academic coverage for a papers-only report. Try /deepresearch instead, which adds web and news sources.`
      );
    }
  }
  return stageDocIds;
}

export async function harvestAndFollowStageRefs(
  stage: number,
  stageDocIds: string[],
  state: DeepRunState
): Promise<void> {
  if (stageDocIds.length === 0) return;
  const { projectId, topic, onProgress, signal } = state.opts;
  const limits = getActiveLimits();
  const evidenceChunks = await withKeepAlive(
    `[STAGE ${stage}/${state.rounds}] Harvesting references`,
    searchSessionChunks(projectId, topic, 20, stageDocIds),
    onProgress,
    30_000
  );
  const seenUrls = new Set((await listPages().catch(() => [])).map(p => p.url));
  const refs = harvestReferences(evidenceChunks.map(c => c.text), { seenUrls, isJunk: isJunkUrl });
  const refRemaining = computeRemainingSourceBudget(
    limits.totalSourcesCap,
    state.gatheredDocIds.size + new Set(stageDocIds).size,
    Math.max(2, Math.floor(limits.urlsPerQuery / 3))
  );
  if (refs.length === 0 || refRemaining <= 0) return;

  const refOutcome = await withKeepAlive(
    `[STAGE ${stage}/${state.rounds}] Following references`,
    followReferences({
      projectId,
      topic,
      refs,
      budget: refRemaining,
      onProgress,
      signal,
      academicOnly: getActiveSourceMode() === 'academic',
    }),
    onProgress,
    30_000
  );
  if (refOutcome.docIds.length > 0) {
    state.agents.push(refOutcome);
    recordOutcomeQuality(state, refOutcome);
    stageDocIds.push(...refOutcome.docIds);
    refOutcome.docIds.forEach(d => state.labelByDoc.set(d, refOutcome.label));
  }
}

async function checkpointStageState(
  stage: number,
  brief: string,
  uniqueStageDocIds: string[],
  webQueries: string[],
  state: DeepRunState
): Promise<void> {
  state.stageBriefs[stage - 1] = brief;
  uniqueStageDocIds.forEach(d => state.gatheredDocIds.add(d));
  await updateJob({
    phase: webQueries.length === 0 ? 'synthesizing' : 'gathering',
    stageBriefs: state.stageBriefs,
    currentStage: stage,
    outline: state.outline ?? undefined,
    handoffContext: state.handoffContext,
    gatheredDocIds: Array.from(state.gatheredDocIds),
    webQueries,
  }).catch(() => {});
}

function buildNextStageQueries(stage: number, r: ReflectResult, state: DeepRunState): string[] {
  const limits = getActiveLimits();
  let queriesToRun = r.queries;
  if (r.handoff.contradictions && r.handoff.contradictions.length > 0) {
    state.opts.onProgress(`[STAGE ${stage}/${state.rounds}] [DYNAMIC PIVOT] Surfaced ${r.handoff.contradictions.length} contradiction(s) in source evidence. Pivoting search queries to resolve them.`);
    const contradictionQueries = r.handoff.contradictions
      .slice(0, 2)
      .map(c => `resolve contradiction: ${c.length > 80 ? c.slice(0, 77) + '...' : c}`);
    queriesToRun = [...contradictionQueries, ...queriesToRun].slice(0, limits.webQueries);
  }
  return queriesToRun.length ? queriesToRun : state.subQuestions.slice(0, limits.webQueries);
}

async function applyReflectSuccess(
  stage: number,
  uniqueStageDocIds: string[],
  brief: string,
  r: ReflectResult,
  state: DeepRunState
): Promise<boolean> {
  const { onProgress } = state.opts;
  state.outline = r.outline;
  state.handoffContext = formatHandoff(r.handoff);
  const thin = r.outline.sections.filter(s => s.status === 'empty' || s.status === 'thin').length;
  const novel = uniqueStageDocIds.filter(d => !state.gatheredDocIds.has(d)).length;
  onProgress(`[STAGE ${stage}/${state.rounds}] ✓ Outline: ${r.outline.sections.length} sections (${thin} still thin) · ${novel} new source(s) this stage`);

  const thinRatio = r.outline.sections.length > 0 ? thin / r.outline.sections.length : 1;
  const saturated = stage >= 3 && thinRatio <= 0.25 && novel === 0;
  if (thin === 0 || saturated) {
    onProgress(thin === 0
      ? `[STAGE ${stage}/${state.rounds}] [DYNAMIC STOP] All outline sections are adequate or rich. Stopping gather loop early.`
      : `[STAGE ${stage}/${state.rounds}] [DYNAMIC STOP] Saturated: ${thin}/${r.outline.sections.length} sections thin and no new sources this stage. Stopping gather loop early.`);
    await checkpointStageState(stage, brief, uniqueStageDocIds, [], state);
    return true;
  }

  if (stage < state.rounds) {
    state.stageQueries = buildNextStageQueries(stage, r, state);
    onProgress(`[STAGE ${stage}/${state.rounds}] Next stage queries: ${state.stageQueries.join(' | ')}`);
  }
  return false;
}

async function handleReflectInconclusive(
  stage: number,
  uniqueStageDocIds: string[],
  brief: string,
  state: DeepRunState
): Promise<boolean> {
  const { onProgress } = state.opts;
  state.handoffContext = brief.slice(0, 1000);
  const novel = uniqueStageDocIds.filter(d => !state.gatheredDocIds.has(d)).length;
  if (stage >= 3 && novel === 0) {
    onProgress(`[STAGE ${stage}/${state.rounds}] [DYNAMIC STOP] No outline and no new sources this stage — further stages would repeat the same queries. Stopping gather loop early.`);
    await checkpointStageState(stage, brief, uniqueStageDocIds, [], state);
    return true;
  }
  if (stage < state.rounds) {
    state.stageQueries = state.subQuestions.slice(0, getActiveLimits().webQueries);
    onProgress(`[STAGE ${stage}/${state.rounds}] Reflect inconclusive — continuing with sub-questions as queries`);
  }
  return false;
}

async function runStageBriefSynthesis(
  stage: number,
  uniqueStageDocIds: string[],
  state: DeepRunState
): Promise<string> {
  const { projectId, topic, llmChatFn, synthesisFn, onProgress, signal } = state.opts;
  onProgress(`[STAGE ${stage}/${state.rounds}] Synthesizing brief from ${uniqueStageDocIds.length} source(s)…`);
  await updateJob({ phase: 'synthesizing' }).catch(() => {});

  const handoffWithOutline = state.handoffContext + (state.outline
    ? `\n\nCURRENT REPORT OUTLINE (organize evidence toward these sections):\n${formatOutlineSkeleton(state.outline)}`
    : '');
  const brief = await synthesizeStageBrief({
    stage,
    totalStages: state.rounds,
    topic,
    subQuestions: state.subQuestions,
    stageDocIds: uniqueStageDocIds,
    projectId,
    labelByDoc: state.labelByDoc,
    llmChatFn,
    specPreamble: state.specPreamble,
    handoffContext: handoffWithOutline,
    qualityBoost: docId => state.qualityByDoc.get(docId) ?? 0,
    synthesisFn,
    onProgress,
  }).catch(err => {
    if (signal?.aborted || err?.name === 'AbortError') throw err;
    onProgress(`[STAGE ${stage}/${state.rounds}] Brief synthesis failed: ${err?.message || err}`);
    return '';
  });
  if (signal?.aborted) throwIfAborted(signal);
  return brief;
}

export async function runStageSynthesisAndReflect(
  stage: number,
  stageDocIds: string[],
  state: DeepRunState
): Promise<boolean> {
  const { projectId, topic, llmChatFn, onProgress, signal } = state.opts;
  if (signal?.aborted) throwIfAborted(signal);
  const uniqueStageDocIds = Array.from(new Set(stageDocIds));
  if (uniqueStageDocIds.length === 0) {
    onProgress(`[STAGE ${stage}/${state.rounds}] No new sources — skipping brief`);
    if (stage < state.rounds) state.stageQueries = state.subQuestions.slice(0, getActiveLimits().webQueries);
    return false;
  }

  const brief = await runStageBriefSynthesis(stage, uniqueStageDocIds, state);
  if (!brief) {
    onProgress(`[STAGE ${stage}/${state.rounds}] ⚠ No brief generated — moving on`);
    uniqueStageDocIds.forEach(d => state.gatheredDocIds.add(d));
    if (stage < state.rounds) state.stageQueries = state.subQuestions.slice(0, getActiveLimits().webQueries);
    await updateJob({
      phase: 'gathering',
      currentStage: stage,
      gatheredDocIds: Array.from(state.gatheredDocIds),
      webQueries: state.stageQueries,
    }).catch(() => {});
    return false;
  }

  const wordCount = brief.split(/\s+/).filter(Boolean).length;
  onProgress(`[STAGE ${stage}/${state.rounds}] ✓ Brief: ${wordCount} words from ${uniqueStageDocIds.length} sources`);
  onProgress(`[STAGE ${stage}/${state.rounds}] Reflecting: updating outline & planning next queries…`);

  const r = await reflectOnStage(stage, state.rounds, topic, state.subQuestions, brief, state.outline, llmChatFn, onProgress).catch(err => {
    if (signal?.aborted || err?.name === 'AbortError') throw err;
    return null;
  });
  if (signal?.aborted) throwIfAborted(signal);
  const stoppedEarly = r
    ? await applyReflectSuccess(stage, uniqueStageDocIds, brief, r, state)
    : await handleReflectInconclusive(stage, uniqueStageDocIds, brief, state);
  if (stoppedEarly) return true;

  const shortTopic = topic.length > 60 ? topic.slice(0, 57) + '…' : topic;
  await indexResearchDoc(projectId, `Stage ${stage} of ${state.rounds} — ${shortTopic}`, '', brief, 'WEB').catch(() => {});
  await checkpointStageState(stage, brief, uniqueStageDocIds, state.stageQueries, state);
  return false;
}

export async function reclaimStageMemory(stage: number, state: DeepRunState): Promise<void> {
  state.opts.onProgress(`[STAGE ${stage}/${state.rounds}] Reclaiming memory before next stage…`);
  crumb('research', 'stage end', {
    stage,
    sources: state.agents.reduce((n, a) => n + a.sources.length, 0),
    briefWords: (state.stageBriefs[stage - 1] || '').split(/\s+/).filter(Boolean).length,
  });
  resetSessionIndex(state.opts.projectId);
  await recreateOffscreenSafe().catch(() => {});
}
