import { describe, it, expect, vi } from 'vitest';
import { formatSpecPreamble, generateSearchQueries, generateSubQuestions } from '../refine-queries';

describe('refine-queries JSON string array validation (FILE-68-FILE-68-1)', () => {
  it('generateSearchQueries falls back to [topic] when LLM returns an empty array', async () => {
    const llm = vi.fn(async () => '[]');
    const queries = await generateSearchQueries('distributed consensus', llm);
    expect(queries).toEqual(['distributed consensus']);
  });

  it('generateSearchQueries strips non-string and blank elements and trims valid strings', async () => {
    const llm = vi.fn(async () => '["", "   ", null, 42, {"query": "bad"}, "  raft protocol  ", "paxos vs raft"]');
    const queries = await generateSearchQueries('consensus', llm);
    expect(queries).toEqual(['raft protocol', 'paxos vs raft']);
  });

  it('generateSearchQueries falls back to [topic] when all elements are blank or non-strings', async () => {
    const llm = vi.fn(async () => '["", "   ", null, 123, {"query": "x"}]');
    const queries = await generateSearchQueries('consensus fallback', llm);
    expect(queries).toEqual(['consensus fallback']);
  });

  it('generateSubQuestions filters out blank and non-string items and falls back when none survive', async () => {
    const mixedLlm = vi.fn(async () => '[null, "   ", "Analyze failure modes", 99, "Compare latency"]');
    expect(await generateSubQuestions('topic', mixedLlm)).toEqual([
      'Analyze failure modes',
      'Compare latency',
    ]);

    const invalidOnlyLlm = vi.fn(async () => '["", null, {"q": "nope"}]');
    expect(await generateSubQuestions('my fallback topic', invalidOnlyLlm)).toEqual(['my fallback topic']);
  });
});

describe('formatSpecPreamble malformed LLM field handling (FILE-68-FILE-68-2)', () => {
  it('retains valid fields when exclusions, successCriteria, or keyTerms are non-arrays', () => {
    const preamble = formatSpecPreamble(JSON.stringify({
      scope: 'Compare consensus protocols under network partitions.',
      exclusions: 'none',
      successCriteria: 'Must cite empirical benchmarks',
      keyTerms: { primary: 'Raft' },
    }));

    expect(preamble).toContain('RESEARCH SPECIFICATION:');
    expect(preamble).toContain('Scope: Compare consensus protocols under network partitions.');
    expect(preamble).not.toContain('Exclusions:');
    expect(preamble).not.toContain('Success criteria:');
    expect(preamble).not.toContain('Key terms:');
  });

  it('filters non-string items inside arrays and returns empty string for non-object JSON', () => {
    const preamble = formatSpecPreamble(JSON.stringify({
      scope: 'Distributed storage',
      exclusions: ['legacy systems', 42, null, '  '],
      successCriteria: ['Measure tail latency', false],
      keyTerms: ['LSM-tree', 'WAL', 100],
    }));

    expect(preamble).toContain('Exclusions: legacy systems');
    expect(preamble).toContain('  - Measure tail latency');
    expect(preamble).toContain('Key terms: LSM-tree, WAL');

    expect(formatSpecPreamble('null')).toBe('');
    expect(formatSpecPreamble('[]')).toBe('');
    expect(formatSpecPreamble('"just a string"')).toBe('');
  });
});
