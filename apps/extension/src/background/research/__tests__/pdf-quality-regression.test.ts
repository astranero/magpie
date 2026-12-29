import { describe, it, expect, vi } from 'vitest';
import { cleanPdfText, splitPdfIntoChunks } from '../pdf-quality';

describe('cleanPdfText chunking for long PDFs (FILE-60-FILE-60-1)', () => {
  it('splits a >14,000-char multi-page PDF along page boundaries without dropping content', () => {
    const page1 = '## Page 1\n\n' + 'A '.repeat(4500).trim();
    const page2 = '## Page 2\n\n' + 'B '.repeat(4500).trim();
    const page3 = '## Page 3\n\n' + 'C '.repeat(4500).trim();
    const raw = [page1, page2, page3].join('\n\n');
    expect(raw.length).toBeGreaterThan(25_000);

    const chunks = splitPdfIntoChunks(raw, 14_000);
    expect(chunks.length).toBe(3);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(14_000);
    expect(chunks[0]).toContain('## Page 1');
    expect(chunks[1]).toContain('## Page 2');
    expect(chunks[2]).toContain('## Page 3');
  });

  it('cleans every chunk of a long PDF and preserves content past 14,000 characters', async () => {
    const pages = [1, 2, 3].map(
      n => `## Page ${n}\n\n` + `Section ${n} unique marker_${n} ` + 'word '.repeat(2200)
    );
    const raw = pages.join('\n\n');
    expect(raw.length).toBeGreaterThan(30_000);

    const seenChunks: string[] = [];
    const llm = vi.fn(async (_sys: string, chunk: string) => {
      seenChunks.push(chunk);
      return chunk.replace(/word/g, 'cleaned');
    });

    const result = await cleanPdfText(raw, llm);

    expect(llm.mock.calls.length).toBeGreaterThanOrEqual(3);
    for (const chunk of seenChunks) {
      expect(chunk.length).toBeLessThanOrEqual(14_000);
    }
    expect(result).toContain('marker_1');
    expect(result).toContain('marker_2');
    expect(result).toContain('marker_3');
    expect(result).toContain('cleaned');
  });

  it('falls back only for a failed or too-short chunk while keeping other cleaned chunks', async () => {
    const p1 = '## Page 1\n\n' + 'alpha '.repeat(2000) + 'TAIL_ONE';
    const p2 = '## Page 2\n\n' + 'beta '.repeat(2000) + 'TAIL_TWO';
    const p3 = '## Page 3\n\n' + 'gamma '.repeat(2000) + 'TAIL_THREE';
    const raw = [p1, p2, p3].join('\n\n');

    let call = 0;
    const llm = vi.fn(async (_sys: string, chunk: string) => {
      call++;
      if (call === 1) return chunk.replace(/alpha/g, 'ALPHA_CLEAN');
      if (call === 2) throw new Error('rate limited');
      return 'too short';
    });

    const result = await cleanPdfText(raw, llm);

    expect(result).toContain('ALPHA_CLEAN');
    expect(result).toContain('TAIL_ONE');
    expect(result).toContain('TAIL_TWO');
    expect(result).toContain('beta');
    expect(result).toContain('TAIL_THREE');
    expect(result).toContain('gamma');
  });
});
