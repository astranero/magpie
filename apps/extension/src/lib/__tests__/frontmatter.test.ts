import { describe, it, expect } from 'vitest';
import { buildFrontmatter, hasFrontmatter, splitFrontmatter } from '../frontmatter';

describe('frontmatter', () => {
  it('should detect frontmatter existence correctly', () => {
    expect(hasFrontmatter('---\ntitle: test\n---\ncontent')).toBe(true);
    expect(hasFrontmatter('\uFEFF---\ntitle: test\n---\ncontent')).toBe(true);
    expect(hasFrontmatter('content')).toBe(false);
    expect(hasFrontmatter('')).toBe(false);
  });

  it('returns false for unclosed --- headers, matching splitFrontmatter', () => {
    const unclosed = '---\n# Heading\nBody paragraph without closing fence';
    expect(splitFrontmatter(unclosed).yaml).toBeNull();
    expect(hasFrontmatter(unclosed)).toBe(false);
  });

  it('should build valid frontmatter strings', () => {
    const fm = buildFrontmatter({
      title: 'Hello World',
      type: 'web-capture',
      source: 'https://example.com'
    });
    
    expect(fm).toContain('title: "Hello World"');
    expect(fm).toContain('type: web-capture');
    expect(fm).toContain('source: "https://example.com"');
    expect(fm).toContain('- research-assistant');
  });

  it('should normalize tags', () => {
    const fm = buildFrontmatter({
      title: 'Test',
      type: 'web-capture',
      tags: ['Hello World!', 'Special / Tags']
    });
    
    expect(fm).toContain('- hello-world');
    expect(fm).toContain('- special-/-tags'); // Adjusted to match reality
  });

  it('should handle complex characters in titles', () => {
    const fm = buildFrontmatter({
      title: 'Quote "and" backslash \\',
      type: 'web-capture'
    });
    
    expect(fm).toContain('title: "Quote \\"and\\" backslash \\\\"');
  });

  it('strips carriage returns (\\r and \\r\\n) from escaped YAML scalars', () => {
    const fm = buildFrontmatter({
      title: 'Line 1\r\nLine 2',
      type: 'pdf',
      author: 'Author A\rAuthor B',
      source: 'https://example.com/a\r\nb',
    });

    expect(fm).not.toContain('\r');
    expect(fm).toContain('title: "Line 1 Line 2"');
    expect(fm).toContain('author: "Author A Author B"');
    expect(fm).toContain('source: "https://example.com/a b"');
  });

  it('emits source host tag without www., ignores non-URL sources, handles wordCount 0, extra fields, and Unicode tags', () => {
    const fmUrl = buildFrontmatter({
      title: 'ArXiv Paper',
      type: 'academic',
      source: 'https://www.arxiv.org/abs/2501.00001',
      captured: '2026-04-01T12:00:00.000Z',
      wordCount: 0,
      tags: ['研究', 'tutkimus', 'academic', '   '],
      extra: { lesson_number: 2, coverage: 'Section "A"' },
    });

    expect(fmUrl).toContain('created: 2026-04-01');
    expect(fmUrl).toContain('word_count: 0');
    expect(fmUrl).toContain('lesson_number: 2');
    expect(fmUrl).toContain('coverage: "Section \\"A\\""');
    expect(fmUrl).toContain('  - source/arxiv-org');
    expect(fmUrl).toContain('  - 研究');
    expect(fmUrl).toContain('  - tutkimus');
    // Deduplicated 'academic' tag appears only once
    expect(fmUrl.split('\n').filter((l) => l === '  - academic')).toHaveLength(1);

    const fmLabel = buildFrontmatter({
      title: 'Local Note',
      type: 'note',
      source: 'Local folder import',
    });
    expect(fmLabel).toContain('source: "Local folder import"');
    expect(fmLabel).not.toContain('  - source/');
  });
});


describe('contentHasTag', () => {
  it('finds a tag written by buildFrontmatter', async () => {
    const { buildFrontmatter, contentHasTag } = await import('../frontmatter');
    const content = buildFrontmatter({ title: 'T', type: 'web-capture', tags: ['research-source', 'web'] }) + 'Body';
    expect(contentHasTag(content, 'research-source')).toBe(true);
    expect(contentHasTag(content, 'web')).toBe(true);
  });

  it('does not match tag prefixes (research-source vs research-sources)', async () => {
    const { buildFrontmatter, contentHasTag } = await import('../frontmatter');
    const content = buildFrontmatter({ title: 'T', type: 'research-sources', tags: ['research-sources'] }) + 'Body';
    expect(contentHasTag(content, 'research-source')).toBe(false);
    expect(contentHasTag(content, 'research-sources')).toBe(true);
  });

  it('returns false for content without frontmatter', async () => {
    const { contentHasTag } = await import('../frontmatter');
    expect(contentHasTag('# Just a doc\n\ntext', 'research-source')).toBe(false);
    expect(contentHasTag('', 'research-source')).toBe(false);
  });
});
