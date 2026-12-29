import { getJob, updateJob } from '../../lib/research-store';
import { crumb } from '../../lib/crash-log';
import { formatOutlineSkeleton } from '../../lib/outline';
import {
  harvestAndFollowStageRefs,
  planStageAgents,
  reclaimStageMemory,
  runStageGather,
  runStageSynthesisAndReflect,
  type DeeperResearchOptions,
  type DeepRunState,
} from './deeper-stage';
import { evaluateAndRefine } from './evaluation';
import { saveSynthesisReport } from './indexing';
import { stripStageBriefPseudoCitations } from './prompts';
import {
  applySpecPriorityOrder,
  formatSpecPreamble,
  generateResearchSpec,
  generateSearchQueries,
  generateSubQuestions,
} from './refine-queries';
import {
  getActiveLimits,
  getActiveSourceMode,
  guardHeapOrReload,
  throwIfAborted,
} from './runtime-state';
import {
  synthesizeDirectFallback,
  synthesizeFinalPaper,
  synthesizeSectionedPaper,
} from './section-synthesis';
import { dedupeSourceRecords, renderSourceEntry } from './sources';
import { GATHER_WALL_BUDGET_MS, type AgentLabel, type AgentOutcome } from './types';

export { planStageAgents, type DeeperResearchOptions };

async function initializeDeepPlan(opts: DeeperResearchOptions): Promise<{
  priorJob: any;
  subQuestions: string[];
  webQueries: string[];
  researchSpec: string;
}> {
  const priorJob = await getJob().catch(() => null);
  let subQuestions: string[];
  let webQueries: string[];

  if (priorJob?.subQuestions?.length && priorJob?.webQueries?.length) {
    subQuestions = priorJob.subQuestions;
    webQueries = priorJob.webQueries;
    opts.onProgress(`[PLANNING] Resuming checkpointed plan (${subQuestions.length} sub-questions)`);
  } else {
    opts.onProgress(`[PLANNING] Decomposing "${opts.topic}" into research sub-questions…`);
    subQuestions = await generateSubQuestions(opts.topic, opts.llmChatFn);
    opts.onProgress(`[PLANNING] ${subQuestions.length} sub-questions: ${subQuestions.join(' | ')}`);
    webQueries = await generateSearchQueries(opts.topic, opts.llmChatFn);
  }

  let researchSpec = priorJob?.researchSpec ?? '';
  if (!researchSpec) {
    opts.onProgress('[PLANNING] Generating research specification…');
    researchSpec = await generateResearchSpec(opts.topic, subQuestions, opts.llmChatFn, opts.onProgress).catch(() => '');
    if (researchSpec) {
      opts.onProgress('[PLANNING] ✓ Research spec locked in — scope and success criteria defined');
    }
  }

  if (!priorJob?.subQuestions?.length) {
    subQuestions = applySpecPriorityOrder(subQuestions, researchSpec);
  }

  await updateJob({ phase: 'gathering', subQuestions, webQueries, researchSpec }).catch(() => {});
  return { priorJob, subQuestions, webQueries, researchSpec };
}

function isGatherBudgetExhausted(stage: number, state: DeepRunState): boolean {
  const gatherElapsed = Date.now() - state.gatherStartedAt;
  if (stage <= 1 || gatherElapsed <= GATHER_WALL_BUDGET_MS) return false;
  const elapsedMin = Math.round(gatherElapsed / 60000);
  state.opts.onProgress(`[STAGE ${stage}/${state.rounds}] [TIME BUDGET] ${elapsedMin} min spent gathering — stopping here and writing the report from ${state.gatheredDocIds.size} source(s).`);
  crumb('research', 'gather budget exhausted', { stage, elapsedMin });
  return true;
}

async function runSingleStageIteration(stage: number, state: DeepRunState): Promise<'continue' | 'break' | 'reloaded'> {
  const { onProgress, signal } = state.opts;
  if (signal?.aborted) throwIfAborted(signal);
  if (stage < state.resumeFromStage) {
    onProgress(`[STAGE ${stage}/${state.rounds}] Skipping (already completed before restart)`);
    return 'continue';
  }
  if (await guardHeapOrReload(stage, state.rounds, onProgress)) return 'reloaded';
  if (isGatherBudgetExhausted(stage, state)) return 'break';

  onProgress(`[STAGE ${stage}/${state.rounds}] Gathering: ${state.stageQueries.length} quer${state.stageQueries.length === 1 ? 'y' : 'ies'}…`);
  const stageDocIds = await runStageGather(stage, state);
  await harvestAndFollowStageRefs(stage, stageDocIds, state);
  if (signal?.aborted) throwIfAborted(signal);

  const stoppedEarly = await runStageSynthesisAndReflect(stage, stageDocIds, state);
  if (stoppedEarly || stage === state.rounds) return 'break';
  await reclaimStageMemory(stage, state);
  return 'continue';
}

async function runGatherStagesLoop(state: DeepRunState): Promise<boolean> {
  for (let stage = 1; stage <= state.rounds; stage++) {
    const step = await runSingleStageIteration(stage, state);
    if (step === 'reloaded') return true;
    if (step === 'break') break;
  }
  return false;
}

async function selectAndRunFinalSynthesis(
  state: DeepRunState,
  completedBriefs: string[],
  allDocIdsForSynthesis: string[],
  allSources: ReturnType<typeof dedupeSourceRecords>
): Promise<{ synthesis: string; revisionContext: string }> {
  const { projectId, topic, llmChatFn, synthesisFn, onProgress, signal } = state.opts;
  const qualityBoost = (docId: string) => state.qualityByDoc.get(docId) ?? 0;

  let sectioned: string | null = null;
  if (completedBriefs.length > 0 && state.outline) {
    onProgress(`[SYNTHESIZING] Writing ${state.outline.sections.length}-section report from the outline…`);
    sectioned = await synthesizeSectionedPaper({
      projectId,
      topic,
      outline: state.outline,
      stageBriefs: completedBriefs,
      allDocIds: allDocIdsForSynthesis,
      handoffContext: state.handoffContext,
      qualityBoost,
      priorDrafts: state.priorJob?.sectionDrafts ?? {},
      llmChatFn,
      synthesisFn,
      onProgress,
      signal,
    }).catch(err => {
      crumb('synth', 'sectioned threw → single merge', { err: String(err?.message || err) });
      return null;
    });
  }

  let synthesis: string;
  let revisionContext = '';
  if (sectioned) {
    synthesis = sectioned;
  } else if (completedBriefs.length > 0) {
    onProgress(`[SYNTHESIZING] Merging ${completedBriefs.length} stage brief(s) into final paper…`);
    synthesis = await synthesizeFinalPaper({
      topic, subQuestions: state.subQuestions, stageBriefs: completedBriefs, llmChatFn, synthesisFn, onProgress,
    });
  } else {
    const direct = await synthesizeDirectFallback({
      projectId, topic, subQuestions: state.subQuestions, docIds: allDocIdsForSynthesis,
      allSources, labelByDoc: state.labelByDoc, qualityBoost, llmChatFn, synthesisFn, onProgress, signal,
    });
    synthesis = direct.synthesis;
    revisionContext = direct.revisionContext;
  }

  if (completedBriefs.length > 0) {
    revisionContext = (state.outline ? `REPORT OUTLINE:\n${formatOutlineSkeleton(state.outline)}\n\n` : '')
      + completedBriefs.map((b, i) => `## Stage ${i + 1} Research Brief\n\n${b}`).join('\n\n---\n\n');
  }
  return { synthesis, revisionContext };
}

function createDeepRunState(
  opts: DeeperResearchOptions,
  plan: { priorJob: any; subQuestions: string[]; webQueries: string[]; researchSpec: string }
): DeepRunState {
  const limits = getActiveLimits();
  return {
    opts,
    priorJob: plan.priorJob,
    rounds: Math.max(1, limits.rounds),
    resumeFromStage: (plan.priorJob?.currentStage ?? 0) + 1,
    subQuestions: plan.subQuestions,
    specPreamble: formatSpecPreamble(plan.researchSpec),
    stageBriefs: plan.priorJob?.stageBriefs ?? [],
    stageQueries: plan.webQueries.slice(0, limits.webQueries),
    handoffContext: plan.priorJob?.handoffContext ?? '',
    outline: plan.priorJob?.outline ?? null,
    gatheredDocIds: new Set<string>(plan.priorJob?.gatheredDocIds ?? []),
    agents: [],
    labelByDoc: new Map<string, AgentLabel>(),
    qualityByDoc: new Map<string, number>(),
    gatherStartedAt: Date.now(),
  };
}

function logSourceMix(agents: AgentOutcome[], onProgress: (s: string) => void): void {
  const mixSummary = agents.reduce((acc: Record<string, number>, a) => {
    acc[a.label] = (acc[a.label] || 0) + a.sources.length;
    return acc;
  }, {});
  const mixStr = Object.entries(mixSummary).map(([l, n]) => `${l} ${n}`).join(' · ');
  onProgress(`[AGENTS] Source mix — ${mixStr}`);
}

const ACADEMIC_CORPUS_NOTE =
  'CORPUS NOTE: this run was papers-only BY DESIGN (/academic — Semantic Scholar, CrossRef, arXiv, HuggingFace). ' +
  'Do NOT penalize the absence of web, news, industry, or market sources; judge coverage against the academic literature only.';

/** Staged multi-agent deep research orchestrator (plan → gather/reflect → synthesize → evaluate). */
export async function runDeeperResearch(
  opts: DeeperResearchOptions
): Promise<{ synthesis: string; sources: string[] }> {
  const plan = await initializeDeepPlan(opts);
  const state = createDeepRunState(opts, plan);
  if (await runGatherStagesLoop(state)) return { synthesis: '', sources: [] };

  const allDocIds = state.agents.flatMap(a => a.docIds);
  const allSources = dedupeSourceRecords(state.agents.flatMap(a => a.sources));
  const completedBriefs = state.stageBriefs.filter(Boolean);
  if (completedBriefs.length === 0 && allDocIds.length === 0) {
    throw new Error('No agent could gather any sources.');
  }

  logSourceMix(state.agents, opts.onProgress);
  await updateJob({ phase: 'synthesizing' }).catch(() => {});

  const allDocIdsForSynthesis = allDocIds.length > 0 ? Array.from(new Set(allDocIds)) : Array.from(state.gatheredDocIds);
  crumb('research', 'synthesis phase', {
    briefs: completedBriefs.length, ofStages: state.rounds, docs: allDocIdsForSynthesis.length,
    outlineSections: state.outline?.sections.length ?? 0,
  });

  const finalSynth = await selectAndRunFinalSynthesis(state, completedBriefs, allDocIdsForSynthesis, allSources);
  let synthesis = finalSynth.synthesis;
  if (!opts.signal?.aborted) {
    synthesis = await evaluateAndRefine({
      topic: opts.topic,
      synthesis,
      sourceContext: finalSynth.revisionContext,
      llmChatFn: opts.llmChatFn,
      evaluatorFn: opts.evaluatorFn ?? opts.llmChatFn,
      onProgress: opts.onProgress,
      corpusHint: getActiveSourceMode() === 'academic' ? ACADEMIC_CORPUS_NOTE : undefined,
    });
  }
  synthesis = stripStageBriefPseudoCitations(synthesis);

  await saveSynthesisReport(opts.projectId, opts.topic, synthesis, allSources, 'deep');
  opts.onProgress(`[DONE] ${completedBriefs.length} stage briefs → final paper — ${allSources.length} sources total.`);
  return { synthesis, sources: allSources.map(renderSourceEntry) };
}
