import {
  parseReflect,
  mergeOutlines,
  trimOutline,
  sectionQueriesFallback,
  type ResearchOutline,
  type ReflectResult,
} from '../../lib/outline';
import { RESEARCH_LANGUAGE_RULE } from './prompts';
import { todayLine, withKeepAlive } from './runtime-state';
import type { LlmChatFn } from './types';

function parseJsonStringArray(res: string, maxLen: number, requireNonEmpty: boolean): string[] | null {
  try {
    const start = res.indexOf('[');
    const end = res.lastIndexOf(']');
    if (start === -1 || end === -1 || end <= start) return null;
    const json = JSON.parse(res.slice(start, end + 1));
    if (!Array.isArray(json)) return null;
    const items = json
      .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      .map(x => x.trim());
    if (requireNonEmpty && items.length === 0) return null;
    return items.slice(0, maxLen);
  } catch {
    return null;
  }
}

export async function generateSearchQueries(topic: string, llmChatFn: LlmChatFn): Promise<string[]> {
  const sysPrompt = `${todayLine()} You are an expert research planner specializing in finding authoritative, high-quality sources. Given a topic, generate 7 precise web search queries that would surface:
- Academic papers and peer-reviewed research
- Technical documentation and official blog posts
- Expert analysis from reputable publications (Nature, IEEE, ACM, Wired, Ars Technica, HBR)
- Primary sources and official documentation

Avoid queries that would return social media, forums, or content farms. Include "site:" operators when targeting specific authoritative domains would be beneficial.

If the topic is TECHNICAL (a software library, tool, framework, API, protocol, language, or engineering practice), spend 2-3 of the queries reaching the primary sources for it: the project's own documentation and the code itself. Use targeted operators like \`site:github.com <tool>\`, \`<tool> site:readthedocs.io\`, \`<tool> "official docs"\`, or the project's own docs domain. These are the sources a practitioner trusts over a blog write-up.

LANGUAGE: if the topic is not in English, write MOST queries in the topic's own language (local sources are the best sources), but keep 1-2 queries in English for the English-dominant academic literature. Never translate the topic away from the user's language entirely.

Return ONLY a JSON array of strings, nothing else. Example: ["query 1", "query 2"]`;
  const res = await llmChatFn(sysPrompt, topic);
  const parsed = parseJsonStringArray(res, 7, true);
  if (parsed) return parsed;
  console.warn('Failed to parse search queries from LLM:', res);
  return [topic];
}

export async function generateSubQuestions(topic: string, llmChatFn: LlmChatFn): Promise<string[]> {
  const sysPrompt = `${todayLine()} You are a research strategist. Decompose the given topic into 5-7 research directives.

STEP 1 (think, do not output): identify 3-5 DISTINCT expert perspectives whose concerns differ for this topic — choose topic-appropriate ones, e.g. the practitioner/implementer, the skeptic/critic, the researcher/empiricist, the business/economics analyst, the standards author or historian, the end-user advocate, the security/safety reviewer.

STEP 2 (output): derive 5-7 research directives such that EVERY perspective's core concern is covered by at least one directive, and AT LEAST ONE directive explicitly targets disagreements, failure modes, or evidence against the mainstream view.
Each directive is ONE sentence that starts with an action verb (Analyze / Investigate / Compare / Evaluate / Survey / Trace / Synthesize), names WHAT to examine, and ends with a purpose clause ("… to determine/extract/identify …"). Directives must be concrete enough to search on — name the specific systems, methods, or populations involved.
Return ONLY a JSON array of directive strings, nothing else.\n${RESEARCH_LANGUAGE_RULE}`;
  const res = await llmChatFn(sysPrompt, topic);
  const parsed = parseJsonStringArray(res, 7, true);
  if (parsed) return parsed;
  console.warn('Failed to parse sub-questions from LLM:', res);
  return [topic];
}

/** Generate a research specification (scope, exclusions, criteria, priorityOrder). */
export async function generateResearchSpec(
  topic: string,
  subQuestions: string[],
  llmChatFn: LlmChatFn,
  onProgress?: (status: string) => void
): Promise<string> {
  const sys =
    `You are a research strategist. Before any gathering begins, produce a RESEARCH SPECIFICATION for:
"${topic}"

Sub-questions identified:
${subQuestions.map((q, i) => `${i + 1}. ${q}`).join('\n')}

Produce STRICT JSON:
{
  "scope": "<1-2 sentences: what IS in scope>",
  "exclusions": ["<topic or angle explicitly out of scope>", ...],
  "successCriteria": ["<what a good answer to each sub-question looks like>", ...],
  "priorityOrder": [<indices 0-based of sub-questions from most to least critical>],
  "keyTerms": ["<important terms/synonyms to search for>", ...]
}
Return ONLY the JSON.`;

  try {
    const res = await withKeepAlive(
      '[PLANNING] Generating research specification',
      llmChatFn(sys, `Topic: ${topic}\nSub-questions:\n${subQuestions.map((q, i) => `${i + 1}. ${q}`).join('\n')}`),
      onProgress,
      30_000
    );
    const start = res.indexOf('{');
    const end = res.lastIndexOf('}');
    if (start === -1 || end === -1) return '';
    const slice = res.slice(start, end + 1);
    JSON.parse(slice);
    return slice;
  } catch {
    return '';
  }
}

function nonEmptyStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map(item => item.trim());
}

/** Format research spec JSON as a readable preamble injected into stage brief prompts. */
export function formatSpecPreamble(specJson: string): string {
  try {
    const spec = JSON.parse(specJson);
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return '';
    const lines = ['RESEARCH SPECIFICATION:'];
    if (typeof spec.scope === 'string' && spec.scope.trim()) {
      lines.push(`Scope: ${spec.scope.trim()}`);
    }
    const exclusions = nonEmptyStrings(spec.exclusions);
    if (exclusions.length) lines.push(`Exclusions: ${exclusions.join(', ')}`);
    const criteria = nonEmptyStrings(spec.successCriteria);
    if (criteria.length) {
      lines.push('Success criteria:');
      criteria.forEach(c => lines.push(`  - ${c}`));
    }
    const keyTerms = nonEmptyStrings(spec.keyTerms);
    if (keyTerms.length) lines.push(`Key terms: ${keyTerms.join(', ')}`);
    return lines.length > 1 ? lines.join('\n') + '\n\n' : '';
  } catch {
    return '';
  }
}

/** Reorder sub-questions by the spec's priorityOrder permutation when valid. */
export function applySpecPriorityOrder(subQuestions: string[], researchSpec: string): string[] {
  try {
    const order = JSON.parse(researchSpec || '{}').priorityOrder;
    const isValidPerm = Array.isArray(order)
      && order.length === subQuestions.length
      && [...order].sort((a, b) => a - b).every((v, i) => v === i);
    return isValidPerm ? order.map((i: number) => subQuestions[i]) : subQuestions;
  } catch {
    return subQuestions;
  }
}

function buildReflectSystemPrompt(
  stage: number,
  rounds: number,
  topic: string,
  subQuestions: string[],
  priorOutline: ResearchOutline | null
): string {
  const isFinal = stage >= rounds;
  const outlineBlock = priorOutline
    ? `CURRENT OUTLINE (JSON — update it):\n${JSON.stringify(trimOutline(priorOutline))}`
    : `CURRENT OUTLINE: none yet — CREATE one with 4-8 sections that would structure the definitive report on this topic.`;
  const queryRules = isFinal
    ? '\n- This was the FINAL stage: return "queries": [].'
    : `\n- 3-5 NEW web search queries targeting ONLY: sections with status empty/thin, the openGaps, and unresolved contradictions.\n- Concurrence is not proof — when a key claim rests on one origin, target INDEPENDENT confirmation, not more restatements.`;

  return `You are the research coordinator of a staged investigation of: "${topic}".
Sub-questions: ${subQuestions.map((q, i) => `${i + 1}. ${q}`).join(' | ')}
Stage ${stage} of ${rounds} has just completed. Reflect and produce STRICT JSON.

${outlineBlock}

Rules for the outline update:
- 4-8 sections with descriptive, topic-specific headings (they become the report's section headings).
- PRESERVE existing section "id"s when updating a section (you may merge/split sections, but carry their evidenceNotes over).
- APPEND new evidenceNotes from this stage's brief — short bullets that carry the [anchor_id] citations VERBATIM.
- Set "status" honestly per section: "empty" (no evidence), "thin", "adequate", "rich".

Rules for queries:${queryRules}

Return ONLY this JSON object:
{
  "outline": { "sections": [ { "id": "s1", "heading": "...", "goal": "...", "keyTerms": ["..."], "evidenceNotes": ["... [anchor_id]"], "status": "thin" }, ... ] },
  "handoff": { "establishedFacts": ["... [anchor_id]"], "openGaps": ["..."], "contradictions": ["..."], "focusNext": "1-2 sentences" },
  "queries": ["...", ...]
}`;
}

function describeReflectFailure(e: any): string {
  if (e?.message === 'deadline' || e?.name === 'AbortError') return 'hit the per-call deadline';
  return e?.message || 'failed';
}

/**
 * Per-stage REFLECT — updates the living outline, builds the next-stage handoff,
 * and derives gap-targeted queries from thin sections in one LLM call.
 */
export async function reflectOnStage(
  stage: number,
  rounds: number,
  topic: string,
  subQuestions: string[],
  stageBrief: string,
  priorOutline: ResearchOutline | null,
  llmChatFn: LlmChatFn,
  onProgress?: (status: string) => void
): Promise<ReflectResult | null> {
  const isFinal = stage >= rounds;
  const sys = buildReflectSystemPrompt(stage, rounds, topic, subQuestions, priorOutline);
  try {
    const reflectOutput = await withKeepAlive(
      `[STAGE ${stage}/${rounds}] Reflecting`,
      llmChatFn(sys, `STAGE ${stage} BRIEF:\n\n${stageBrief.slice(0, 8000)}`),
      onProgress,
      30_000
    );
    const parsed = parseReflect(reflectOutput);
    if (!parsed) {
      onProgress?.('[STAGE ' + String(stage) + '/' + String(rounds) + '] \u26a0 Reflect returned unparseable output (' + String(reflectOutput.length) + ' chars) \u2014 outline not updated');
      return null;
    }
    const merged = trimOutline(mergeOutlines(priorOutline, parsed.outline));
    merged.version = stage;
    const queries = !isFinal && parsed.queries.length < 3
      ? [...parsed.queries, ...sectionQueriesFallback(topic, merged)].slice(0, 5)
      : parsed.queries;
    return { outline: merged, handoff: parsed.handoff, queries };
  } catch (e: any) {
    onProgress?.(`[STAGE ${stage}/${rounds}] ⚠ Reflect ${describeReflectFailure(e)} — outline not updated`);
    return null;
  }
}
