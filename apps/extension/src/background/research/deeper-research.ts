import { getDocument, type StoredDocument } from '../../lib/db';
import { contentHasTag } from '../../lib/frontmatter';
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
import { dedupeSourceRecords, qualityBoostValue, renderSourceEntry, sourceTier } from './sources';
import { GATHER_WALL_BUDGET_MS, type AgentLabel, type SourceRecord } from './types';

export { planStageAgents, type DeeperResearchOptions };

function shouldSkipGatherOnResume(priorJob: any): boolean {
  const hasSubQuestions = Boolean(priorJob?.subQuestions?.length);
  const stoppedEarly = hasSubQuestions && Array.isArray(priorJob?.webQueries) && priorJob.webQueries.length === 0;
  const hasSynthesisEvidence =
    (priorJob?.stageBriefs?.filter(Boolean).length ?? 0) > 0
    || (priorJob?.gatheredDocIds?.length ?? 0) > 0
    || Boolean(priorJob?.sectionDrafts && Object.keys(priorJob.sectionDrafts).length > 0);
  return stoppedEarly || (priorJob?.phase === 'synthesizing' && hasSynthesisEvidence);
}

async function initializeDeepPlan(opts: DeeperResearchOptions): Promise<{
  priorJob: any;
  subQuestions: string[];
  webQueries: string[];
  researchSpec: string;
  skipGather: boolean;
}> {
  const priorJob = await getJob().catch(() => null);
  const priorSubQuestions = priorJob?.subQuestions;
  const priorWebQueries = priorJob?.webQueries;
  const hasSubQuestions = Boolean(priorSubQuestions?.length);
  const skipGather = shouldSkipGatherOnResume(priorJob);
  let subQuestions: string[];
  let webQueries: string[];

  if (priorSubQuestions && priorSubQuestions.length > 0) {
    subQuestions = priorSubQuestions;
    webQueries = Array.isArray(priorWebQueries)
      ? priorWebQueries
      : (skipGather ? [] : await generateSearchQueries(opts.topic, opts.llmChatFn));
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

  if (!hasSubQuestions) {
    subQuestions = applySpecPriorityOrder(subQuestions, researchSpec);
  }

  const nextPhase = skipGather ? 'synthesizing' : 'gathering';
  await updateJob({ phase: nextPhase, subQuestions, webQueries, researchSpec }).catch(() => {});
  return { priorJob, subQuestions, webQueries, researchSpec, skipGather };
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

async function trySectionedSynthesis(
  state: DeepRunState,
  completedBriefs: string[],
  allDocIdsForSynthesis: string[],
  qualityBoost: (docId: string) => number
): Promise<string | null> {
  if (completedBriefs.length === 0 || !state.outline) return null;
  const { projectId, topic, llmChatFn, synthesisFn, onProgress, signal } = state.opts;
  onProgress(`[SYNTHESIZING] Writing ${state.outline.sections.length}-section report from the outline…`);
  return synthesizeSectionedPaper({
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
    if (signal?.aborted) throwIfAborted(signal);
    if (err?.name === 'AbortError') throw err;
    crumb('synth', 'sectioned threw → single merge', { err: String(err?.message || err) });
    return null;
  });
}

async function selectAndRunFinalSynthesis(
  state: DeepRunState,
  completedBriefs: string[],
  allDocIdsForSynthesis: string[],
  allSources: ReturnType<typeof dedupeSourceRecords>
): Promise<{ synthesis: string; revisionContext: string; salvaged: boolean }> {
  const { projectId, topic, llmChatFn, synthesisFn, onProgress, signal } = state.opts;
  const qualityBoost = (docId: string) => state.qualityByDoc.get(docId) ?? 0;

  const sectioned = await trySectionedSynthesis(state, completedBriefs, allDocIdsForSynthesis, qualityBoost);
  const salvaged = Boolean(sectioned?.startsWith('> ⚠ **Incomplete report**'));

  let synthesis: string;
  let revisionContext = '';
  if (sectioned) {
    synthesis = sectioned;
  } else if (completedBriefs.length > 0) {
    onProgress(`[SYNTHESIZING] Merging ${completedBriefs.length} stage brief(s) into final paper…`);
    synthesis = await synthesizeFinalPaper({
      topic, subQuestions: state.subQuestions, stageBriefs: completedBriefs, llmChatFn, synthesisFn, onProgress,
    });
    if (signal?.aborted) throwIfAborted(signal);
  } else {
    const direct = await synthesizeDirectFallback({
      projectId, topic, subQuestions: state.subQuestions, docIds: allDocIdsForSynthesis,
      allSources, labelByDoc: state.labelByDoc, qualityBoost, llmChatFn, synthesisFn, onProgress, signal,
    });
    if (signal?.aborted) throwIfAborted(signal);
    synthesis = direct.synthesis;
    revisionContext = direct.revisionContext;
  }

  if (completedBriefs.length > 0) {
    const outlinePrefix = state.outline ? `REPORT OUTLINE:\n${formatOutlineSkeleton(state.outline)}\n\n` : '';
    revisionContext = outlinePrefix + completedBriefs.map((b, i) => `## Stage ${i + 1} Research Brief\n\n${b}`).join('\n\n---\n\n');
  }
  return { synthesis, revisionContext, salvaged };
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

function logSourceMix(sources: SourceRecord[], onProgress: (s: string) => void): void {
  const mixSummary = sources.reduce((acc: Record<string, number>, s) => {
    acc[s.label] = (acc[s.label] || 0) + 1;
    return acc;
  }, {});
  const mixStr = Object.entries(mixSummary).map(([l, n]) => `${l} ${n}`).join(' · ');
  onProgress(`[AGENTS] Source mix — ${mixStr}`);
}

function inferAgentLabel(doc: StoredDocument): AgentLabel {
  if (contentHasTag(doc.content, 'academic') || doc.bibtex) return 'ACADEMIC';
  if (contentHasTag(doc.content, 'news')) return 'NEWS';
  if (contentHasTag(doc.content, 'mcp')) return 'MCP';
  return 'WEB';
}

function parseDocCitations(content: string): number | undefined {
  const m = /^\*\*Citations:\*\*\s*(\d+)/m.exec(content || '');
  return m ? Number(m[1]) : undefined;
}

function documentToSourceRecord(doc: StoredDocument): SourceRecord {
  const url = doc.url || '';
  const label = inferAgentLabel(doc);
  const citations = label === 'ACADEMIC' ? parseDocCitations(doc.content) : undefined;
  return {
    url,
    title: doc.title || url || 'Untitled',
    label,
    docId: doc.id,
    tier: label === 'MCP' ? 'standard' : sourceTier(url, citations),
    ...(citations !== undefined ? { citations } : {}),
  };
}

async function reconstructPriorSources(
  gatheredDocIds: Set<string>,
  liveSources: SourceRecord[]
): Promise<SourceRecord[]> {
  const liveDocIds = new Set(liveSources.map(s => s.docId).filter(Boolean));
  const missingIds = Array.from(gatheredDocIds).filter(id => id && !liveDocIds.has(id));
  if (missingIds.length === 0) return [];
  const docs = await Promise.all(missingIds.map(id => getDocument(id).catch(() => undefined)));
  return docs
    .filter((d): d is StoredDocument => Boolean(d && d.url))
    .map(documentToSourceRecord);
}

function applyRestoredSourceMetadata(state: DeepRunState, restoredSources: SourceRecord[]): void {
  for (const s of restoredSources) {
    if (!state.labelByDoc.has(s.docId)) state.labelByDoc.set(s.docId, s.label);
    if (!state.qualityByDoc.has(s.docId)) {
      state.qualityByDoc.set(s.docId, qualityBoostValue(s.tier, s.citations, s.url));
    }
  }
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
  if (!plan.skipGather && await runGatherStagesLoop(state)) return { synthesis: '', sources: [] };

  const allDocIds = state.agents.flatMap(a => a.docIds);
  const allDocIdsForSynthesis = Array.from(new Set([...state.gatheredDocIds, ...allDocIds]));
  const liveSources = state.agents.flatMap(a => a.sources);
  const restoredSources = await reconstructPriorSources(state.gatheredDocIds, liveSources);
  applyRestoredSourceMetadata(state, restoredSources);
  const allSources = dedupeSourceRecords([...restoredSources, ...liveSources]);
  const completedBriefs = state.stageBriefs.filter(Boolean);
  if (completedBriefs.length === 0 && allDocIdsForSynthesis.length === 0) {
    throw new Error('No agent could gather any sources.');
  }

  logSourceMix(allSources, opts.onProgress);
  await updateJob({ phase: 'synthesizing' }).catch(() => {});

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
      signal: opts.signal,
    });
  }
  if (!finalSynth.salvaged) throwIfAborted(opts.signal);
  synthesis = stripStageBriefPseudoCitations(synthesis);

  await saveSynthesisReport(opts.projectId, opts.topic, synthesis, allSources, 'deep');
  opts.onProgress(`[DONE] ${completedBriefs.length} stage briefs → final paper — ${allSources.length} sources total.`);
  return { synthesis, sources: allSources.map(renderSourceEntry) };
}
