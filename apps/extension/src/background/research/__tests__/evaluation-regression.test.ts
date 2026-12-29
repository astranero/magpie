import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  getChunkByAnchor: vi.fn(),
  verifyFaithfulness: vi.fn(),
  checkFigures: vi.fn(),
  sendToOffscreen: vi.fn(),
}));

vi.mock('../../../lib/db', () => ({
  getChunkByAnchor: mocks.getChunkByAnchor,
}));
vi.mock('../../../lib/faithfulness', () => ({
  verifyFaithfulness: mocks.verifyFaithfulness,
}));
vi.mock('../../../lib/figure-check', () => ({
  checkFigures: mocks.checkFigures,
}));
vi.mock('../../../lib/offscreen-client', () => ({
  sendToOffscreen: mocks.sendToOffscreen,
}));
vi.mock('../../../lib/crash-log', () => ({
  crumb: vi.fn(),
}));

import {
  evaluateAndRefine,
  formatEvaluationBlock,
  parseEvaluationResponse,
} from '../evaluation';

describe('evaluation.ts regressions (FILE-20-1, FILE-20-2, FILE-20-3, XC-05-10)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getChunkByAnchor.mockResolvedValue({ text: 'Source chunk with 42% improvement.' });
    mocks.verifyFaithfulness.mockImplementation(async (text: string) => ({
      text,
      verified: 4,
      total: 4,
      dropped: 0,
    }));
    mocks.checkFigures.mockResolvedValue({ checked: 0, unverified: [] });
  });

  it('runs figure audit on the pruned text when faithfulness drops 1-25% unsupported citations (FILE-20-FILE-20-1)', async () => {
    const pruned = 'Pruned report body with 42% gain [d111111.s1.p1].';
    mocks.verifyFaithfulness.mockResolvedValue({
      text: pruned,
      verified: 4,
      total: 5,
      dropped: 1,
    });
    mocks.checkFigures.mockResolvedValue({ checked: 1, unverified: [] });

    const progress: string[] = [];
    const evaluatorFn = vi.fn().mockResolvedValue(JSON.stringify({
      verdict: 'PASS',
      score: 9,
      strengths: ['Grounded'],
      weaknesses: [],
      flaggedSections: [],
      recommendation: 'Ready.',
    }));

    const out = await evaluateAndRefine({
      topic: 'test topic',
      synthesis: 'Original report body [d111111.s1.p1][d222222.s1.p1].',
      sourceContext: 'source context',
      llmChatFn: vi.fn(),
      evaluatorFn,
      onProgress: s => progress.push(s),
    });

    expect(out).toBe(pruned);
    expect(mocks.checkFigures).toHaveBeenCalledTimes(1);
    expect(mocks.checkFigures.mock.calls[0][0]).toBe(pruned);
    expect(progress.some(p => p.includes('[FIGURES] all 1 figures found'))).toBe(true);
  });

  it('parseEvaluationResponse validates verdict/score/bounds, coerces arrays, and drops partial dimensions (FILE-20-FILE-20-2)', () => {
    expect(parseEvaluationResponse('}{')).toBeNull();
    expect(parseEvaluationResponse(JSON.stringify({ verdict: 'MAYBE', score: 7 }))).toBeNull();
    expect(parseEvaluationResponse(JSON.stringify({ verdict: 'PASS', score: '8' }))).toBeNull();

    const coerced = parseEvaluationResponse(JSON.stringify({
      verdict: 'needs revision',
      score: 5,
      dimensions: { coverage: 7 }, // partial -> must be dropped
      strengths: 'not-an-array',
      weaknesses: ['  Needs depth  ', 123, ''],
      flaggedSections: null,
      recommendation: 42,
    }));

    expect(coerced).toEqual({
      verdict: 'NEEDS_REVISION',
      score: 5,
      strengths: [],
      weaknesses: ['Needs depth'],
      flaggedSections: [],
      recommendation: '',
    });
    expect(coerced?.dimensions).toBeUndefined();

    // Formatter renders cleanly without TypeError or "undefined"
    const block = formatEvaluationBlock(coerced!, false);
    expect(block).toContain('NEEDS_REVISION (5/10)');
    expect(block).not.toContain('undefined');
  });

  it('strips repeated leading headings and trailing bibliography during scoped section revision (FILE-20-FILE-20-3)', async () => {
    const originalReport = [
      'Executive overview [d111111.s0.p1].',
      '',
      '## Architecture Trade-offs',
      'Initial thin analysis citing [d111111.s1.p1] and [d222222.s1.p2].',
      '',
      '## Deployment Guidance',
      'Solid deployment steps citing [d333333.s1.p1].',
    ].join('\n');

    const revisedBodyCore =
      'Expanded analysis explaining latency vs throughput trade-offs in detail with empirical evidence from [d111111.s1.p1] and [d222222.s1.p2] across production deployments.';
    const llmWithHeadingAndBib = [
      '# Report Title',
      '',
      '## Architecture Trade-offs',
      '',
      revisedBodyCore,
      '',
      '## References',
      '',
      '[d111111] First paper title',
      '[d222222] Second paper title',
    ].join('\n');

    const evaluatorFn = vi.fn()
      .mockResolvedValueOnce(JSON.stringify({
        verdict: 'NEEDS_REVISION',
        score: 5,
        strengths: ['Good deployment'],
        weaknesses: ['Architecture Trade-offs is thin'],
        flaggedSections: ['Architecture Trade-offs'],
        recommendation: 'Expand Architecture Trade-offs.',
      }))
      .mockResolvedValueOnce(JSON.stringify({
        verdict: 'PASS',
        score: 9,
        strengths: ['Thorough'],
        weaknesses: [],
        flaggedSections: [],
        recommendation: 'Looks great.',
      }));

    const llmChatFn = vi.fn().mockResolvedValue(llmWithHeadingAndBib);

    const out = await evaluateAndRefine({
      topic: 'systems architecture',
      synthesis: originalReport,
      sourceContext: 'excerpts',
      llmChatFn,
      evaluatorFn,
      onProgress: vi.fn(),
    });

    expect(out.match(/## Architecture Trade-offs/g)?.length).toBe(1);
    expect(out).not.toContain('# Report Title');
    expect(out).not.toContain('## References');
    expect(out).not.toContain('First paper title');
    expect(out).toContain(revisedBodyCore);
    expect(out).toContain('## Deployment Guidance');
  });

  it('propagates AbortError when signal aborts during evaluation or revision (XC-05-XC-05-10)', async () => {
    const ac = new AbortController();
    const abortErr = Object.assign(new Error('User aborted eval'), { name: 'AbortError' });

    const evaluatorFn = vi.fn(async () => {
      ac.abort(abortErr);
      throw abortErr;
    });

    await expect(evaluateAndRefine({
      topic: 'abort test',
      synthesis: 'Draft synthesis [d111111.s0.p1].',
      sourceContext: 'context',
      llmChatFn: vi.fn(),
      evaluatorFn,
      onProgress: vi.fn(),
      signal: ac.signal,
    })).rejects.toThrow('User aborted eval');
  });

  it('propagates AbortError when signal aborts during revision pass (XC-05-XC-05-10)', async () => {
    const ac = new AbortController();
    const abortErr = Object.assign(new Error('User aborted revision'), { name: 'AbortError' });

    const evaluatorFn = vi.fn().mockResolvedValue(JSON.stringify({
      verdict: 'NEEDS_REVISION',
      score: 4,
      strengths: [],
      weaknesses: ['Needs work'],
      flaggedSections: [],
      recommendation: 'Revise.',
    }));
    const llmChatFn = vi.fn(async () => {
      ac.abort(abortErr);
      throw abortErr;
    });

    await expect(evaluateAndRefine({
      topic: 'abort revision',
      synthesis: 'Draft synthesis [d111111.s0.p1].',
      sourceContext: 'context',
      llmChatFn,
      evaluatorFn,
      onProgress: vi.fn(),
      signal: ac.signal,
    })).rejects.toThrow('User aborted revision');
  });

  it('propagates AbortError immediately when signal aborts inside faithfulnessPass before evaluation runs (XC-05-XC-05-10)', async () => {
    const ac = new AbortController();
    const abortErr = Object.assign(new Error('User aborted faithfulness'), { name: 'AbortError' });

    mocks.verifyFaithfulness.mockImplementationOnce(async (_text: string, helpers: any) => {
      ac.abort(abortErr);
      await helpers.rerank('claim', ['evidence']);
      return { text: _text, verified: 1, total: 1, dropped: 0 };
    });

    const evaluatorFn = vi.fn();
    await expect(evaluateAndRefine({
      topic: 'abort faithfulness',
      synthesis: 'Draft synthesis [d111111.s0.p1].',
      sourceContext: 'context',
      llmChatFn: vi.fn(),
      evaluatorFn,
      onProgress: vi.fn(),
      signal: ac.signal,
    })).rejects.toMatchObject({ name: 'AbortError' });

    expect(mocks.sendToOffscreen).not.toHaveBeenCalled();
    expect(evaluatorFn).not.toHaveBeenCalled();
  });
});
