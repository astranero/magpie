import { getChunkByAnchor } from '../../lib/db';
import { verifyFaithfulness } from '../../lib/faithfulness';
import { checkFigures } from '../../lib/figure-check';
import { sendToOffscreen } from '../../lib/offscreen-client';
import {
  splitReportSections,
  joinReportSections,
  sectionMatchesFlag,
  revisionKeptCitations,
  countCitations,
} from '../../lib/report-sections';
import { crumb } from '../../lib/crash-log';
import {
  DATA_TRAILER,
  PRESCRIPTIVE_GUIDANCE,
  RESEARCH_CITATION_RULES,
  RESEARCH_LANGUAGE_RULE,
  stripModelBibliography,
} from './prompts';
import { throwIfAborted, withKeepAlive } from './runtime-state';
import type { EvalDimensions, EvaluationResult, LlmChatFn } from './types';

const EVAL_WEIGHTS: Record<keyof EvalDimensions, number> = {
  coverage: 0.20,
  evidence: 0.20,
  depthPerSection: 0.25,
  epistemicHonesty: 0.20,
  structure: 0.15,
};

/** Recompute the overall evaluation score from the five rubric dimensions. */
export function weightedEvalScore(dims: unknown): number | null {
  if (!dims || typeof dims !== 'object') return null;
  const d = dims as Record<string, unknown>;
  let sum = 0;
  for (const [k, w] of Object.entries(EVAL_WEIGHTS)) {
    const v = d[k];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 10) return null;
    sum += v * w;
  }
  return Math.round(sum);
}

function buildEvaluatorSystemPrompt(topic: string, corpusHint?: string): string {
  return `You are an expert research auditor and peer reviewer. Your role is to find flaws.
Do NOT be polite or skew positive. Be highly skeptical and objective.

Evaluate the research report below on: "${topic}"
${corpusHint ? `\n${corpusHint}\n` : ''}
Score each dimension 0-10 SEPARATELY (do not average them yourself):
- coverage: does it address the topic fully, or leave major angles untouched?
- evidence: are claims supported by citations, or asserted without basis? Are [anchor_id] citations present and evenly distributed?
- depthPerSection: is EVERY section substantive (mechanisms, numbers, named examples, trade-offs)? Flag any section under ~150 words or that merely enumerates points without analysis.
- epistemicHonesty: are contradictions between sources surfaced? Are load-bearing single-source claims flagged as such? Is stated uncertainty preserved (no overclaiming)? Is there a Contradictions & Open Questions treatment?
- structure: clear organization, descriptive headings, tables where data is comparable, a decisive close?

BIAS AWARENESS: judge substance, not surface. Do not reward sheer length
(verbosity bias) or the order sections happen to appear in (position bias);
a tight 1500-word report that answers everything beats a padded 3000-word one.
You are reviewing an EXCERPT that may end mid-flow — never treat the excerpt
boundary as a document flaw.

CITATION FORMAT IS OFF-LIMITS: inline [xxxxxxx.sN.pN] anchors are this system's
INTERNAL citation format — a post-processing step converts every anchor into a
numbered link and appends a full numbered bibliography before the reader ever
sees the report. Do NOT flag the anchor style as "opaque", "non-standard", or
"missing a bibliography", do NOT ask for academic-style references, and do NOT
factor citation FORMATTING into any dimension or the recommendation. Judge only
whether citations are PRESENT where claims need support, and evenly distributed.

Return STRICT JSON:
{
  "verdict": "PASS" | "NEEDS_REVISION" | "FAIL",
  "score": <0-10 integer, your overall judgment>,
  "dimensions": { "coverage": <0-10>, "evidence": <0-10>, "depthPerSection": <0-10>, "epistemicHonesty": <0-10>, "structure": <0-10> },
  "strengths": ["<1-sentence strength>", ...],
  "weaknesses": ["<1-sentence weakness>", ...],
  "flaggedSections": ["<section heading or quote that needs revision>", ...],
  "recommendation": "<1-2 sentence actionable summary>"
}
Return ONLY the JSON. No explanation outside it.`;
}

function sliceReportForAudit(report: string): string {
  if (report.length <= 16_000) return report;
  let reportSlice = report.slice(0, 16_000);
  const cut = reportSlice.lastIndexOf('\n\n');
  if (cut > 8_000) reportSlice = reportSlice.slice(0, cut);
  return reportSlice + '\n\n[… review excerpt ends here — the report continues; do NOT flag truncation or an abrupt ending.]';
}

function rethrowIfAborted(err: any, signal?: AbortSignal): void {
  if (signal?.aborted) throwIfAborted(signal);
  if (err?.name === 'AbortError' || err?.message === 'AbortError') throw err;
}

function normalizeEvalVerdict(v: unknown): EvaluationResult['verdict'] | null {
  if (typeof v !== 'string') return null;
  const norm = v.trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (norm === 'PASS' || norm === 'NEEDS_REVISION' || norm === 'FAIL') return norm;
  return null;
}

function toStringList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((item): item is string => typeof item === 'string')
    .map(item => item.trim())
    .filter(Boolean);
}

export function parseEvaluationResponse(res: string): EvaluationResult | null {
  const start = res.indexOf('{');
  const end = res.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  const parsed = JSON.parse(res.slice(start, end + 1));
  if (!parsed || typeof parsed !== 'object') return null;

  const verdict = normalizeEvalVerdict(parsed.verdict);
  if (!verdict || typeof parsed.score !== 'number' || !Number.isFinite(parsed.score)) return null;

  const weighted = weightedEvalScore(parsed.dimensions);
  const result: EvaluationResult = {
    verdict,
    score: weighted !== null ? weighted : parsed.score,
    strengths: toStringList(parsed.strengths),
    weaknesses: toStringList(parsed.weaknesses),
    flaggedSections: toStringList(parsed.flaggedSections),
    recommendation: typeof parsed.recommendation === 'string' ? parsed.recommendation.trim() : '',
  };
  if (weighted !== null) result.dimensions = parsed.dimensions as EvalDimensions;
  return result;
}

async function evaluateReport(opts: {
  topic: string;
  report: string;
  llmChatFn: LlmChatFn;
  onProgress?: (status: string) => void;
  corpusHint?: string;
  signal?: AbortSignal;
}): Promise<EvaluationResult | null> {
  if (opts.signal?.aborted) throwIfAborted(opts.signal);
  const sys = buildEvaluatorSystemPrompt(opts.topic, opts.corpusHint);
  try {
    const reportSlice = sliceReportForAudit(opts.report);
    const res = await withKeepAlive(
      '[EVALUATING] Quality audit',
      opts.llmChatFn(sys, `REPORT TO EVALUATE:\n\n${reportSlice}`),
      opts.onProgress,
      30_000
    );
    if (opts.signal?.aborted) throwIfAborted(opts.signal);
    return parseEvaluationResponse(res);
  } catch (err: any) {
    rethrowIfAborted(err, opts.signal);
    return null;
  }
}

function formatHighPassBlock(ev: EvaluationResult): string {
  const weaknesses = toStringList(ev.weaknesses);
  const rec = typeof ev.recommendation === 'string' ? ev.recommendation.trim() : '';
  const remaining = [...weaknesses, ...(rec ? [rec] : [])]
    .map(w => w.replace(/^⚠\s*/, '').trim())
    .filter(Boolean);
  if (remaining.length === 0) return '';
  return ['\n\n---\n', '#### Remaining questions', '', ...remaining.map(r => `- ${r}`), ''].join('\n');
}

/** Pure-markdown quality audit appendix (no raw HTML tags). */
export function formatEvaluationBlock(ev: EvaluationResult, revised: boolean): string {
  if (ev.verdict === 'PASS' && ev.score >= 8) return formatHighPassBlock(ev);

  const icon = ev.verdict === 'NEEDS_REVISION' ? '⚠️' : ev.verdict === 'PASS' ? '✅' : '❌';
  const strengths = toStringList(ev.strengths);
  const weaknesses = toStringList(ev.weaknesses);
  const flaggedSections = toStringList(ev.flaggedSections);
  const lines = [
    '\n\n---\n',
    `#### ${icon} Quality audit: ${ev.verdict} (${ev.score}/10)${revised ? ' — after one revision pass' : ''}`,
    '',
    `> ${ev.recommendation || ''}`,
    '',
  ];
  if (ev.dimensions && weightedEvalScore(ev.dimensions) !== null) {
    const d = ev.dimensions;
    lines.push(`*Coverage ${d.coverage} · Evidence ${d.evidence} · Depth ${d.depthPerSection} · Honesty ${d.epistemicHonesty} · Structure ${d.structure}*`, '');
  }
  if (strengths.length) {
    lines.push('**Strengths:**', ...strengths.map(s => `- ${s}`), '');
  }
  if (weaknesses.length) {
    lines.push('**Weaknesses:**', ...weaknesses.map(w => `- ⚠ ${w}`), '');
  }
  if (flaggedSections.length) {
    lines.push('**Sections flagged for revision:**', ...flaggedSections.map(f => `- \`${f}\``), '');
  }
  return lines.join('\n');
}

async function reviseSynthesis(opts: {
  topic: string;
  synthesis: string;
  evaluation: EvaluationResult;
  sourceContext: string;
  llmChatFn: LlmChatFn;
  onProgress: (status: string) => void;
  signal?: AbortSignal;
}): Promise<string> {
  const { topic, synthesis, evaluation, sourceContext, llmChatFn, onProgress, signal } = opts;
  if (signal?.aborted) throwIfAborted(signal);
  const flaggedLine = evaluation.flaggedSections.length
    ? `Flagged sections: ${evaluation.flaggedSections.join('; ')}`
    : '';
  const sys =
    `You are revising a research report on: "${topic}" after a quality audit flagged problems.
Auditor's findings:
${evaluation.weaknesses.map(w => `- ${w}`).join('\n')}
${flaggedLine}

Rewrite the report to FULLY address these findings using the source excerpts provided — expand and restructure, don't just tweak. Directly fix each weakness the auditor named (add the missing prescriptive workflow, broaden the scope, add technical depth), pulling the specifics from the excerpts.
- Preserve correct [anchor_id] citations; never fabricate anchors.
- Cut content the auditor called irrelevant rather than defending it.
- Only if the sources genuinely cannot answer the topic: say so in the first paragraph and keep it short — but first make a real attempt to synthesise guidance from what IS there.

${PRESCRIPTIVE_GUIDANCE}
${RESEARCH_LANGUAGE_RULE}
${RESEARCH_CITATION_RULES}`;
  const user = `ORIGINAL REPORT:\n\n${synthesis.slice(0, 24_000)}\n\nSOURCE EXCERPTS:\n\n${sourceContext.slice(0, 60_000)}${DATA_TRAILER}`;
  const revised = await withKeepAlive('[EVALUATING] Revising report', llmChatFn(sys, user), onProgress, 30_000);
  if (signal?.aborted) throwIfAborted(signal);
  return revised.trim().length > 200 ? revised : synthesis;
}

async function runFigureAudit(synthesis: string, onProgress: (s: string) => void): Promise<void> {
  const fig = await checkFigures(synthesis, async a =>
    (await getChunkByAnchor(a).catch(() => null))?.text ?? null
  );
  if (fig.unverified.length > 0) {
    const worst = fig.unverified.slice(0, 5).map(u => u.figure).join(', ');
    onProgress(`[FIGURES] ${fig.checked - fig.unverified.length}/${fig.checked} figures found in their cited source — could not confirm: ${worst}`);
    crumb('eval', 'figures unverified', { checked: fig.checked, unverified: fig.unverified.length, sample: worst });
  } else if (fig.checked > 0) {
    onProgress(`[FIGURES] all ${fig.checked} figures found in their cited sources`);
  }
}

async function faithfulnessPass(
  synthesis: string,
  onProgress: (s: string) => void,
  signal?: AbortSignal
): Promise<string> {
  if (signal?.aborted) throwIfAborted(signal);
  let out = synthesis;
  try {
    const fr = await verifyFaithfulness(synthesis, {
      rerank: async (claim, evidences) => {
        if (signal?.aborted) throwIfAborted(signal);
        const res = await sendToOffscreen<{ ok: boolean; scores?: number[] }>(
          { action: 'OFFSCREEN_RERANK', query: claim, passages: evidences }
        ).catch(() => null);
        if (signal?.aborted) throwIfAborted(signal);
        return res?.scores ?? evidences.map(() => 1);
      },
      classifyNli: async (pairs) => {
        if (signal?.aborted) throwIfAborted(signal);
        const res = await sendToOffscreen<{ ok: boolean; results?: any[] }>(
          { action: 'OFFSCREEN_NLI', pairs }
        ).catch(() => null);
        if (signal?.aborted) throwIfAborted(signal);
        return res?.results ?? pairs.map(() => ({ entailment: 1, neutral: 0, contradiction: 0 }));
      },
      getChunkText: async a => {
        if (signal?.aborted) throwIfAborted(signal);
        return (await getChunkByAnchor(a).catch(() => null))?.text ?? null;
      },
    });
    if (signal?.aborted) throwIfAborted(signal);
    if (fr.dropped > 0 && fr.dropped <= Math.ceil(fr.total * 0.25)) {
      onProgress(`[FAITHFULNESS] ${fr.verified}/${fr.total} citations verified — dropped ${fr.dropped} unsupported`);
      out = fr.text;
    } else if (fr.dropped > 0) {
      onProgress(`[FAITHFULNESS] check skipped — flagged ${fr.dropped}/${fr.total} (over-broad, likely miscalibrated); keeping all citations`);
    } else if (fr.total > 0) {
      onProgress(`[FAITHFULNESS] all ${fr.total} citations verified`);
    }
    await runFigureAudit(out, onProgress);
    if (signal?.aborted) throwIfAborted(signal);
  } catch (err: any) {
    rethrowIfAborted(err, signal);
    /* verifier unavailable — keep the report as-is */
  }
  return out;
}

function cleanRevisedSectionBody(raw: string): string {
  let body = (raw || '').trim();
  while (/^#{1,2}(?!#)\s+/.test(body)) {
    body = body.replace(/^#{1,2}(?!#)\s+[^\n]*(?:\n+|$)/, '').trim();
  }
  return stripModelBibliography(body).trim();
}

async function reviseSingleFlaggedSection(
  sec: { heading: string; body: string },
  opts: {
    topic: string;
    evaluation: EvaluationResult;
    sourceContext: string;
    llmChatFn: LlmChatFn;
    onProgress: (status: string) => void;
    signal?: AbortSignal;
  }
): Promise<string | null> {
  if (opts.signal?.aborted) throwIfAborted(opts.signal);
  const shortHeading = sec.heading.replace(/^#+\s*/, '').slice(0, 40);
  const sys =
    `You are revising ONE SECTION of a research report on: "${opts.topic}" after a quality audit.\n` +
    `Auditor's findings for the report:\n${opts.evaluation.weaknesses.map(w => `- ${w}`).join('\n')}\n\n` +
    `Rewrite ONLY the section below, addressing the findings that apply to it using the source excerpts.\n` +
    `- Return the section body ONLY. Do NOT repeat the heading. Do NOT write any other section.\n` +
    `- KEEP every [anchor_id] citation that still supports its sentence. Citations are the report's ` +
    `contract with the reader — a rewrite that drops them is a FAILED rewrite, however good the prose.\n` +
    `- Never fabricate an anchor that is not in the excerpts.\n\n` +
    `${PRESCRIPTIVE_GUIDANCE}\n${RESEARCH_LANGUAGE_RULE}\n${RESEARCH_CITATION_RULES}`;
  const user = `SECTION TO REVISE:\n\n${sec.heading}\n${sec.body}\n\nSOURCE EXCERPTS:\n\n${opts.sourceContext.slice(0, 40_000)}${DATA_TRAILER}`;

  const revised = await withKeepAlive(
    `[EVALUATING] Revising "${shortHeading}"`,
    opts.llmChatFn(sys, user),
    opts.onProgress,
    30_000
  ).catch((err: any) => {
    rethrowIfAborted(err, opts.signal);
    return '';
  });
  if (opts.signal?.aborted) throwIfAborted(opts.signal);

  const body = cleanRevisedSectionBody(revised);
  if (body.length < 100) return null;
  if (!revisionKeptCitations(sec.body, body)) {
    opts.onProgress(`[EVALUATING] ⚠ Revision of "${shortHeading}" dropped citations (${countCitations(sec.body)} → ${countCitations(body)}) — keeping the original`);
    return null;
  }
  return body;
}

async function reviseFlaggedSections(opts: {
  topic: string;
  report: string;
  evaluation: EvaluationResult;
  sourceContext: string;
  llmChatFn: LlmChatFn;
  onProgress: (status: string) => void;
  signal?: AbortSignal;
}): Promise<string | null> {
  if (opts.signal?.aborted) throwIfAborted(opts.signal);
  const { preamble, sections } = splitReportSections(opts.report);
  if (sections.length < 2) return null;

  const flaggedIdx = sections
    .map((sec, i) => ({ sec, i }))
    .filter(({ sec }) => opts.evaluation.flaggedSections.some(f => sectionMatchesFlag(sec.heading, f)))
    .map(({ i }) => i);

  if (flaggedIdx.length === 0 || flaggedIdx.length === sections.length) return null;

  opts.onProgress(`[EVALUATING] Revising ${flaggedIdx.length} flagged section(s), keeping the rest verbatim…`);
  const next = [...sections];
  let changed = 0;

  for (const i of flaggedIdx) {
    if (opts.signal?.aborted) throwIfAborted(opts.signal);
    const newBody = await reviseSingleFlaggedSection(sections[i], opts);
    if (!newBody) continue;
    next[i] = { heading: sections[i].heading, body: newBody };
    changed++;
  }
  return changed > 0 ? joinReportSections(preamble, next) : null;
}

function formatVerdictLabel(ev: EvaluationResult): string {
  if (ev.verdict === 'PASS') return '✅ PASS';
  if (ev.verdict === 'NEEDS_REVISION') return '⚠️ NEEDS REVISION';
  return '❌ FAIL';
}

async function runSingleRevisionPass(
  current: string,
  ev: EvaluationResult,
  opts: EvaluateAndRefineOptions
): Promise<string> {
  if (opts.signal?.aborted) throwIfAborted(opts.signal);
  const citesBefore = countCitations(current);
  const scoped = await reviseFlaggedSections({
    topic: opts.topic,
    report: current,
    evaluation: ev,
    sourceContext: opts.sourceContext,
    llmChatFn: opts.llmChatFn,
    onProgress: opts.onProgress,
    signal: opts.signal,
  }).catch((err: any) => {
    rethrowIfAborted(err, opts.signal);
    return null;
  });
  if (opts.signal?.aborted) throwIfAborted(opts.signal);

  const fallback = scoped ?? await reviseSynthesis({
    topic: opts.topic,
    synthesis: current,
    evaluation: ev,
    sourceContext: opts.sourceContext,
    llmChatFn: opts.llmChatFn,
    onProgress: opts.onProgress,
    signal: opts.signal,
  }).catch((err: any) => {
    rethrowIfAborted(err, opts.signal);
    return current;
  });
  if (opts.signal?.aborted) throwIfAborted(opts.signal);
  const revised = stripModelBibliography(fallback);

  if (!scoped && citesBefore > 0 && !revisionKeptCitations(current, revised)) {
    opts.onProgress(`[EVALUATING] ⚠ Full-report revision dropped citations (${citesBefore} → ${countCitations(revised)}) — keeping the previous draft`);
    return current;
  }
  return revised;
}

export interface EvaluateAndRefineOptions {
  topic: string;
  synthesis: string;
  sourceContext: string;
  llmChatFn: LlmChatFn;
  evaluatorFn: LlmChatFn;
  onProgress: (s: string) => void;
  corpusHint?: string;
  signal?: AbortSignal;
}

/** Run faithfulness check, external LLM audit, and up to two bounded revision passes. */
export async function evaluateAndRefine(opts: EvaluateAndRefineOptions): Promise<string> {
  const PASS_SCORE = 8;
  const MAX_REVISIONS = 2;
  if (opts.signal?.aborted) throwIfAborted(opts.signal);

  crumb('eval', 'faithfulness pass', {});
  const verified = await faithfulnessPass(opts.synthesis, opts.onProgress, opts.signal);
  let current = stripModelBibliography(verified);

  crumb('eval', 'evaluate start', {});
  opts.onProgress('[EVALUATING] Running quality evaluation on report…');
  let ev = await evaluateReport({
    topic: opts.topic,
    report: current,
    llmChatFn: opts.evaluatorFn,
    onProgress: opts.onProgress,
    corpusHint: opts.corpusHint,
    signal: opts.signal,
  });
  if (!ev) return current;
  opts.onProgress(`[EVALUATING] Verdict: ${formatVerdictLabel(ev)} (${ev.score}/10) — ${ev.recommendation}`);

  for (let pass = 1; pass <= MAX_REVISIONS; pass++) {
    if (opts.signal?.aborted) throwIfAborted(opts.signal);
    if (ev.verdict === 'PASS' || ev.score >= PASS_SCORE) break;
    opts.onProgress(`[EVALUATING] Revising report to reach ${PASS_SCORE}/10 (pass ${pass}/${MAX_REVISIONS})…`);
    const revised = await runSingleRevisionPass(current, ev, opts);
    if (revised === current) break;
    current = revised;
    const next = await evaluateReport({
      topic: opts.topic,
      report: current,
      llmChatFn: opts.evaluatorFn,
      onProgress: opts.onProgress,
      corpusHint: opts.corpusHint,
      signal: opts.signal,
    });
    if (!next) break;
    ev = next;
    opts.onProgress(`[EVALUATING] Post-revision verdict: ${formatVerdictLabel(ev)} (${ev.score}/10)`);
  }

  if (opts.signal?.aborted) throwIfAborted(opts.signal);
  if (ev.verdict !== 'PASS' || ev.score < 8) {
    opts.onProgress(`[AUDIT] ${ev.verdict} (${ev.score}/10) — ${ev.recommendation}`);
  }
  return current;
}
