import { describe, expect, it } from 'vitest';
import {
  buildSavedNoteMarkdown,
  formatChatTranscriptMarkdown,
  hasExportableChatContent,
} from '../chat-export';

describe('chat-export helpers', () => {
  it('formats a clean Markdown chat transcript with headings, model attribution, and stripped raw anchors', () => {
    const md = formatChatTranscriptMarkdown(
      'Solid-State Batteries',
      [
        { role: 'user', text: 'Compare sulfide vs oxide electrolytes' },
        {
          role: 'assistant',
          provider: 'anthropic/claude-sonnet-4',
          text: 'Sulfide reaches **12.4 mS/cm** [d1.s0.p2], while LLZO reaches 1.1 mS/cm [d2.s1.p0].',
        },
        { role: 'system', text: 'Pulled 2 documents into this workspace.' },
      ],
      '2026-06-15T14:30:00.000Z'
    );

    expect(md).toContain('# Solid-State Batteries — Chat Export');
    expect(md).toContain('2026-06-15');
    expect(md).toContain('## You');
    expect(md).toContain('Compare sulfide vs oxide electrolytes');
    expect(md).toContain('## Vesper · `anthropic/claude-sonnet-4`');
    expect(md).toContain('Sulfide reaches **12.4 mS/cm**, while LLZO reaches 1.1 mS/cm.');
    expect(md).not.toContain('[d1.s0.p2]');
    expect(md).toContain('> Pulled 2 documents into this workspace.');
  });

  it('derives note title from first markdown heading or preceding user prompt and writes valid frontmatter', () => {
    const fromHeading = buildSavedNoteMarkdown(
      '## Key Trade-offs in Solid Electrolytes\n\nSulfide wins on conductivity [a1.s0.p1].',
      '/compare sulfide vs oxide',
      { savedAtIso: '2026-06-15T10:00:00.000Z', model: 'claude-sonnet-4' }
    );
    expect(fromHeading.title).toBe('Key Trade-offs in Solid Electrolytes');
    expect(fromHeading.fileName).toBe('Key Trade-offs in Solid Electrolytes.md');
    expect(fromHeading.content).toContain('type: note');
    expect(fromHeading.content).toContain('vesper-note');
    expect(fromHeading.content).toContain('Sulfide wins on conductivity.');
    expect(fromHeading.content).not.toContain('[a1.s0.p1]');

    const fromPrompt = buildSavedNoteMarkdown(
      'Argyrodite sulfide needs 2–5 MPa stack pressure to suppress voids.',
      '/brief sulfide stack pressure requirements?',
      { savedAtIso: '2026-06-15T10:00:00.000Z' }
    );
    expect(fromPrompt.title).toBe('Sulfide stack pressure requirements');
    expect(fromPrompt.fileName).toBe('Sulfide stack pressure requirements.md');
    expect(fromPrompt.content).toContain('## Question\n\n> /brief sulfide stack pressure requirements?');
  });

  it('falls back cleanly on empty or punctuation-only inputs', () => {
    const note = buildSavedNoteMarkdown('Just a short insight.', '');
    expect(note.title).toBe('Just a short insight');
    expect(note.fileName).toBe('Just a short insight.md');

    const emptyTranscript = formatChatTranscriptMarkdown('', [], '2026-06-15T00:00:00.000Z');
    expect(emptyTranscript).toContain('# Vesper Chat Export');
  });

  it('strips markdown link syntax in note headings, avoids hidden dotfile names, and detects empty transcripts', () => {
    const linked = buildSavedNoteMarkdown(
      '## [Argyrodite Study](https://example.com/paper) — **Summary** [a1.s0.p1]\n\nDetails.',
      '',
    );
    expect(linked.title).toBe('Argyrodite Study — Summary');
    expect(linked.fileName).toBe('Argyrodite Study — Summary.md');

    const dotLeading = buildSavedNoteMarkdown('## .env configuration tips\n\nBody.', '');
    expect(dotLeading.fileName).toBe('env configuration tips.md');

    expect(hasExportableChatContent([{ role: 'assistant', text: '' }, { role: 'system', text: '   ' }])).toBe(false);
    expect(hasExportableChatContent([{ role: 'assistant', text: '[a1.s0.p1]' }])).toBe(false);
    expect(hasExportableChatContent([{ role: 'user', text: 'Hello' }])).toBe(true);
  });
});
