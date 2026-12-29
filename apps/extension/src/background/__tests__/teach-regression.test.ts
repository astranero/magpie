import { describe, it, expect, vi, beforeEach } from 'vitest';
import { buildFrontmatter } from '../../lib/frontmatter';

const mocks = vi.hoisted(() => ({
  getProject: vi.fn(),
  updateProjectRules: vi.fn(),
  listDocuments: vi.fn(),
  linkDocumentToProject: vi.fn(),
  unlinkDocumentFromProject: vi.fn(),
  saveDocument: vi.fn(),
  deleteDocument: vi.fn(),
  getChatHistory: vi.fn(),
  chatWithCustom: vi.fn(),
}));

vi.mock('../../lib/db', () => ({
  getProject: (...a: unknown[]) => mocks.getProject(...a),
  updateProjectRules: (...a: unknown[]) => mocks.updateProjectRules(...a),
  listDocuments: (...a: unknown[]) => mocks.listDocuments(...a),
  linkDocumentToProject: (...a: unknown[]) => mocks.linkDocumentToProject(...a),
  unlinkDocumentFromProject: (...a: unknown[]) => mocks.unlinkDocumentFromProject(...a),
  saveDocument: (...a: unknown[]) => mocks.saveDocument(...a),
  deleteDocument: (...a: unknown[]) => mocks.deleteDocument(...a),
  getChatHistory: (...a: unknown[]) => mocks.getChatHistory(...a),
}));

vi.mock('../llm-client', () => ({
  chatWithCustom: (...a: unknown[]) => mocks.chatWithCustom(...a),
}));

import { handleTeach, handleFlashcards, gradeAnswer, MISSION_OPEN, MISSION_CLOSE } from '../teach';

const LONG_RESEARCH_BODY =
  'Spaced repetition schedules reviews right before the forgetting curve drops below target retention. '.repeat(8);

function makeResearchDoc(title = 'Memory Research') {
  return {
    id: 'res-1',
    title,
    content: buildFrontmatter({ title, type: 'web-capture', wordCount: 120 }) + LONG_RESEARCH_BODY,
  };
}

function makeLessonReply(title: string): string {
  return `TITLE: ${title}\nCOVERS: core concepts\nLESSON:\n## Goal\n${'Detailed lesson prose covering retrieval practice. '.repeat(6)}`;
}

describe('teach.ts regressions (FILE-11)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getProject.mockResolvedValue({ id: 'proj-1', title: 'Study Space', rules: '' });
    mocks.updateProjectRules.mockResolvedValue(undefined);
    mocks.listDocuments.mockResolvedValue([]);
    mocks.linkDocumentToProject.mockResolvedValue(undefined);
    mocks.unlinkDocumentFromProject.mockResolvedValue(undefined);
    mocks.saveDocument.mockResolvedValue({ id: 'saved-doc-1' });
    mocks.deleteDocument.mockResolvedValue(undefined);
    mocks.getChatHistory.mockResolvedValue([]);
  });

  it('FILE-11-03 & FILE-11-05: handleFlashcards propagates provider errors and passes an AbortSignal timeout', async () => {
    mocks.listDocuments.mockResolvedValue([makeResearchDoc()]);
    mocks.chatWithCustom.mockRejectedValueOnce(new Error('Provider rejected the API key (401)'));

    await expect(handleFlashcards({ projectId: 'proj-1', topic: 'memory' }))
      .rejects.toThrow('Provider rejected the API key (401)');

    expect(mocks.chatWithCustom).toHaveBeenCalledTimes(1);
    const signal = mocks.chatWithCustom.mock.calls[0][3];
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  it('FILE-11-01 & FILE-11-02: research-grounded lessons omit unrelated pageContext and keep sourceText when syllabus falls back', async () => {
    mocks.getProject.mockResolvedValue({
      id: 'proj-1',
      title: 'Memory Lab',
      rules: `${MISSION_OPEN}\nApply spaced repetition.\n${MISSION_CLOSE}`,
    });
    mocks.listDocuments.mockResolvedValue([makeResearchDoc()]);

    mocks.chatWithCustom
      // buildSyllabus returns malformed output -> step is null (un-syllabused fallback)
      .mockResolvedValueOnce('not a valid syllabus')
      // writeLesson
      .mockResolvedValueOnce(makeLessonReply('Forgetting Curves'))
      // generateQuiz
      .mockResolvedValueOnce('no quiz');

    const unrelatedTab = {
      title: 'Google Workspace Pricing',
      url: 'https://workspace.google.com/pricing',
      markdown: 'Enterprise plans start at $12/user/month.',
    };

    const res = await handleTeach({ projectId: 'proj-1', topic: '' }, unrelatedTab);
    expect(res.title).toBe('Forgetting Curves');

    const writeLessonCall = mocks.chatWithCustom.mock.calls[1];
    const lessonUserPrompt = String(writeLessonCall[2]);
    expect(lessonUserPrompt).not.toContain('CURRENT PAGE CONTEXT');
    expect(lessonUserPrompt).not.toContain('Google Workspace Pricing');
    expect(lessonUserPrompt).toContain('MATERIAL (teach FROM this');
    expect(lessonUserPrompt).toContain('forgetting curve');
    // Every LLM call receives a timeout AbortSignal
    for (const call of mocks.chatWithCustom.mock.calls) {
      expect(call[3]).toBeInstanceOf(AbortSignal);
    }
  });

  it('FILE-11-01: forwards pageContext when no workspace research or syllabus is present', async () => {
    mocks.getProject.mockResolvedValue({
      id: 'proj-1',
      title: 'Fresh Space',
      rules: `${MISSION_OPEN}\nLearn CSS Grid.\n${MISSION_CLOSE}`,
    });
    mocks.listDocuments.mockResolvedValue([]);
    mocks.chatWithCustom
      .mockResolvedValueOnce(makeLessonReply('Grid Tracks'))
      .mockResolvedValueOnce('');

    const activeTab = {
      title: 'MDN CSS Grid',
      url: 'https://developer.mozilla.org/en-US/docs/Web/CSS/CSS_grid_layout',
      markdown: 'CSS Grid Layout excels at dividing a page into major regions.',
    };

    await handleTeach({ projectId: 'proj-1', topic: 'grid tracks' }, activeTab);
    const lessonUserPrompt = String(mocks.chatWithCustom.mock.calls[0][2]);
    expect(lessonUserPrompt).toContain('CURRENT PAGE CONTEXT');
    expect(lessonUserPrompt).toContain('MDN CSS Grid');
  });

  it('FILE-11-04: serializes concurrent handleTeach calls per projectId and preserves concurrent project.rules edits', async () => {
    const projectState = { id: 'proj-1', title: 'Rust Course', rules: 'Keep answers concise.' };
    const storedDocs: Array<{ id: string; title: string; content: string }> = [];
    let docSeq = 0;

    mocks.getProject.mockImplementation(async () => ({ ...projectState }));
    mocks.updateProjectRules.mockImplementation(async (_id: string, rules: string) => {
      projectState.rules = rules;
    });
    mocks.listDocuments.mockImplementation(async () => [...storedDocs]);
    mocks.saveDocument.mockImplementation(async (doc: { title: string; content: string }) => {
      const id = `doc-${++docSeq}`;
      storedDocs.push({ id, title: doc.title, content: doc.content });
      return { id };
    });

    let resolveMission!: (val: string) => void;
    const missionPromise = new Promise<string>((r) => { resolveMission = r; });

    mocks.chatWithCustom
      // Run 1: draftMission (delayed so we can simulate a concurrent rule edit + second /teach call)
      .mockImplementationOnce(async () => missionPromise)
      // Run 1: writeLesson (Lesson 1)
      .mockResolvedValueOnce(makeLessonReply('Ownership Basics'))
      // Run 1: generateQuiz
      .mockResolvedValueOnce('')
      // Run 2: writeLesson (Lesson 2 — mission already exists!)
      .mockResolvedValueOnce(makeLessonReply('Borrowing Rules'))
      // Run 2: generateQuiz
      .mockResolvedValueOnce('');

    const p1 = handleTeach({ projectId: 'proj-1', topic: 'Rust ownership' });
    const p2 = handleTeach({ projectId: 'proj-1', topic: 'next' });

    // Simulate user editing workspace rules while draftMission LLM call is in flight.
    await vi.waitFor(() => expect(mocks.chatWithCustom).toHaveBeenCalledTimes(1));
    projectState.rules = 'Keep answers concise.\nAlways include runnable code.';
    resolveMission('Write safe Rust memory-management code.');

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.lessonNumber).toBe(1);
    expect(r2.lessonNumber).toBe(2);
    expect(r1.missionCreated).toBe(true);
    expect(r2.missionCreated).toBe(false);
    expect(projectState.rules).toContain('Always include runnable code.');
    expect(projectState.rules).toContain('Write safe Rust memory-management code.');
  });

  it('FILE-11-05: gradeAnswer passes an AbortSignal timeout to chatWithCustom', async () => {
    mocks.chatWithCustom.mockResolvedValueOnce('VERDICT: correct\nSpot on.');
    const res = await gradeAnswer('What is X?', 'X is Y', 'Y');
    expect(res.verdict).toBe('correct');
    expect(mocks.chatWithCustom.mock.calls[0][3]).toBeInstanceOf(AbortSignal);
  });

  it('FILE-11-06: resetCourse propagates updateProjectRules errors and accurately counts deletions + unlinks', async () => {
    mocks.getProject.mockResolvedValue({
      id: 'proj-1',
      title: 'Course',
      rules: `User rule.\n\n${MISSION_OPEN}\nOld mission\n${MISSION_CLOSE}`,
    });
    mocks.updateProjectRules.mockRejectedValueOnce(new Error('DB write failed'));

    await expect(handleTeach({ projectId: 'proj-1', topic: 'reset' })).rejects.toThrow('DB write failed');

    mocks.updateProjectRules.mockResolvedValueOnce(undefined);
    mocks.listDocuments.mockResolvedValueOnce([
      { id: 'lesson-1', title: 'Lesson 1: A', content: buildFrontmatter({ title: 'Lesson 1: A', type: 'lesson' }) + 'body' },
      { id: 'syllabus-1', title: 'Course plan', content: buildFrontmatter({ title: 'Course plan', type: 'syllabus' }) + 'body' },
      { id: 'capture-1', title: 'Research', content: buildFrontmatter({ title: 'Research', type: 'web-capture' }) + 'body' },
    ]);
    mocks.deleteDocument
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('delete failed'));

    const res = await handleTeach({ projectId: 'proj-1', topic: 'reset' });
    expect(res.deleted).toBe(1);
    expect(res.reset).toBe(false);
    expect(mocks.unlinkDocumentFromProject).toHaveBeenCalledTimes(1);
    expect(mocks.unlinkDocumentFromProject).toHaveBeenCalledWith('proj-1', 'lesson-1');
  });
});
