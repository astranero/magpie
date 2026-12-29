import { describe, it, expect } from 'vitest';
import {
  frontmatterField,
  normalizeQuestion,
  parseQuizBlock,
  priorLessons,
  researchSourceText,
} from '../teach-helpers';

describe('frontmatterField ReDoS and literal-key regressions', () => {
  it('reads bare, double-quoted, and single-quoted values across LF and CRLF', () => {
    const lf = '---\ntitle: "Lesson 1: Ownership"\ntype: lesson\nlesson: 2\ncovers: \'borrowing, lifetimes\'\n---\nbody';
    expect(frontmatterField(lf, 'type')).toBe('lesson');
    expect(frontmatterField(lf, 'lesson')).toBe('2');
    expect(frontmatterField(lf, 'title')).toBe('Lesson 1: Ownership');
    expect(frontmatterField(lf, 'covers')).toBe('borrowing, lifetimes');

    const crlf = '---\r\ntype: syllabus\r\nword_count: 5\r\n---\r\n';
    expect(frontmatterField(crlf, 'type')).toBe('syllabus');
    expect(frontmatterField(crlf, 'word_count')).toBe('5');
  });

  it('treats regex metacharacters in key literally without throwing or catastrophic backtracking', () => {
    const content = '---\na.b: literal-dot\naxb: wrong-match\nfoo[0]: bracket-val\n---\n';
    // Previously `a.b` as a RegExp would have matched `axb` if it came first!
    expect(frontmatterField('---\naxb: wrong-match\na.b: literal-dot\n---\n', 'a.b')).toBe('literal-dot');
    expect(frontmatterField(content, 'foo[0]')).toBe('bracket-val');
    expect(frontmatterField(content, '[unclosed')).toBe('');

    const start = Date.now();
    const evilInput = `${'a'.repeat(50_000)}!\n`;
    expect(frontmatterField(evilInput, '(a+)+$')).toBe('');
    expect(Date.now() - start).toBeLessThan(100);
  });

  it('returns empty string for missing keys, empty key, or empty value lines', () => {
    const content = '---\ntags:\n  - lesson\n---\n';
    expect(frontmatterField(content, 'tags')).toBe('');
    expect(frontmatterField(content, 'missing')).toBe('');
    expect(frontmatterField(content, '')).toBe('');
  });

  it('FILE-28-1: scans only the YAML frontmatter block and never truncates at 1200 chars', () => {
    const bodyFakeLesson = '# YAML docs\n\ntype: lesson\nlesson: 9\ncovers: fake\n';
    expect(frontmatterField(bodyFakeLesson, 'type')).toBe('');
    expect(priorLessons([{ title: 'YAML docs', content: bodyFakeLesson }])).toEqual([]);

    const capturedWithBodyLine = '---\ntitle: "Guide"\ntype: web-capture\n---\n\nExample:\ncovers: spoofed\ntype: lesson\n';
    expect(frontmatterField(capturedWithBodyLine, 'type')).toBe('web-capture');
    expect(frontmatterField(capturedWithBodyLine, 'covers')).toBe('');

    const longHeader = `---\ntitle: "${'A'.repeat(1400)}"\ntype: lesson\nlesson: 4\ncovers: long-header-topic\n---\nBody`;
    expect(frontmatterField(longHeader, 'type')).toBe('lesson');
    expect(frontmatterField(longHeader, 'lesson')).toBe('4');
    expect(frontmatterField(longHeader, 'covers')).toBe('long-header-topic');
  });
});

describe('normalizeMcqQuestion option filtering (FILE-28-2)', () => {
  it('remaps answerIndex when empty or non-primitive options precede the correct choice', () => {
    const q = normalizeQuestion({
      type: 'mcq',
      prompt: 'Which option is right?',
      options: ['', '  ', null, 'Correct Answer', 'Distractor'],
      answerIndex: 3,
    });
    expect(q).toEqual({
      type: 'mcq',
      prompt: 'Which option is right?',
      options: ['Correct Answer', 'Distractor'],
      answerIndex: 0,
      explanation: undefined,
    });
  });

  it('rejects the MCQ when answerIndex points to a dropped empty/null option', () => {
    const qs = parseQuizBlock(
      '```json\n' + JSON.stringify([
        { type: 'mcq', prompt: 'Broken', options: ['A', '', 'B'], answerIndex: 1 },
        { type: 'mcq', prompt: 'Null target', options: [null, 'A', 'B'], answerIndex: 0 },
      ]) + '\n```'
    );
    expect(qs).toEqual([]);
  });
});

describe('researchSourceText empty body handling (FILE-28-3)', () => {
  it('skips frontmatter-only documents with an empty body instead of injecting raw YAML', () => {
    const emptyBodyDoc = {
      title: 'Metadata Only',
      content: '---\ntitle: "Metadata Only"\ntype: web-capture\nsource: "https://example.com/very-long-url"\ntags:\n  - research-assistant\n---\n\n',
    };
    const realDoc = {
      title: 'Real Research',
      content: '---\ntitle: "Real Research"\ntype: web-capture\n---\n\nThis document has substantial research content exceeding forty characters.',
    };

    const text = researchSourceText([emptyBodyDoc, realDoc]);
    expect(text).not.toContain('Metadata Only');
    expect(text).not.toContain('research-assistant');
    expect(text).toContain('Real Research');
    expect(text).toContain('substantial research content');
  });
});
