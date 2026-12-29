// ─────────────────────────────────────────────
// Pure parsing, formatting & pedagogy helpers for teach.ts
// ─────────────────────────────────────────────

import { buildFrontmatter, splitFrontmatter } from '../lib/frontmatter';

/** Delimited so a mission can be rewritten without clobbering the user's own
 *  workspace rules, which live in the same field and are theirs, not ours. */
export const MISSION_OPEN = '<!-- magpie:mission -->';
export const MISSION_CLOSE = '<!-- /magpie:mission -->';
export const SYLLABUS_OPEN = '<!-- magpie:syllabus -->';

export interface PageContext {
  title: string;
  url: string;
  markdown: string;
}

export interface PriorLesson { number: number; title: string; covers: string }

/** One step of a course syllabus built from the workspace's research. */
export interface SyllabusStep { n: number; title: string; covers: string; goal: string }

/** One interactive quiz question. `mcq` is checked locally; `open` is LLM-graded. */
export interface QuizQuestion {
  type: 'mcq' | 'open';
  prompt: string;
  options?: string[];     // mcq: the choices
  answerIndex?: number;   // mcq: index into options
  modelAnswer?: string;   // open: the reference answer to grade against / reveal
  explanation?: string;   // why the answer is right (shown after submit)
}

/** One flashcard: a recall cue (front) and its answer (back). */
export interface Flashcard { front: string; back: string; hint?: string }

export type GradeVerdict = 'correct' | 'partial' | 'incorrect';
export interface GradeResult { verdict: GradeVerdict; feedback: string }

export const PEDAGOGY = `
Teaching principles — these are what separate a lesson from a lecture:

- Aim at STORAGE strength, not fluency. Re-reading feels like learning and isn't; the
  learner walks away confident and empty-handed. Build retention through desirable
  difficulty: make them retrieve from memory rather than recognize.
- ONE tangible win per lesson. Working memory is small, and a lesson that teaches three
  things usually teaches none. Short and finishable beats comprehensive.
- Ground every lesson in the mission. Untethered from why they care, lessons drift
  abstract and the learner cannot tell what to do next.
- Teach only the knowledge the skill requires, then make them practise it. For
  acquisition difficulty is the enemy — it eats the working memory needed to understand.
  For practice difficulty is the tool — effortful retrieval is what makes it stick.
- Cite sources for factual claims, and recommend ONE high-quality primary source to read
  or watch. Do not rely on your own recall for facts a learner will build on.
- If you write quiz options, make them the same length. Unequal lengths let the learner
  pattern-match the answer instead of knowing it, which tests nothing.
- Never put answers where the learner can see them while reading the question. An answer
  in view turns retrieval back into recognition and the practice stops working. Put them
  at the very end under a "## Answers" heading, after the source recommendation.
- Stay inside the one win. Material that belongs to the NEXT lesson should be left for it —
  a lesson that previews the sequel spoils it and leaves the sequel with nothing to teach.
  Name the boundary instead ("we'll cover the write cost next time") when it helps.
- Write plain markdown. LaTeX renders as raw source here, so write "O(log n)", not "$O(\\log n)$".
  Use \`##\` for section headings consistently.
`.trim();

/** Extract the bodies of ```json / ``` fenced code blocks, in order. */
export function fencedBlocks(raw: string): string[] {
  const out: string[] = [];
  const re = /```(?:json)?\s*([\s\S]*?)```/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw || '')) !== null) out.push(m[1].trim());
  return out;
}

function tryParseJsonArray(block: string, wrapperKey: string): unknown[] | null {
  try {
    const parsed = JSON.parse(block);
    if (Array.isArray(parsed)) return parsed;
    return Array.isArray(parsed?.[wrapperKey]) ? parsed[wrapperKey] : null;
  } catch {
    return null;
  }
}

/** Iterate fenced JSON blocks until one parses to an array and yields a non-null extraction. */
export function extractFromFencedBlocks<T>(
  raw: string,
  wrapperKey: string,
  extract: (arr: unknown[]) => T[] | null,
): T[] {
  for (const block of fencedBlocks(raw)) {
    const arr = tryParseJsonArray(block, wrapperKey);
    if (!arr) continue;
    const result = extract(arr);
    if (result) return result;
  }
  return [];
}

function normalizeSyllabusStep(s: any, n: number): SyllabusStep | null {
  if (!s || typeof s.title !== 'string' || !s.title.trim()) return null;
  return {
    n,
    title: s.title.trim().slice(0, 120),
    covers: String(s.covers ?? '').trim().slice(0, 300),
    goal: String(s.goal ?? '').trim().slice(0, 300),
  };
}

/**
 * Parse a syllabus from LLM output (or a saved syllabus doc): the first fenced
 * JSON block that is an array (or `{steps:[…]}`) of `{title, covers, goal}`.
 * Steps are renumbered by order so `n` is always dense and 1-based. Returns []
 * on anything malformed — the caller then falls back to un-syllabused teaching.
 */
export function parseSyllabus(raw: string): SyllabusStep[] {
  return extractFromFencedBlocks(raw, 'steps', (arr) => {
    const out: SyllabusStep[] = [];
    for (const item of arr) {
      const step = normalizeSyllabusStep(item, out.length + 1);
      if (step) out.push(step);
    }
    return out.length >= 2 ? out.slice(0, 8) : null;
  });
}

function normalizeMcqQuestion(q: any, prompt: string, explanation?: string): QuizQuestion | null {
  if (!Array.isArray(q.options) || !Number.isInteger(q.answerIndex)) return null;
  const rawOptions: unknown[] = q.options.slice(0, 6);
  const tagged = rawOptions
    .map((o, i) => ({
      text: typeof o === 'string'
        ? o.trim()
        : (typeof o === 'number' && Number.isFinite(o) ? String(o) : ''),
      isAnswer: i === q.answerIndex,
    }))
    .filter((item) => item.text.length > 0);
  const answerIndex = tagged.findIndex((item) => item.isAnswer);
  if (tagged.length < 2 || answerIndex === -1) return null;
  return { type: 'mcq', prompt, options: tagged.map((item) => item.text), answerIndex, explanation };
}

function normalizeOpenQuestion(q: any, prompt: string, explanation?: string): QuizQuestion | null {
  const raw = typeof q.modelAnswer === 'string'
    ? q.modelAnswer
    : (typeof q.answer === 'string' ? q.answer : '');
  const modelAnswer = raw.trim();
  if (!modelAnswer) return null;
  return { type: 'open', prompt, modelAnswer: modelAnswer.slice(0, 800), explanation };
}

/** Validate + normalize one quiz question; null if unusable. */
export function normalizeQuestion(q: any): QuizQuestion | null {
  if (!q || typeof q.prompt !== 'string' || !q.prompt.trim()) return null;
  const prompt = q.prompt.trim().slice(0, 500);
  const explanation = typeof q.explanation === 'string' ? q.explanation.trim().slice(0, 500) : undefined;
  if (q.type === 'mcq') return normalizeMcqQuestion(q, prompt, explanation);
  return normalizeOpenQuestion(q, prompt, explanation);
}

function parseNormalizedBlocks<T>(
  raw: string,
  wrapperKey: string,
  normalize: (item: any) => T | null,
  minCount: number,
  maxCount: number,
): T[] {
  return extractFromFencedBlocks(raw, wrapperKey, (arr) => {
    const out = arr.map(normalize).filter(Boolean) as T[];
    return out.length >= minCount ? out.slice(0, maxCount) : null;
  });
}

/**
 * Parse the quiz JSON block out of a model reply. Fails soft to [] so a lesson
 * is still delivered when the model omits or mangles the block — the quiz is a
 * bonus, never a gate on teaching.
 */
export function parseQuizBlock(raw: string): QuizQuestion[] {
  return parseNormalizedBlocks(raw, 'questions', normalizeQuestion, 1, 6);
}

function normalizeFlashcard(c: any): Flashcard | null {
  if (!c || typeof c.front !== 'string' || typeof c.back !== 'string') return null;
  const front = c.front.trim();
  const back = c.back.trim();
  if (!front || !back) return null;
  const rawHint = typeof c.hint === 'string' ? c.hint.trim() : '';
  return {
    front: front.slice(0, 300),
    back: back.slice(0, 800),
    hint: rawHint ? rawHint.slice(0, 200) : undefined,
  };
}

/** Parse a flashcard deck from a model reply's fenced JSON. Fails soft to []. */
export function parseFlashcards(raw: string): Flashcard[] {
  return parseNormalizedBlocks(raw, 'cards', normalizeFlashcard, 2, 40);
}

/** Parse the grader's reply: "VERDICT: correct|partial|incorrect" + a why line. */
export function parseGrade(raw: string): GradeResult {
  const v = /verdict:\s*(correct|partial|incorrect)/i.exec(raw || '');
  const verdict = (v?.[1]?.toLowerCase() as GradeVerdict) || 'partial';
  const feedback = (raw || '')
    .replace(/^\s*verdict:.*$/im, '')
    .replace(/```[\s\S]*?```/g, '')
    .trim()
    .slice(0, 600) || 'No feedback returned.';
  return { verdict, feedback };
}

/** Pull the mission out of a workspace's rules, if a course was started here. */
export function parseMissionBlock(rules: string | undefined): string | null {
  if (!rules) return null;
  const start = rules.indexOf(MISSION_OPEN);
  const end = rules.indexOf(MISSION_CLOSE);
  if (start === -1 || end === -1 || end < start) return null;
  const body = rules.slice(start + MISSION_OPEN.length, end).trim();
  return body || null;
}

/**
 * Write the mission into the rules, replacing any previous one. Anything the
 * user wrote themselves is preserved verbatim — their rules are not ours to
 * rewrite, and silently dropping them would be a nasty surprise.
 */
export function upsertMissionBlock(rules: string | undefined, mission: string): string {
  const block = `${MISSION_OPEN}\n${mission.trim()}\n${MISSION_CLOSE}`;
  const existing = rules || '';
  const start = existing.indexOf(MISSION_OPEN);
  const end = existing.indexOf(MISSION_CLOSE);
  if (start !== -1 && end !== -1 && end > start) {
    return (existing.slice(0, start) + block + existing.slice(end + MISSION_CLOSE.length)).trim();
  }
  return existing.trim() ? `${existing.trim()}\n\n${block}` : block;
}

/** Strip the mission block from a workspace's rules, leaving the user's own. */
export function removeMissionBlock(rules: string | undefined): string {
  const existing = rules || '';
  const start = existing.indexOf(MISSION_OPEN);
  const end = existing.indexOf(MISSION_CLOSE);
  if (start === -1 || end === -1 || end < start) return existing.trim();
  return (existing.slice(0, start) + existing.slice(end + MISSION_CLOSE.length)).replace(/\n{3,}/g, '\n\n').trim();
}

/** Read a single frontmatter field. Tolerates quoted and bare values. */
export function frontmatterField(content: string, key: string): string {
  if (!key) return '';
  const { yaml } = splitFrontmatter(content || '');
  if (!yaml) return '';
  const prefix = `${key}:`;
  for (const line of yaml.split(/\r?\n/)) {
    if (!line.startsWith(prefix)) continue;
    const value = line.slice(prefix.length).trim();
    if (!value) continue;
    return value.replace(/^["']|["']$/g, '');
  }
  return '';
}

/**
 * Lessons already taught in this workspace, oldest first. Drives both the
 * numbering and the zone of proximal development — you cannot pitch the next
 * lesson correctly without knowing what the learner already has.
 */
export function priorLessons(docs: Array<{ title: string; content: string }>): PriorLesson[] {
  return docs
    .filter(d => frontmatterField(d.content, 'type') === 'lesson')
    .map(d => ({
      number: parseInt(frontmatterField(d.content, 'lesson') || '0', 10) || 0,
      title: d.title.replace(/^Lesson\s+\d+:\s*/i, '').trim() || d.title,
      covers: frontmatterField(d.content, 'covers'),
    }))
    .sort((a, b) => a.number - b.number);
}

export function nextLessonNumber(prior: PriorLesson[]): number {
  return prior.reduce((max, l) => Math.max(max, l.number), 0) + 1;
}

/** The next step to teach = the one whose number matches the next lesson. */
export function nextStep(prior: PriorLesson[], steps: SyllabusStep[]): SyllabusStep | null {
  if (steps.length === 0) return null;
  const n = nextLessonNumber(prior);
  return steps.find(s => s.n === n) ?? null;
}

/** Split the model's reply into its title, what it covers, and the lesson body. */
export function parseLessonResponse(raw: string): { title: string; covers: string; body: string } | null {
  const titleMatch = /^TITLE:\s*(.+)$/m.exec(raw);
  const coversMatch = /^COVERS:\s*(.+)$/m.exec(raw);
  const bodyMatch = /^LESSON:\s*$/m.exec(raw);
  if (!titleMatch || !bodyMatch) return null;
  const body = raw.slice(bodyMatch.index + bodyMatch[0].length).trim();
  if (body.length < 120) return null;   // a lesson this short taught nothing
  return {
    title: titleMatch[1].trim().slice(0, 120),
    covers: (coversMatch?.[1] || '').trim().slice(0, 200),
    body,
  };
}

/**
 * Concatenated text of the workspace's RESEARCH (captures, reports) — never
 * lessons/syllabus. A course is built from what we actually gathered, so the
 * model teaches the material and cites it rather than relying on its own recall.
 */
export function researchSourceText(docs: Array<{ title: string; content: string }>, cap = 14000): string {
  const parts: string[] = [];
  for (const d of docs) {
    const type = frontmatterField(d.content, 'type');
    if (type === 'lesson' || type === 'syllabus') continue;
    const body = splitFrontmatter(d.content).body.trim();
    if (body.length < 40) continue;
    parts.push(`# ${d.title}\n\n${body}`);
    if (parts.join('\n\n').length > cap) break;
  }
  return parts.join('\n\n---\n\n').slice(0, cap);
}

/** The saved course syllabus for this workspace, if one was built. */
export function findSyllabus(docs: Array<{ title: string; content: string }>): SyllabusStep[] {
  const doc = docs.find(d => frontmatterField(d.content, 'type') === 'syllabus');
  return doc ? parseSyllabus(doc.content) : [];
}

/**
 * A vague reference ("about this topic", "this", "it") is not a real subject —
 * it points at "what we've been doing here", i.e. the workspace's research.
 * Treat it as unspecified so the research drives the course, not the literal words.
 */
export function isVagueTopic(t: string): boolean {
  const s = (t || '').trim();
  if (!s) return true;
  return /^(about\s+)?(this|that|it|these|those|the)(\s+(topic|research|report|subject|stuff|thing|material|paper|study))?[.?!]*$/i.test(s);
}

/** Small helper: a readable subject when nothing else is known. */
export function fallbackSubject(docs: Array<{ title: string }>): string {
  return docs[0]?.title?.slice(0, 60) || 'this workspace';
}

export function buildFlashcardDocument(subject: string, cards: Flashcard[]): { title: string; content: string } {
  const title = `Flashcards: ${(subject || 'Study deck').slice(0, 80)}`;
  const body = `# ${title}\n\n${cards.map((c, i) => `**${i + 1}. ${c.front}**\n\n${c.back}`).join('\n\n')}\n\n\`\`\`json\n${JSON.stringify(cards)}\n\`\`\`\n`;
  const content = buildFrontmatter({ title, type: 'flashcards', wordCount: cards.length }) + body;
  return { title, content };
}

export function buildSyllabusDocument(steps: SyllabusStep[]): string {
  const body = `${SYLLABUS_OPEN}\n\n# Course plan\n\n${steps.map(s => `${s.n}. **${s.title}** — ${s.covers || s.goal}`).join('\n')}\n\n\`\`\`json\n${JSON.stringify(steps)}\n\`\`\`\n`;
  return buildFrontmatter({ title: 'Course plan', type: 'syllabus', wordCount: steps.length }) + body;
}
