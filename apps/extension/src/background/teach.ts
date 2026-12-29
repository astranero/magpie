// ─────────────────────────────────────────────
// /teach — a workspace becomes a course
// ─────────────────────────────────────────────
// Ported from the filesystem `teach` skill, which kept its state in a directory
// (MISSION.md, lessons/*.html, learning-records/). There is no filesystem here,
// so the state maps onto workspace primitives instead:
//
//   MISSION.md        → project.rules   (persistent, injected into every prompt)
//   lessons/*.html    → saved documents (browsable, Drive-synced, revisitable)
//   learning records  → lesson frontmatter (`covers:`), read back to place the
//                       next lesson in the zone of proximal development
//
// Lessons must OUTLIVE the chat. A lesson that only exists as a chat message is
// gone the moment the transcript scrolls, which defeats the point — the learner
// returns to these to review.

import {
  getProject, updateProjectRules, listDocuments, linkDocumentToProject,
  unlinkDocumentFromProject, saveDocument, deleteDocument, getChatHistory,
} from '../lib/db';
import { buildFrontmatter } from '../lib/frontmatter';
import { chatWithCustom } from './llm-client';
import { LLM_CALL_TIMEOUT_MS } from './sw/state';
import {
  MISSION_OPEN,
  MISSION_CLOSE,
  PEDAGOGY,
  PageContext,
  PriorLesson,
  SyllabusStep,
  QuizQuestion,
  Flashcard,
  GradeVerdict,
  GradeResult,
  parseSyllabus,
  nextStep,
  parseQuizBlock,
  parseFlashcards,
  parseGrade,
  parseMissionBlock,
  upsertMissionBlock,
  removeMissionBlock,
  frontmatterField,
  priorLessons,
  nextLessonNumber,
  parseLessonResponse,
  researchSourceText,
  findSyllabus,
  isVagueTopic,
  fallbackSubject,
  buildFlashcardDocument,
  buildSyllabusDocument,
} from './teach-helpers';

export {
  MISSION_OPEN,
  MISSION_CLOSE,
  parseSyllabus,
  nextStep,
  parseQuizBlock,
  parseFlashcards,
  parseGrade,
  parseMissionBlock,
  upsertMissionBlock,
  removeMissionBlock,
  priorLessons,
  nextLessonNumber,
  parseLessonResponse,
  researchSourceText,
  findSyllabus,
  isVagueTopic,
};
export type { PriorLesson, SyllabusStep, QuizQuestion, Flashcard, GradeVerdict, GradeResult };

export interface TeachResult {
  lessonNumber: number;
  title: string;
  docId: string;
  mission: string;
  missionCreated: boolean;
  body: string;
  covers: string;
  /** Interactive quiz for this lesson (may be empty if the model didn't produce one). */
  quiz: QuizQuestion[];
  /** Present only the first time a course syllabus is built — for the "course plan" preview. */
  syllabus?: SyllabusStep[];
  /** True once every syllabus step has a lesson. */
  courseComplete?: boolean;
}

/** Smart deck generation: atomic, recall-forcing cards grounded in the material. */
async function generateFlashcards(topic: string, sourceText: string): Promise<Flashcard[]> {
  const sys =
    'You build an intelligent flashcard deck from the material below for spaced-repetition study.\n\n' +
    'What makes a GOOD card:\n' +
    '- ONE idea per card (atomic). Split a compound fact into several cards.\n' +
    '- Front = a specific question or cue that forces RECALL; Back = the concise answer (1-3 sentences).\n' +
    '- Test understanding, not trivia: prefer why / how / when-to-use / compare / trade-off questions over ' +
    'bare definitions. If the material has numbers, comparisons, or failure modes, make cards that test them.\n' +
    '- Base EVERY card only on the material — never invent facts. No duplicate cards; vary the angle.\n' +
    '- Optionally add a short "hint" that nudges without giving the answer away.\n\n' +
    'Return ONLY a fenced ```json block: an array of 8-20 objects {"front","back","hint"?}. No prose outside the JSON.';
  const user = `TOPIC: ${topic}\n\nMATERIAL:\n${sourceText.slice(0, 16000)}`;
  const raw = await chatWithCustom(sys, [], user, AbortSignal.timeout(LLM_CALL_TIMEOUT_MS));
  return parseFlashcards(raw);
}

async function resolveLastUserTopic(chatId: string): Promise<string> {
  if (!chatId) return '';
  const history = await getChatHistory(chatId).catch(() => []);
  const lastUser = [...history].reverse().find((m: any) => m.role === 'user' && !m.text.startsWith('/'));
  return lastUser ? lastUser.text.trim() : '';
}

async function resolveFlashcardSource(
  docs: Array<{ title: string; content: string }>,
  topic: string,
  chatId: string,
  pageContext?: PageContext | null,
): Promise<{ material: string; subject: string }> {
  let material = researchSourceText(docs);
  let subject = topic;

  // Fallbacks when there's no research yet: the current page, then the chat topic.
  if (material.length < 400 && pageContext?.markdown) {
    material = `# ${pageContext.title}\n\n${pageContext.markdown}`.slice(0, 16000);
    subject = subject || pageContext.title;
  }
  if (!subject) {
    const fromChat = await resolveLastUserTopic(chatId);
    if (fromChat) subject = fromChat.slice(0, 120);
  }
  return { material, subject };
}

async function saveFlashcardDeck(
  projectId: string,
  subject: string,
  cards: Flashcard[],
): Promise<{ title: string; docId: string }> {
  const { title, content } = buildFlashcardDocument(subject, cards);
  const { id } = await saveDocument({
    title, url: '', content,
    capturedAt: new Date().toISOString(), favicon: '', wordCount: cards.length, syncedToDrive: false,
  }, []).catch(() => ({ id: '' } as any));
  if (id) await linkDocumentToProject(projectId, id).catch(() => {});
  return { title, docId: id };
}

/**
 * `/flashcard [topic]` — build a study deck from the workspace's research (or the
 * current page as a fallback), save it to Lore, and return the cards for the
 * in-panel deck player.
 */
export async function handleFlashcards(
  request: Record<string, unknown>,
  pageContext?: PageContext | null,
): Promise<Record<string, unknown>> {
  const projectId = String(request.projectId || '');
  if (!projectId) throw new Error('No workspace selected');

  const rawTopic = String(request.topic || '').trim();
  const topic = isVagueTopic(rawTopic) ? '' : rawTopic;
  const chatId = String(request.chatId || '');
  const docs = await listDocuments(projectId);
  const { material, subject } = await resolveFlashcardSource(docs, topic, chatId, pageContext);

  if (material.trim().length < 200) {
    throw new Error('No study material yet — capture a page or run /deepresearch first, then /flashcard.');
  }

  const cards = await generateFlashcards(subject || fallbackSubject(docs), material);
  if (cards.length < 2) throw new Error("Couldn't build a deck from the material — add more sources and try again.");

  const { title, docId } = await saveFlashcardDeck(projectId, subject, cards);
  return { title, cards, docId };
}

/**
 * Draft a mission from the learner's opening request. The original skill blocks
 * on an interview here; that is right for a coding agent and wrong for a chat
 * box, where a wall of questions before any teaching reads as friction. Instead
 * we commit to an explicit, stated mission and invite correction — the learner
 * sees exactly what was assumed and can redirect in one message.
 */
async function draftMission(topic: string, workspaceTitle: string, pageContext?: PageContext): Promise<string> {
  const sys =
    'You infer a learner\'s real goal from how they describe what they want to learn.\n\n' +
    'Write 2-4 sentences covering: what they want to be able to DO (concrete capability, not ' +
    '"understand X"), the context it will be used in, and the level they are starting from. ' +
    'Where they have not said, make the most probable assumption and state it plainly as an ' +
    'assumption — a stated wrong guess gets corrected, a vague one silently misdirects every ' +
    'later lesson.\n\nReturn ONLY the mission text, no preamble or heading.';
  let user = `Workspace: ${workspaceTitle}\nThey want to learn: ${topic}`;
  if (pageContext) {
    user += `\n\nCURRENT PAGE CONTEXT (the learner asked about this page):\nTitle: ${pageContext.title}\nURL: ${pageContext.url}\nContent:\n${pageContext.markdown.slice(0, 4000)}`;
  }
  const out = await chatWithCustom(sys, [], user, AbortSignal.timeout(LLM_CALL_TIMEOUT_MS));
  return out.trim().slice(0, 1200);
}

/**
 * Infer the learning goal from the RESEARCH the learner collected — the
 * strongest signal of intent. The current browser tab is deliberately ignored
 * here: a learner may be on an unrelated page, and letting it define the course
 * is exactly how a teaching-research workspace produced a Google Workspace course.
 */
async function draftMissionFromResearch(researchText: string, topicHint: string, workspaceTitle: string): Promise<string> {
  const sys =
    'A learner has collected research in a workspace and now wants to LEARN it. Infer their real learning ' +
    'goal from the research material below.\n\nWrite 2-4 sentences: what they want to be able to DO with ' +
    'this material, and the level they are likely starting from. Base it ONLY on the research (and the ' +
    'hint, if given) — do NOT introduce tools, products, or topics that are not in the material. Return ' +
    'ONLY the mission text, no preamble or heading.';
  const user = `Workspace: ${workspaceTitle}\n${topicHint ? `Hint about their focus: ${topicHint}\n` : ''}\nRESEARCH THEY COLLECTED:\n${researchText.slice(0, 10000)}`;
  const out = await chatWithCustom(sys, [], user, AbortSignal.timeout(LLM_CALL_TIMEOUT_MS)).catch(() => '');
  return out.trim().slice(0, 1200) || `Learn and apply the key ideas from the research collected in ${workspaceTitle}.`;
}

/** Ask the model to sequence the research into an easy-steps course. */
async function buildSyllabus(mission: string, sourceText: string): Promise<SyllabusStep[]> {
  const sys =
    'You design a short, well-sequenced course that teaches someone THE MATERIAL BELOW in easy steps, ' +
    'building from fundamentals to the harder ideas. Each step is one finishable lesson.\n\n' +
    'The mission is context for WHY they care, but the course teaches the MATERIAL. If the mission names ' +
    'tools, products, or topics that do NOT appear in the material, IGNORE the mission and teach the ' +
    'material — the material is the source of truth.\n\n' +
    'Return ONLY a fenced ```json block: an array of 3-7 objects {"title","covers","goal"} where "title" ' +
    'names the step, "covers" lists the concepts it teaches (comma-separated), and "goal" is the one ' +
    'concrete thing the learner can DO after it. Order matters: earlier steps must not depend on later ' +
    'ones. No prose outside the JSON.';
  const user = `MATERIAL TO TEACH (their own research — this is what the course covers):\n${sourceText.slice(0, 14000)}\n\nMISSION (context only):\n${mission}`;
  const raw = await chatWithCustom(sys, [], user, AbortSignal.timeout(LLM_CALL_TIMEOUT_MS)).catch(() => '');
  return parseSyllabus(raw);
}

/** A short retrieval-practice quiz for a just-written lesson. Fails soft to []. */
async function generateQuiz(topic: string, lessonTitle: string, lessonBody: string): Promise<QuizQuestion[]> {
  const sys =
    'You write a short retrieval-practice quiz for the lesson below: 3-5 questions that make the learner ' +
    'RECALL, not recognize.\n\nReturn ONLY a fenced ```json block: an array of question objects. Two allowed ' +
    'shapes:\n' +
    '- {"type":"mcq","prompt":"…","options":["…","…","…","…"],"answerIndex":0,"explanation":"why"} — the ' +
    'options MUST be similar in length so the answer cannot be guessed by shape.\n' +
    '- {"type":"open","prompt":"…","modelAnswer":"the concise correct answer","explanation":"what a good ' +
    'answer must contain"}\n' +
    'Mix both shapes. Base every question ONLY on the lesson. No prose outside the JSON.';
  const user = `TOPIC: ${topic}\nLESSON: ${lessonTitle}\n\n${lessonBody.slice(0, 6000)}`;
  const raw = await chatWithCustom(sys, [], user, AbortSignal.timeout(LLM_CALL_TIMEOUT_MS)).catch(() => '');
  return parseQuizBlock(raw);
}

/** Grade a learner's free-text answer against the lesson's reference answer. */
export async function gradeAnswer(prompt: string, modelAnswer: string, userAnswer: string): Promise<GradeResult> {
  const sys =
    "You grade a learner's answer against the reference answer. Be fair: reward correct understanding even " +
    'when the wording differs; never demand exact phrasing.\n\nReply in EXACTLY this format:\n' +
    'VERDICT: correct | partial | incorrect\n' +
    '<one or two sentences: what was right, and the single most important thing to fix or add. Encouraging ' +
    'and specific; do not restate the whole answer.>';
  const user = `QUESTION: ${prompt}\n\nREFERENCE ANSWER: ${modelAnswer}\n\nLEARNER'S ANSWER: ${userAnswer}`;
  const raw = await chatWithCustom(sys, [], user, AbortSignal.timeout(LLM_CALL_TIMEOUT_MS));
  return parseGrade(raw);
}

interface WriteLessonInput {
  mission: string;
  topic: string;
  lessonNumber: number;
  prior: PriorLesson[];
  pageContext?: PageContext;
  step?: SyllabusStep | null;
  sourceText?: string;
}

async function writeLesson(input: WriteLessonInput): Promise<{ title: string; covers: string; body: string }> {
  const { mission, topic, lessonNumber, prior, pageContext, step, sourceText } = input;
  const history = prior.length
    ? prior.map(l => `- Lesson ${l.number}: ${l.title}${l.covers ? ` — covers ${l.covers}` : ''}`).join('\n')
    : '(none yet — this is the first lesson)';

  const sys =
    `You are a teacher writing lesson ${lessonNumber} of an ongoing course. The learner returns to ` +
    `these lessons to review, so write something worth keeping.\n\n${PEDAGOGY}\n\n` +
    `Pitch this lesson at the edge of what they can already do — building on the lessons below without ` +
    `repeating them, and without skipping the rungs in between. If the learner named something specific ` +
    `they want next, teach that.\n\n` +
    `Reply in EXACTLY this format:\n` +
    `TITLE: <short lesson title, no "Lesson N:" prefix>\n` +
    `COVERS: <comma-separated list of everything this lesson actually explains, including points made ` +
    `in passing. Later lessons see only this line, so anything you omit here is liable to be taught ` +
    `again from scratch.>\n` +
    `LESSON:\n` +
    `<the lesson in markdown: open with the one thing they'll be able to do by the end, then the ` +
    `minimum knowledge needed, then a practice section that makes them retrieve rather than re-read, ` +
    `then "## Read next" with one primary source, then one sentence inviting them to ask you follow-ups ` +
    `right here in chat, and finally "## Answers" if the practice had answerable questions. ` +
    `Around 400-700 words — finishable in one sitting.>`;

  // When teaching a syllabus step, the step's goal IS the request; the research
  // material is the ground truth to teach from (report's "AI amplifies docs").
  const stepBlock = step
    ? `THIS STEP OF THE COURSE:\n- Title: ${step.title}\n- Teach: ${step.covers || step.title}\n- By the end they can: ${step.goal || 'apply this step'}\n\n`
    : '';
  const materialBlock = sourceText
    ? `\n\nMATERIAL (teach FROM this — it is the learner's own research; use its specifics, do not rely on your own recall):\n${sourceText.slice(0, 8000)}`
    : '';
  const pageBlock = pageContext
    ? `\n\nCURRENT PAGE CONTEXT (the learner asked about this page — write the lesson around it):\nTitle: ${pageContext.title}\nURL: ${pageContext.url}\nContent:\n${pageContext.markdown.slice(0, 4000)}`
    : '';
  const requestText = step ? (step.goal || step.title) : (topic || '(no specific request — choose the best next lesson)');
  const user =
    `MISSION (why they are learning this):\n${mission}\n\n` +
    stepBlock +
    `LESSONS SO FAR:\n${history}\n\n` +
    `THIS REQUEST: ${requestText}` +
    pageBlock +
    materialBlock;

  const raw = await chatWithCustom(sys, [], user, AbortSignal.timeout(LLM_CALL_TIMEOUT_MS));
  const parsed = parseLessonResponse(raw);
  if (!parsed) throw new Error('Lesson generation failed — the model did not return a usable lesson');
  return parsed;
}

async function resetCourse(projectId: string, projectRules?: string): Promise<Record<string, unknown>> {
  await updateProjectRules(projectId, removeMissionBlock(projectRules));
  const docs = await listDocuments(projectId);
  let deleted = 0;
  let failed = 0;
  for (const d of docs) {
    const type = frontmatterField(d.content, 'type');
    if (type === 'syllabus' || type === 'lesson') {
      try {
        await deleteDocument(d.id);
        await unlinkDocumentFromProject(projectId, d.id);
        deleted++;
      } catch {
        failed++;
      }
    }
  }
  return {
    reset: failed === 0,
    deleted,
    ...(failed > 0 ? { error: `Failed to delete ${failed} course document(s)` } : {}),
  } as unknown as Record<string, unknown>;
}

async function ensureCourseMission(
  projectId: string,
  project: { title?: string; rules?: string },
  sourceText: string,
  topic: string,
  pageContext?: PageContext | null,
): Promise<{ mission: string; missionCreated: boolean }> {
  const existing = parseMissionBlock(project.rules);
  if (existing) return { mission: existing, missionCreated: false };

  const workspaceTitle = project.title || 'this workspace';
  let mission: string;
  if (sourceText.length > 400) {
    // Ground the mission in the RESEARCH, not the current tab — the research is
    // what they want to learn; the page they happen to be on is incidental.
    mission = await draftMissionFromResearch(sourceText, topic, workspaceTitle);
  } else {
    if (!topic) {
      throw new Error('Tell me what you want to learn — e.g. `/teach spaced repetition for language learning`');
    }
    mission = await draftMission(topic, workspaceTitle, pageContext || undefined);
  }
  const latestProject = await getProject(projectId);
  await updateProjectRules(projectId, upsertMissionBlock(latestProject?.rules ?? project.rules, mission));
  return { mission, missionCreated: true };
}

async function ensureCourseSyllabus(
  projectId: string,
  docs: Array<{ title: string; content: string }>,
  mission: string,
  sourceText: string,
): Promise<{ syllabus: SyllabusStep[]; syllabusJustBuilt?: SyllabusStep[] }> {
  const existing = findSyllabus(docs);
  if (existing.length > 0 || sourceText.length <= 400) return { syllabus: existing };

  const built = await buildSyllabus(mission, sourceText);
  if (built.length < 2) return { syllabus: existing };

  const content = buildSyllabusDocument(built);
  const { id } = await saveDocument({
    title: 'Course plan', url: '', content,
    capturedAt: new Date().toISOString(), favicon: '', wordCount: built.length, syncedToDrive: false,
  }, []).catch(() => ({ id: '' } as any));
  if (id) await linkDocumentToProject(projectId, id).catch(() => {});
  return { syllabus: built, syllabusJustBuilt: built };
}

async function persistLessonDoc(
  projectId: string,
  lessonNumber: number,
  lesson: { title: string; covers: string; body: string },
): Promise<string> {
  const docTitle = `Lesson ${lessonNumber}: ${lesson.title}`;
  const wordCount = lesson.body.split(/\s+/).filter(Boolean).length;
  const content = buildFrontmatter({
    title: docTitle,
    type: 'lesson',
    wordCount,
    extra: { lesson: lessonNumber, covers: lesson.covers },
  }) + lesson.body;

  const { id: docId } = await saveDocument({
    title: docTitle,
    url: '',
    content,
    capturedAt: new Date().toISOString(),
    favicon: '',
    wordCount,
    syncedToDrive: false,
  }, []);
  await linkDocumentToProject(projectId, docId);
  return docId;
}

async function resolveTeachTopic(rawTopic: string, chatId: string): Promise<string> {
  // "/teach about this topic" points at the research, not the literal words —
  // drop a vague arg so it can't misdirect the mission.
  const topic = isVagueTopic(rawTopic) ? '' : rawTopic;
  if (topic) return topic;
  return resolveLastUserTopic(chatId);
}

interface DeliverLessonInput {
  projectId: string;
  mission: string;
  missionCreated: boolean;
  topic: string;
  lessonNumber: number;
  prior: PriorLesson[];
  pageContext?: PageContext | null;
  step: SyllabusStep | null;
  sourceText: string;
  syllabusJustBuilt?: SyllabusStep[];
}

async function deliverNextLesson(input: DeliverLessonInput): Promise<TeachResult> {
  const { projectId, mission, missionCreated, topic, lessonNumber, prior, pageContext, step, sourceText, syllabusJustBuilt } = input;
  const lesson = await writeLesson({
    mission, topic, lessonNumber, prior,
    pageContext: !step && sourceText.length <= 400 ? (pageContext || undefined) : undefined,
    step,
    sourceText: sourceText || undefined,
  });
  const quizTopic = topic || step?.title || lesson.title;
  const quiz = await generateQuiz(quizTopic, lesson.title, lesson.body);
  const docId = await persistLessonDoc(projectId, lessonNumber, lesson);

  return {
    lessonNumber, title: lesson.title, docId, mission, missionCreated,
    body: lesson.body, covers: lesson.covers, quiz, syllabus: syllabusJustBuilt,
  };
}

const projectTeachLocks = new Map<string, Promise<void>>();

async function withProjectTeachLock<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
  const prev = projectTeachLocks.get(projectId) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => { release = resolve; });
  projectTeachLocks.set(projectId, next);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (projectTeachLocks.get(projectId) === next) projectTeachLocks.delete(projectId);
  }
}

async function runTeachForProject(
  projectId: string,
  request: Record<string, unknown>,
  pageContext?: PageContext | null,
): Promise<Record<string, unknown>> {
  const project = await getProject(projectId);
  if (!project) throw new Error('Workspace not found');

  const rawTopic = String(request.topic || '').trim();
  // `/teach reset` — wipe the course (mission + syllabus + lessons) so the NEXT
  // /teach rebuilds from the workspace's research.
  if (rawTopic.toLowerCase() === 'reset') return resetCourse(projectId, project.rules);

  const topic = await resolveTeachTopic(rawTopic, String(request.chatId || ''));
  const docs = await listDocuments(projectId);
  const prior = priorLessons(docs);
  const lessonNumber = nextLessonNumber(prior);
  const sourceText = researchSourceText(docs);

  const { mission, missionCreated } = await ensureCourseMission(projectId, project, sourceText, topic, pageContext);
  const { syllabus, syllabusJustBuilt } = await ensureCourseSyllabus(projectId, docs, mission, sourceText);

  const step = nextStep(prior, syllabus);
  if (syllabus.length > 0 && !step) {
    return {
      lessonNumber, title: '', docId: '', mission, missionCreated, covers: '', quiz: [],
      courseComplete: true,
      body: `You've completed all ${syllabus.length} steps of this course 🎉 Ask me anything you want to go deeper on, or start a new topic with \`/teach\`.`,
    } satisfies TeachResult as unknown as Record<string, unknown>;
  }

  const result = await deliverNextLesson({
    projectId, mission, missionCreated, topic, lessonNumber,
    prior, pageContext, step, sourceText, syllabusJustBuilt,
  });
  return result as unknown as Record<string, unknown>;
}

/**
 * `/teach <topic>` — establish the mission on first use, then write and SAVE the
 * next lesson into this workspace.
 */
export async function handleTeach(
  request: Record<string, unknown>,
  pageContext?: PageContext | null,
): Promise<Record<string, unknown>> {
  const projectId = String(request.projectId || '');
  if (!projectId) throw new Error('No workspace selected');
  return withProjectTeachLock(projectId, () => runTeachForProject(projectId, request, pageContext));
}
