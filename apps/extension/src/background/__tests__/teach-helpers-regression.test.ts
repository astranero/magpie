import { describe, it, expect } from 'vitest';
import { frontmatterField } from '../teach-helpers';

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
});
