import { searchSessionChunks } from '../../lib/vector-store';
import { updateJob } from '../../lib/research-store';
import { getReportLengthSpec, getSynthesisCharBudget } from '../../lib/research-limits';
import { splitCapstone, trimTruncatedTail } from '../../lib/report-repair';
import { crumb } from '../../lib/crash-log';
import { packBalancedChunks } from '../../lib/prompt-guard';
import {
  formatOutlineSkeleton,
  selectBriefExcerpts,
  type OutlineSection,
  type ResearchOutline,
} from '../../lib/outline';
import { docTitleMap } from './indexing';
import {
  CONTRADICTIONS_SECTION_RULE,
  DATA_TRAILER,
  EPISTEMIC_RULES,
  normalizeSection,
  PRESCRIPTIVE_GUIDANCE,
  REPORT_VOICE,
  RESEARCH_CITATION_RULES,
  RESEARCH_LANGUAGE_RULE,
} from './prompts';
import { getActiveLimits, throwIfAborted, withKeepAlive } from './runtime-state';
import { buildAnchoredContext } from './sources';
import {
  SYNTH_WALL_BUDGET_MS,
  type AgentLabel,
  type LlmChatFn,
  type SourceRecord,
  type SynthesisStreamFn,
} from './types';

export interface StageBriefOptions {
  stage: number;
  totalStages: number;
  topic: string;
  subQuestions: string[];
  stageDocIds: string[];
  projectId: string;
  labelByDoc: Map<string, AgentLabel>;
  llmChatFn: LlmChatFn;
  specPreamble?: string;
  handoffContext?: string;
  qualityBoost?: (docId: string) => number;
  synthesisFn?: SynthesisStreamFn;
  onProgress?: (status: string) => void;
}

async function retrieveStageBriefChunks(opts: StageBriefOptions): Promise<any[]> {
  const qualityBoost = opts.qualityBoost ?? (() => 0);
  const rawChunks = await searchSessionChunks(opts.projectId, opts.topic, 20, opts.stageDocIds, {
    qualityBoost,
    priorityDocIds: opts.stageDocIds,
  });
  const extraResults = await Promise.all(opts.subQuestions.map(q =>
    searchSessionChunks(opts.projectId, q, 8, opts.stageDocIds, {
      qualityBoost,
      priorityDocIds: opts.stageDocIds,
    })
  ));
  const extra = extraResults.flat();
  const chunkMap = new Map<string, any>();
  [...rawChunks, ...extra].forEach(c => chunkMap.set(c.id, c));
  crumb('brief', 'retrieved', {
    stage: opts.stage, docs: opts.stageDocIds.length, raw: rawChunks.length, extra: extra.length, unique: chunkMap.size,
  });

  const byLabel = new Map<string, any[]>();
  for (const c of chunkMap.values()) {
    const l = opts.labelByDoc.get(c.docId) || 'WEB';
    if (!byLabel.has(l)) byLabel.set(l, []);
    byLabel.get(l)!.push(c);
  }

  const charBudget = Math.floor((await getSynthesisCharBudget()) * 0.65);
  const selected = packBalancedChunks(byLabel, charBudget);
  if (selected.length === 0) {
    crumb('brief', 'empty: retrieval returned no chunks', {
      stage: opts.stage, docs: opts.stageDocIds.length, candidates: chunkMap.size,
    });
  }
  return selected;
}

function buildStageBriefPrompt(opts: StageBriefOptions): string {
  const specBlock = opts.specPreamble ? `\n${opts.specPreamble}` : '';
  const handoffBlock = opts.handoffContext ? `\nCONTEXT FROM PRIOR STAGES:\n${opts.handoffContext}\n` : '';
  return `You are a research analyst writing Stage ${opts.stage} of ${opts.totalStages} in a staged investigation of: "${opts.topic}".
${specBlock}
Using ONLY the source excerpts below, write a comprehensive research brief (aim for ~1500 words).
${RESEARCH_LANGUAGE_RULE}
${handoffBlock}
Sub-questions to address:
${opts.subQuestions.map((q, i) => `${i + 1}. ${q}`).join('\n')}

Requirements:
- Write in flowing academic prose (no bullet-point summaries).
- Cite EVERY factual claim inline with its anchor id: "...text [anchor_id]."
- Where multiple sources agree, cite all of them together: [id1][id2].
- Where sources conflict, state the conflict explicitly and cite both sides.
- The CONTEXT FROM PRIOR STAGES block is orientation only, NOT a citable source: never cite it (no "[STAGE N BRIEF]" or other invented pseudo-anchors). A claim with no [anchor_id] in THIS stage's excerpts is dropped, not attributed to a prior stage.
- End with a section "## Open Questions from Stage ${opts.stage}" listing 3-5 bullet gaps this stage did NOT answer, including any unresolved contradictions between sources.

${EPISTEMIC_RULES}
${RESEARCH_CITATION_RULES}`;
}

/** Synthesize a ~1500-word brief from the chunks collected in one stage. */
export async function synthesizeStageBrief(opts: StageBriefOptions): Promise<string> {
  if (opts.stageDocIds.length === 0) {
    crumb('brief', 'empty: no stage docs', { stage: opts.stage });
    return '';
  }
  const selected = await retrieveStageBriefChunks(opts);
  if (selected.length === 0) return '';

  const anchoredChunks = selected.map(c => ({
    ...c,
    heading: `[${opts.labelByDoc.get(c.docId) || 'WEB'}] ${c.heading || ''}`.trim(),
  }));
  const contextText = buildAnchoredContext(anchoredChunks, await docTitleMap(opts.projectId)).trim();
  crumb('brief', 'synth start', { stage: opts.stage, selected: selected.length, ctxChars: contextText.length });

  const sys = buildStageBriefPrompt(opts);
  const userMsg = `SOURCE EXCERPTS — STAGE ${opts.stage}:\n\n${contextText}${DATA_TRAILER}`;
  const brief = await withKeepAlive(
    `[STAGE ${opts.stage}/${opts.totalStages}] Synthesizing brief`,
    (opts.synthesisFn ?? opts.llmChatFn)(sys, userMsg),
    opts.onProgress,
    30_000
  );
  crumb('brief', 'synth done', { stage: opts.stage, words: brief.trim().split(/\s+/).filter(Boolean).length });
  return brief;
}

export interface FinalPaperOptions {
  topic: string;
  subQuestions: string[];
  stageBriefs: string[];
  llmChatFn: LlmChatFn;
  synthesisFn?: SynthesisStreamFn;
  onProgress?: (status: string) => void;
}

function buildFinalPaperPrompt(
  topic: string,
  subQuestions: string[],
  briefCount: number,
  targetWords: string
): string {
  return `You are a senior research analyst writing the definitive report on: "${topic}".
You have ${briefCount} research briefs from a staged investigation, each with inline [anchor_id] citations you MUST preserve exactly.

Write ONE long, comprehensive, decision-useful report — the kind a reader pays for because it saves them weeks. Depth and structure matter as much as accuracy.

LENGTH & DEPTH — target ${targetWords} words, and treat BOTH ends of that range as real limits. Undershooting means you compressed the briefs into a digest; overshooting means you padded. Hit the range by PRESERVING detail, not by adding words:
- Do NOT summarise the briefs into a short digest. The briefs are your raw material — carry their SPECIFIC findings, mechanisms, numbers, named examples, and trade-offs into the report in full.
- Every distinct point from the briefs earns its own sentence with its citation — do NOT collapse several distinct findings into one line.
- Every sub-question gets its OWN multi-paragraph section (3–6 paragraphs), not a sentence or two.
- For each recommendation or trade-off, give the mechanism AND the downside/cost, not just the headline.
- If your draft is under the range, you compressed too much — restore the detail the briefs contain.
- If your draft is over the range, you padded — cut restatement, throat-clearing, and section-opening summaries of what you are about to say. Never cut evidence, numbers, or citations to fit; if the material genuinely needs more room, exceed the range rather than dropping findings.

STRUCTURE — adapt it to the subject; do NOT use a rigid template:
- Do NOT write a top-level title / H1 (no "# Professional Report: …", no "Report on …") — the document already has a title, and a second one renders as an ugly double header. Start directly with the body.
- Open with a "**Key findings**" line and 3-5 one-sentence bullets (each ending with its [anchor_id]), THEN a 1–2 paragraph executive overview that frames the whole finding (no "Abstract:" label — authoritative prose). The reader must be able to grasp the thesis without reading further.
- Organise the body into 4–8 sections with DESCRIPTIVE, topic-specific headings that name the actual finding (e.g. "Demand and Pain Points", "Willingness to Pay", "Competitive Landscape") — NOT generic labels like "Introduction / Section 1 / Discussion". Cover every sub-question, but through headings that fit the material:
${subQuestions.map((q, i) => `   ${i + 1}. ${q}`).join('\n')}
- Use ### sub-headings within sections to break up long analysis.
- End with a decisive **Verdict** (or **Recommendation**): take a clear position, state the strongest case, and name the top 2–3 risks or caveats. Do not hedge into a shrug.

USE TABLES AND STRUCTURE — this is what separates a real report from an essay:
- Whenever the material has comparable or quantitative data — pricing, competitors, features, funding, metrics, options with trade-offs — present it as a Markdown table with clear column headers. Put a citation in the relevant cells or the sentence introducing the table.
- When findings have a natural ranking or priority, present a ranked table or numbered hierarchy (e.g. pain points by severity, options by fit).
- Match the register to the subject: a market/product/business question warrants an analyst report (pricing tables, competitor comparison, a go-to-market or buy/build recommendation); a scientific/technical question warrants a technical review (methods, results tables, limitations). Either way: descriptive headers, tables where data supports them, and a decisive close.

SYNTHESIS RULES:
- Preserve ALL [anchor_id] citations from the briefs — never drop, alter, or invent any.
- Merge duplicate coverage: if two stages report the same finding, state it once and carry the citations from both.
- Flag genuine conflicts explicitly ("one source reports X [id], another Y [id]").
- Do not add claims absent from the briefs. Synthesise and structure what's there — don't pad with what's missing.
- ${CONTRADICTIONS_SECTION_RULE}
${PRESCRIPTIVE_GUIDANCE}
${REPORT_VOICE}
${EPISTEMIC_RULES}
${RESEARCH_LANGUAGE_RULE}
${RESEARCH_CITATION_RULES}`;
}

/** Merge all stage briefs into one comprehensive paper (fallback when sectioned synthesis degrades). */
export async function synthesizeFinalPaper(opts: FinalPaperOptions): Promise<string> {
  const briefsBlock = opts.stageBriefs
    .map((b, i) => `## Stage ${i + 1} Research Brief\n\n${b}`)
    .join('\n\n---\n\n');
  const lengthSpec = await getReportLengthSpec();
  const sys = buildFinalPaperPrompt(opts.topic, opts.subQuestions, opts.stageBriefs.length, lengthSpec.total);

  crumb('synth', 'final merge start', { briefs: opts.stageBriefs.length, chars: briefsBlock.length });
  const out = await withKeepAlive(
    `[SYNTHESIZING] Merging ${opts.stageBriefs.length} stage brief(s)`,
    (opts.synthesisFn ?? opts.llmChatFn)(sys, `RESEARCH BRIEFS:\n\n${briefsBlock}`),
    opts.onProgress,
    30_000
  );
  crumb('synth', 'final merge done', { words: out.split(/\s+/).length });
  return out;
}

export interface SectionedPaperOptions {
  projectId: string;
  topic: string;
  outline: ResearchOutline;
  stageBriefs: string[];
  allDocIds: string[];
  handoffContext: string;
  qualityBoost: (docId: string) => number;
  priorDrafts: Record<string, string>;
  llmChatFn: LlmChatFn;
  synthesisFn?: SynthesisStreamFn;
  onProgress: (s: string) => void;
  signal?: AbortSignal;
}

interface SectionWriteContext {
  opts: SectionedPaperOptions;
  titles: Map<string, string>;
  sectionWords: string;
  chunkUse: Map<string, number>;
  written: string[];
  retryBudget: number;
}

async function retrieveSectionEvidence(
  section: OutlineSection,
  ctx: SectionWriteContext
): Promise<{ evidence: string; briefExcerpts: string }> {
  const query = `${section.heading} ${section.keyTerms.join(' ')}`.trim() || ctx.opts.topic;
  const raw = await searchSessionChunks(ctx.opts.projectId, query, 12, ctx.opts.allDocIds, {
    qualityBoost: ctx.opts.qualityBoost,
  }).catch(() => []);
  const chunks = raw.filter(c => (ctx.chunkUse.get(c.anchorId) ?? 0) < (/^\s*\|.*\|/m.test(c.text || '') ? 1 : 2));
  chunks.forEach(c => ctx.chunkUse.set(c.anchorId, (ctx.chunkUse.get(c.anchorId) ?? 0) + 1));

  return {
    evidence: buildAnchoredContext(chunks, ctx.titles).trim(),
    briefExcerpts: selectBriefExcerpts(ctx.opts.stageBriefs, section, 6000),
  };
}

function buildSectionSkeleton(sections: OutlineSection[], written: string[], currentIdx: number): string {
  return sections.map((x, xi) => {
    const done = written.find(w => w === `## ${x.heading}` || w.startsWith(`## ${x.heading}\n`));
    const opening = done?.split('\n').filter(l => l && !l.startsWith('#'))[0]?.slice(0, 120) ?? '';
    const first = done ? ` — opened: "${opening}"` : '';
    const marker = done ? ' ✓' : xi === currentIdx ? '  ← YOU ARE WRITING THIS' : '';
    return `${xi + 1}. ${x.heading}${marker}${first}`;
  }).join('\n');
}

function buildSectionSystemPrompt(
  section: OutlineSection,
  skeleton: string,
  written: string[],
  topic: string,
  sectionWords: string
): string {
  const prevTail = written.length
    ? `\nEND OF THE PREVIOUS SECTION (for transition):\n…${written[written.length - 1].slice(-400)}\n`
    : '';
  const notesLine = section.evidenceNotes.length
    ? `- Key evidence gathered: ${section.evidenceNotes.join(' | ')}`
    : '';

  return `You are a senior research analyst writing ONE SECTION of the definitive report on: "${topic}".

FULL REPORT PLAN (do not repeat material from ✓-written sections):
${skeleton}

THIS SECTION:
- Heading: "${section.heading}"
- Goal: ${section.goal || 'cover the heading comprehensively'}
${notesLine}
${prevTail}
Requirements:
- Output starts with EXACTLY "## ${section.heading}" and contains ONLY this section — no executive summary, no verdict, no conclusions, no other sections.
- ${sectionWords} words of analytical prose — stay inside that range; the report's total budget assumes it. Use ### sub-headings for long analysis.
- Present comparable or quantitative evidence as a Markdown table.
- Carry the SPECIFIC findings, mechanisms, numbers, and named examples from the material — do not compress distinct findings into one line.

${PRESCRIPTIVE_GUIDANCE}
${REPORT_VOICE}
${EPISTEMIC_RULES}
${RESEARCH_LANGUAGE_RULE}
${RESEARCH_CITATION_RULES}`;
}

async function tryDraftSectionCall(
  label: string,
  callPromise: Promise<string>,
  heading: string,
  ctx: SectionWriteContext
): Promise<string | null> {
  try {
    const raw = await withKeepAlive(label, callPromise, ctx.opts.onProgress, 30_000);
    return ctx.opts.signal?.aborted ? null : normalizeSection(raw, heading);
  } catch {
    return null;
  }
}

async function draftSectionWithRetry(
  section: OutlineSection,
  index: number,
  total: number,
  ctx: SectionWriteContext
): Promise<string | null> {
  const { evidence, briefExcerpts } = await retrieveSectionEvidence(section, ctx);
  if (ctx.opts.signal?.aborted || (!evidence && !briefExcerpts)) return null;

  const skeleton = buildSectionSkeleton(ctx.opts.outline.sections, ctx.written, index);
  const sys = buildSectionSystemPrompt(section, skeleton, ctx.written, ctx.opts.topic, ctx.sectionWords);
  const user = `SECTION EVIDENCE (retrieved excerpts):\n\n${evidence || '(none — use the brief excerpts)'}\n\nRELEVANT BRIEF EXCERPTS:\n\n${briefExcerpts || '(none)'}${DATA_TRAILER}`;
  const label = `[SYNTHESIZING] Section ${index + 1}/${total}: "${section.heading}"`;

  const primaryFn = ctx.opts.synthesisFn ?? ctx.opts.llmChatFn;
  const text = await tryDraftSectionCall(label, primaryFn(sys, user), section.heading, ctx);
  if (text || ctx.opts.signal?.aborted || ctx.retryBudget <= 0) return text;

  ctx.retryBudget--;
  return tryDraftSectionCall(`${label} (retry)`, ctx.opts.llmChatFn(sys, user), section.heading, ctx);
}

function buildSalvagedSectionedReport(
  salvaged: 'stopped' | 'budget',
  written: string[],
  totalSections: number
): string | null {
  if (written.length === 0) return null;
  crumb('synth', 'sectioned salvaged', { reason: salvaged, sections: written.length, of: totalSections });
  const why = salvaged === 'stopped' ? 'the run was stopped' : 'the time budget was reached';
  const banner = `> ⚠ **Incomplete report** — ${why} after ${written.length} of ${totalSections} planned sections. What follows is what had been written; the executive summary and verdict were not generated.\n\n`;
  return banner + written.join('\n\n');
}

function parseAndFormatCapstone(rawCap: string, body: string, writtenCount: number, failed: number): string {
  let { exec, contradictions, verdict } = splitCapstone(rawCap);
  exec = trimTruncatedTail(exec.replace(/^#+\s+[^\n]*\n+/, '').trim());
  if (contradictions && !/^#{1,3}\s/.test(contradictions)) {
    contradictions = `## Contradictions & Open Questions\n\n${contradictions}`;
  }
  if (verdict && !/^#{1,3}\s/.test(verdict)) verdict = `## Verdict\n\n${verdict}`;
  contradictions = trimTruncatedTail(contradictions);
  verdict = trimTruncatedTail(verdict);
  const parts = [exec, body, contradictions, verdict].filter(Boolean);
  crumb('synth', 'sectioned done', { sections: writtenCount, failed, words: parts.join(' ').split(/\s+/).length });
  return parts.join('\n\n');
}

async function synthesizeCapstone(
  body: string,
  writtenCount: number,
  failed: number,
  opts: SectionedPaperOptions
): Promise<string> {
  opts.onProgress('[SYNTHESIZING] Capstone: executive overview, contradictions & verdict…');
  try {
    const capSys =
      `You are finishing the definitive report on: "${opts.topic}". The body sections are WRITTEN — do not rewrite them.
Produce EXACTLY three blocks separated by these delimiter lines, copied VERBATIM — do not expand, rename, or translate them (they are parsed, not read):
(block 1) FIRST a "**Key findings**" line followed by 3-5 one-sentence bullets — each the single most important takeaway a reader must not miss, each ending with its [anchor_id]. THEN a 1-2 paragraph executive overview. No other heading, no "Abstract:" label. A report this dense is unreadable without a scannable summary up top.
---CONTRADICTIONS---
(block 2) A "## Contradictions & Open Questions" section: where sources disagree (and which side is stronger), which load-bearing claims rest on a single source, what remains unverified.
---VERDICT---
(block 3) A "## Verdict" section: a clear position, the strongest case for it, and the top 2-3 risks or caveats. Do not hedge into a shrug.
Use ONLY [anchor_id] citations that appear in the provided material — never invent any.
${REPORT_VOICE}
${EPISTEMIC_RULES}
${RESEARCH_LANGUAGE_RULE}`;
    const capUser = `REPORT OUTLINE:\n${formatOutlineSkeleton(opts.outline)}\n\nFINAL STAGE HANDOFF (known gaps/contradictions):\n${opts.handoffContext.slice(0, 3000)}\n\nREPORT BODY:\n\n${body.slice(0, 20000)}`;
    const cap = await withKeepAlive(
      '[SYNTHESIZING] Capstone: overview, contradictions & verdict',
      (opts.synthesisFn ?? opts.llmChatFn)(capSys, capUser),
      opts.onProgress,
      30_000
    );
    return parseAndFormatCapstone(cap, body, writtenCount, failed);
  } catch {
    crumb('synth', 'capstone failed — shipping sections bare', { sections: writtenCount });
    return body;
  }
}

async function runSectionDraftLoop(
  sections: OutlineSection[],
  sectionDrafts: Record<string, string>,
  ctx: SectionWriteContext
): Promise<{ failed: number; salvaged: 'stopped' | 'budget' | null }> {
  let failed = 0;
  const synthStartedAt = Date.now();
  let salvaged: 'stopped' | 'budget' | null = null;

  for (let i = 0; i < sections.length; i++) {
    const s = sections[i];
    if (ctx.opts.signal?.aborted) { salvaged = 'stopped'; break; }
    if (Date.now() - synthStartedAt > SYNTH_WALL_BUDGET_MS) { salvaged = 'budget'; break; }

    const priorDraft = sectionDrafts[s.id];
    if (priorDraft && priorDraft.length > 150) {
      ctx.written.push(priorDraft);
      continue;
    }

    ctx.opts.onProgress(`[SYNTHESIZING] Section ${i + 1}/${sections.length}: "${s.heading}"…`);
    const text = await draftSectionWithRetry(s, i, sections.length, ctx);
    if (ctx.opts.signal?.aborted) { salvaged = 'stopped'; break; }
    if (text) {
      ctx.written.push(text);
      sectionDrafts[s.id] = text;
      await updateJob({ sectionDrafts }).catch(() => {});
    } else {
      failed++;
      ctx.opts.onProgress(`[SYNTHESIZING] ⚠ Section "${s.heading}" failed — skipping`);
    }
  }
  return { failed, salvaged };
}

/** Section-scoped final synthesis against the outline, with checkpointing and salvage. */
export async function synthesizeSectionedPaper(opts: SectionedPaperOptions): Promise<string | null> {
  const sections = opts.outline.sections;
  if (sections.length < 3 || sections.length > 10 || opts.stageBriefs.length === 0) return null;

  const [titles, lengthSpec] = await Promise.all([docTitleMap(opts.projectId), getReportLengthSpec()]);
  const sectionDrafts: Record<string, string> = { ...opts.priorDrafts };
  const ctx: SectionWriteContext = {
    opts,
    titles,
    sectionWords: lengthSpec.sectionWords,
    chunkUse: new Map<string, number>(),
    written: [],
    retryBudget: 2,
  };

  const { failed, salvaged } = await runSectionDraftLoop(sections, sectionDrafts, ctx);
  if (salvaged === 'stopped' && ctx.written.length === 0) {
    throwIfAborted(opts.signal);
  }
  if (salvaged) return buildSalvagedSectionedReport(salvaged, ctx.written, sections.length);

  const body = ctx.written.join('\n\n');
  if (failed > sections.length / 2 || body.length < 800) {
    crumb('synth', 'sectioned degraded → single merge', { failed, bodyChars: body.length });
    return null;
  }
  return synthesizeCapstone(body, ctx.written.length, failed, opts);
}

function buildDirectFallbackPrompt(topic: string, subQuestions: string[], totalWords: string): string {
  return (
    `You are a senior research analyst writing the definitive report on: "${topic}", using ONLY the excerpts below.\n\n` +
    `LENGTH: target ${totalWords} words — preserve specifics, don't pad.\n` +
    `Write ONE long, comprehensive, decision-useful report:\n` +
    `- Do NOT write a top-level title / H1 (the document already has one — a second renders as a double header). Start directly with a strong 1–2 paragraph executive overview (authoritative prose, no "Abstract:" label).\n` +
    `- Organise into 4–8 sections with DESCRIPTIVE, topic-specific headings that name the actual finding — not generic "Introduction / Discussion". Cover every sub-question:\n${subQuestions.map(q => `   - ${q}`).join('\n')}\n` +
    `- Whenever the excerpts have comparable or quantitative data (pricing, competitors, features, funding, metrics, options with trade-offs), present it as a Markdown table; use a ranked table/numbered hierarchy when findings have a natural priority.\n` +
    `- Match register to the subject (analyst report for market/product questions with pricing + competitor tables and a recommendation; technical review for scientific ones).\n` +
    `- End with a decisive **Verdict** (or **Recommendation**): a clear position, the strongest case, and the top 2–3 risks. Do not hedge.\n\n` +
    `${PRESCRIPTIVE_GUIDANCE}\n${RESEARCH_LANGUAGE_RULE}\n${RESEARCH_CITATION_RULES}`
  );
}

/** Direct single-pass synthesis fallback when all stage brief syntheses failed. */
export async function synthesizeDirectFallback(opts: {
  projectId: string;
  topic: string;
  subQuestions: string[];
  docIds: string[];
  allSources: SourceRecord[];
  labelByDoc: Map<string, AgentLabel>;
  qualityBoost: (docId: string) => number;
  llmChatFn: LlmChatFn;
  synthesisFn?: SynthesisStreamFn;
  onProgress: (s: string) => void;
  signal?: AbortSignal;
}): Promise<{ synthesis: string; revisionContext: string }> {
  opts.onProgress('[SYNTHESIZING] No stage briefs available — falling back to direct synthesis…');
  const limits = getActiveLimits();
  const chunkSet = new Map<string, any>();
  for (const q of [opts.topic, ...opts.subQuestions]) {
    if (opts.signal?.aborted) throwIfAborted(opts.signal);
    const chunks = await searchSessionChunks(opts.projectId, q, limits.chunksPerAngle, opts.docIds, {
      qualityBoost: opts.qualityBoost,
      hyde: true,
      llmChatFn: opts.llmChatFn,
    });
    chunks.forEach(c => chunkSet.set(c.id, c));
  }

  const byLabel = new Map<string, any[]>();
  for (const c of chunkSet.values()) {
    const l = opts.labelByDoc.get(c.docId) || 'WEB';
    if (!byLabel.has(l)) byLabel.set(l, []);
    byLabel.get(l)!.push(c);
  }
  const relevantChunks = packBalancedChunks(byLabel, await getSynthesisCharBudget());
  const anchoredChunks = relevantChunks.map(c => ({
    ...c,
    heading: `[${opts.labelByDoc.get(c.docId) || 'WEB'}] ${c.heading || ''}`.trim(),
  }));
  const contextText = buildAnchoredContext(anchoredChunks, await docTitleMap(opts.projectId)).trim();
  if (contextText.length < 100) {
    throw new Error(`Agents found ${opts.allSources.length} source(s) but could not extract readable text.`);
  }

  const lengthSpec = await getReportLengthSpec();
  const fallbackSys = buildDirectFallbackPrompt(opts.topic, opts.subQuestions, lengthSpec.total);
  const synthesis = await withKeepAlive(
    '[SYNTHESIZING] Drafting direct synthesis',
    (opts.synthesisFn ?? opts.llmChatFn)(fallbackSys, `SOURCE EXCERPTS:\n\n${contextText}${DATA_TRAILER}`),
    opts.onProgress,
    30_000
  );
  return { synthesis, revisionContext: contextText };
}
