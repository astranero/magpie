import { searchSessionChunks } from '../lib/vector-store';
import { getJob, updateJob } from '../lib/research-store';
import { recreateOffscreenSafe } from '../lib/offscreen-client';
import {
  getResearchLimits,
  getResearchDepth,
  getSourceQuality,
  getAcademicDepth,
  getReportLengthSpec,
  RESEARCH_LIMITS,
} from '../lib/research-limits';
import { runAcademicAgent } from './research/academic-agent';
import { runDeeperResearch } from './research/deeper-research';
import { evaluateAndRefine } from './research/evaluation';
import { docTitleMap, saveSynthesisReport } from './research/indexing';
import {
  CONTRADICTIONS_SECTION_RULE,
  DATA_TRAILER,
  EPISTEMIC_RULES,
  PRESCRIPTIVE_GUIDANCE,
  REPORT_VOICE,
  RESEARCH_CITATION_RULES,
  RESEARCH_LANGUAGE_RULE,
} from './research/prompts';
import { generateSearchQueries } from './research/refine-queries';
import {
  getActiveLimits,
  setActiveAcademicDepth,
  setActiveLimits,
  setActiveQuality,
  setActiveSourceMode,
  throwIfAborted,
  withKeepAlive,
} from './research/runtime-state';
import { buildAnchoredContext, dedupeSourceRecords, renderSourceEntry } from './research/sources';
import type { AgentOutcome, LlmChatFn, ResearchSourceMode, SynthesisStreamFn } from './research/types';
import { runWebAgent } from './research/web-gathering';

// ── Re-export all public types, constants, and helpers intact ────────────────
export type {
  ResearchSourceMode,
  SourceTier,
  SourceRecord,
  SynthesisStreamFn,
  EvalDimensions,
  EvaluationResult,
} from './research/types';

export {
  RESEARCH_LANGUAGE_RULE,
  stripModelBibliography,
  stripLeadingTitle,
  stripStageBriefPseudoCitations,
  normalizeSection,
} from './research/prompts';

export {
  buildAnchoredContext,
  sourceTier,
  qualityBoostValue,
  isRetractedTitle,
  canonicalSourceKey,
  dedupeSourceRecords,
  linkifyReportCitations,
  looksLikePdfUrl,
  isJunkUrl,
  buildSourcesDocMarkdown,
  assembleReportBody,
} from './research/sources';

export { extractSearchUrls } from './research/fetch-utils';
export { scrapeUrl, gatherWebSnippets } from './research/web-gathering';
export { generateSearchQueries, generateSubQuestions, reflectOnStage } from './research/refine-queries';
export { weightedEvalScore, formatEvaluationBlock } from './research/evaluation';
export { buildCleanedPdfDoc } from './research/pdf-quality';
export { planStageAgents } from './research/deeper-research';

// ── Quick & Deep research entry point ────────────────────────────────────────

async function configureRunSettings(
  mode: 'quick' | 'deep',
  sourceMode: ResearchSourceMode,
  onProgress: (status: string) => void
): Promise<boolean> {
  const limits = await getResearchLimits();
  const quality = sourceMode === 'academic' ? 'high' : await getSourceQuality();
  const academicDepth = await getAcademicDepth();
  setActiveLimits(limits);
  setActiveQuality(quality);
  setActiveAcademicDepth(academicDepth);
  setActiveSourceMode(sourceMode);

  await recreateOffscreenSafe().catch(() => {});

  const depth = await getResearchDepth();
  const runsDeep = mode === 'deep' || sourceMode === 'academic';
  if (runsDeep && depth === 'standard') {
    setActiveLimits(RESEARCH_LIMITS.deep);
    onProgress(`[PLANNING] Deep run — deep limits (${RESEARCH_LIMITS.deep.urlsPerQuery} URLs/query, ${RESEARCH_LIMITS.deep.webQueries} queries, up to ${RESEARCH_LIMITS.deep.rounds} adaptive stages — stops early when coverage is complete)`);
  } else if (runsDeep && depth !== 'standard') {
    onProgress(`[PLANNING] Research depth: ${depth} (up to ${getActiveLimits().rounds} adaptive stages)`);
  } else if (depth !== 'standard') {
    onProgress(`[PLANNING] Quick run — single-pass synthesis (depth setting: ${depth})`);
  }
  if (sourceMode === 'academic') {
    onProgress('[PLANNING] Academic mode: papers only (Semantic Scholar · OpenAlex · PubMed · CrossRef · arXiv · HuggingFace) — no web or news agents');
  }
  if (quality === 'high') onProgress('[PLANNING] Source quality: high-authority only');
  onProgress(academicDepth === 'abstract' ? '[PLANNING] Academic papers: abstracts only' : '[PLANNING] Academic papers: full text');
  return runsDeep;
}

async function resolveQuickQueries(
  topic: string,
  llmChatFn: LlmChatFn,
  onProgress: (status: string) => void,
  signal?: AbortSignal
): Promise<string[]> {
  throwIfAborted(signal);
  const priorJob = await getJob().catch(() => null);
  throwIfAborted(signal);
  let queries: string[];
  if (priorJob?.webQueries?.length) {
    queries = priorJob.webQueries;
    onProgress(`[PLANNING] Resuming with ${queries.length} checkpointed queries`);
  } else {
    onProgress(`[PLANNING] Generating sub-queries for topic: "${topic}"`);
    queries = await generateSearchQueries(topic, llmChatFn);
    throwIfAborted(signal);
    onProgress(`[PLANNING] Generated ${queries.length} queries: ${queries.join(', ')}`);
  }
  await updateJob({ phase: 'gathering', webQueries: queries }).catch(() => {});
  return queries;
}

function isAbortLikeError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  const e = err as { name?: string; message?: string } | null | undefined;
  return e?.name === 'AbortError' || e?.message === 'AbortError';
}

async function gatherQuickSources(opts: {
  projectId: string;
  topic: string;
  queries: string[];
  llmChatFn: LlmChatFn;
  onProgress: (status: string) => void;
  signal?: AbortSignal;
}): Promise<AgentOutcome> {
  throwIfAborted(opts.signal);
  const agent = await runWebAgent({
    projectId: opts.projectId,
    queries: opts.queries,
    onProgress: opts.onProgress,
    signal: opts.signal,
    label: 'WEB',
  });
  throwIfAborted(opts.signal);
  if (agent.docIds.length === 0) {
    opts.onProgress('[WEB] Nothing usable from web search — falling back to academic sources…');
    try {
      const academic = await runAcademicAgent({
        projectId: opts.projectId,
        topic: opts.topic,
        onProgress: opts.onProgress,
        signal: opts.signal,
        llmChatFn: opts.llmChatFn,
      });
      agent.docIds.push(...academic.docIds);
      agent.sources.push(...academic.sources);
    } catch (e: unknown) {
      if (isAbortLikeError(e, opts.signal)) {
        throwIfAborted(opts.signal);
        throw e;
      }
      const msg = e instanceof Error ? e.message : String(e);
      opts.onProgress(`[ACADEMIC] Fallback failed too (${msg})`);
    }
  }
  throwIfAborted(opts.signal);
  if (agent.docIds.length === 0) {
    const hint = 'Web search returned no results — DuckDuckGo commonly blocks keyless scraping. Add a search API key (Tavily/Brave/Serper) in Config → Research APIs for reliable discovery.';
    opts.onProgress(`[ERROR] ${hint}`);
    throw new Error(hint);
  }
  return agent;
}

function buildQuickReportPrompt(topic: string, quickWords: string): string {
  return `You are a research analyst. Using ONLY the excerpts below, write a comprehensive, well-structured markdown report on: "${topic}". Never ask for more context — work with what is provided.

STRUCTURE:
- Do NOT start with an H1 title (the document already has one). Open with a 1-paragraph executive overview (no "Abstract:" label).
- 3-6 sections with descriptive, topic-specific headings (never "Introduction" / "Section 1" / "Discussion").
- Use markdown tables wherever the evidence contains comparable or quantitative data — but NEVER for code (code in cells corrupts the table; use labelled fenced blocks instead).
- ${CONTRADICTIONS_SECTION_RULE}
- Close with a decisive **Verdict** or **Recommendation** paragraph.

LENGTH: target ${quickWords} words — a range to land INSIDE, not a floor. Hit it by preserving the excerpts' SPECIFIC findings, numbers, and named examples; if you are over, cut restatement rather than evidence.

${PRESCRIPTIVE_GUIDANCE}
${REPORT_VOICE}
${EPISTEMIC_RULES}
${RESEARCH_LANGUAGE_RULE}
${RESEARCH_CITATION_RULES}`;
}

async function synthesizeQuickReport(opts: {
  projectId: string;
  topic: string;
  agent: AgentOutcome;
  llmChatFn: LlmChatFn;
  synthesisFn?: SynthesisStreamFn;
  evaluatorFn?: LlmChatFn;
  onProgress: (status: string) => void;
  signal?: AbortSignal;
}): Promise<string> {
  throwIfAborted(opts.signal);
  opts.onProgress(`[SYNTHESIZING] Scanning ${opts.agent.docIds.length} captured documents for relevant findings...`);
  const relevantChunks = await searchSessionChunks(
    opts.projectId,
    opts.topic,
    getActiveLimits().quickChunks,
    opts.agent.docIds,
    { hyde: true, llmChatFn: opts.llmChatFn }
  );
  throwIfAborted(opts.signal);
  const titleMap = await docTitleMap(opts.projectId);
  throwIfAborted(opts.signal);
  const contextText = buildAnchoredContext(relevantChunks, titleMap).trim();
  if (contextText.length < 100) {
    opts.onProgress('[ERROR] Extracted pages had no readable content to synthesize.');
    throw new Error(
      `Found ${opts.agent.sources.length} source(s) but could not extract readable text from them. ` +
      `Try a different topic or check your connection.`
    );
  }

  throwIfAborted(opts.signal);
  opts.onProgress('[SYNTHESIZING] Drafting final comprehensive report...');
  await updateJob({ phase: 'synthesizing' }).catch(() => {});

  const lengthSpec = await getReportLengthSpec();
  throwIfAborted(opts.signal);
  const sysPrompt = buildQuickReportPrompt(opts.topic, lengthSpec.quick);
  const rawSynthesis = await withKeepAlive(
    '[SYNTHESIZING] Drafting comprehensive report',
    (opts.synthesisFn ?? opts.llmChatFn)(sysPrompt, `SOURCE EXCERPTS:\n\n${contextText}${DATA_TRAILER}`),
    opts.onProgress,
    30_000
  );

  throwIfAborted(opts.signal);
  const refined = await evaluateAndRefine({
    topic: opts.topic,
    synthesis: rawSynthesis,
    sourceContext: contextText,
    llmChatFn: opts.llmChatFn,
    evaluatorFn: opts.evaluatorFn ?? opts.llmChatFn,
    onProgress: opts.onProgress,
    signal: opts.signal,
  });
  throwIfAborted(opts.signal);
  return refined;
}

export async function runDeepResearch(
  projectId: string,
  topic: string,
  llmChatFn: (sys: string, user: string) => Promise<string>,
  onProgress: (status: string) => void,
  signal?: AbortSignal,
  mode: 'quick' | 'deep' = 'quick',
  synthesisFn?: SynthesisStreamFn,
  evaluatorFn?: (sys: string, user: string) => Promise<string>,
  sourceMode: ResearchSourceMode = 'auto'
): Promise<{ synthesis: string; sources: string[] }> {
  const runsDeep = await configureRunSettings(mode, sourceMode, onProgress);
  throwIfAborted(signal);
  if (runsDeep) {
    return runDeeperResearch({ projectId, topic, llmChatFn, onProgress, signal, synthesisFn, evaluatorFn });
  }

  const queries = await resolveQuickQueries(topic, llmChatFn, onProgress, signal);
  const agent = await gatherQuickSources({ projectId, topic, queries, llmChatFn, onProgress, signal });
  const synthesis = await synthesizeQuickReport({
    projectId, topic, agent, llmChatFn, synthesisFn, evaluatorFn, onProgress, signal,
  });

  throwIfAborted(signal);
  await saveSynthesisReport(projectId, topic, synthesis, agent.sources, 'quick');
  onProgress('[DONE] Research complete.');
  return { synthesis, sources: dedupeSourceRecords(agent.sources).map(renderSourceEntry) };
}
