// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  extractAnchorOrder,
  linkifyCitations,
  MarkdownMessage,
  normalizeLatexDelimiters,
  type MarkdownMessageProps,
} from '../MarkdownMessage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('MarkdownMessage React.memo prop updates (FILE-21-003)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
  });

  const renderMessage = (props: MarkdownMessageProps) => {
    act(() => {
      root.render(React.createElement(MarkdownMessage, props));
    });
  };

  it('re-renders when sources change even if text and flags are unchanged', () => {
    const resolveCitations = vi.fn().mockResolvedValue([]);
    const base: MarkdownMessageProps = {
      text: 'Summary body',
      compact: false,
      streaming: false,
      renderLive: false,
      resolveCitations,
      sources: [{ docId: 'doc-1', docTitle: 'Initial Source' }],
    };

    renderMessage(base);
    expect(container.textContent).toContain('Initial Source');

    renderMessage({
      ...base,
      sources: [{ docId: 'doc-2', docTitle: 'Updated Source' }],
    });
    expect(container.textContent).toContain('Updated Source');
    expect(container.textContent).not.toContain('Initial Source');
  });

  it('uses updated onOpenDocument handler without stale closure', () => {
    const resolveCitations = vi.fn().mockResolvedValue([]);
    const firstHandler = vi.fn();
    const secondHandler = vi.fn();
    const sources = [{ docId: 'doc-42', docTitle: 'Research Paper' }];
    const base: MarkdownMessageProps = {
      text: 'Summary body',
      resolveCitations,
      sources,
      onOpenDocument: firstHandler,
    };

    renderMessage(base);
    renderMessage({ ...base, onOpenDocument: secondHandler });

    const btn = container.querySelector('button');
    expect(btn).not.toBeNull();
    act(() => {
      btn!.click();
    });

    expect(firstHandler).not.toHaveBeenCalled();
    expect(secondHandler).toHaveBeenCalledWith('doc-42');
  });

  it('uses updated onOpenExternalLink handler without stale closure', () => {
    const resolveCitations = vi.fn().mockResolvedValue([]);
    const firstExternal = vi.fn();
    const secondExternal = vi.fn();
    const base: MarkdownMessageProps = {
      text: 'Read [the spec](https://example.com/spec).',
      resolveCitations,
      onOpenExternalLink: firstExternal,
    };

    renderMessage(base);
    renderMessage({ ...base, onOpenExternalLink: secondExternal });

    const link = container.querySelector('a');
    expect(link).not.toBeNull();
    act(() => {
      link!.click();
    });

    expect(firstExternal).not.toHaveBeenCalled();
    expect(secondExternal).toHaveBeenCalledWith('https://example.com/spec');
  });

  it('uses updated resolveCitations prop when text is unchanged', async () => {
    vi.useFakeTimers();
    const firstResolve = vi.fn().mockResolvedValue([]);
    const secondResolve = vi.fn().mockResolvedValue([
      {
        anchorId: 'd1.s1.p1',
        docId: 'doc-1',
        docTitle: 'Cited Doc',
        docUrl: 'https://example.com/doc',
        chunkText: 'excerpt',
        sectionPath: 'Intro',
        heading: 'Intro',
      },
    ]);
    const base: MarkdownMessageProps = {
      text: 'Claim [d1.s1.p1].',
      resolveCitations: firstResolve,
    };

    renderMessage(base);
    await act(async () => {
      vi.advanceTimersByTime(350);
    });
    expect(firstResolve).toHaveBeenCalledTimes(1);

    renderMessage({ ...base, resolveCitations: secondResolve });
    await act(async () => {
      vi.advanceTimersByTime(350);
    });
    expect(secondResolve).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Cited Doc');
  });
});

describe('MarkdownMessage latex, citations, link props, and stale reset (FILE-21-001/002/004, XC-07-004)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('normalizes TeX delimiters and currency without breaking digit-leading math or escaped dollars (FILE-21-001)', () => {
    expect(normalizeLatexDelimiters('\\(2x + 1\\)')).toBe('$2x + 1$');
    expect(normalizeLatexDelimiters('\\[1 + 2 = 3\\]')).toBe('$$1 + 2 = 3$$');
    expect(normalizeLatexDelimiters('$1 + 2 = 3$')).toBe('$1 + 2 = 3$');
    expect(normalizeLatexDelimiters('$1$ and $2$')).toBe('$1$ and $2$');
    expect(normalizeLatexDelimiters('Costs $100 and $200.')).toBe('Costs \\$100 and \\$200.');
    expect(normalizeLatexDelimiters('Range $100-$200.')).toBe('Range \\$100-\\$200.');
    expect(normalizeLatexDelimiters('Costs $100 for $x$ units.')).toBe('Costs \\$100 for $x$ units.');
    expect(normalizeLatexDelimiters('\\$100 and €50 and $x$')).toBe('\\$100 and €50 and $x$');
    expect(normalizeLatexDelimiters('Math $€50 + £20 + ¥10 + ₹5$ and prose €50')).toBe(
      'Math $\\text{EUR}50 + \\text{GBP}20 + \\text{JPY}10 + \\text{INR}5$ and prose €50',
    );
    expect(normalizeLatexDelimiters('Code `\\(2x\\)` and ```\n$100\n```')).toBe(
      'Code `\\(2x\\)` and ```\n$100\n```',
    );

    // End-to-end KaTeX render verifies digit-leading math produces .katex spans and prose € stays intact.
    act(() => {
      root.render(
        React.createElement(MarkdownMessage, {
          text: 'Check \\(2x + 1\\), $1 + 2 = 3$, $1$ and $2$, plus \\$100 and €50 and $x$.',
          resolveCitations: vi.fn().mockResolvedValue([]),
        }),
      );
    });
    expect(container.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(5);
    expect(container.textContent).toContain('€50');
    expect(container.textContent).not.toContain('EUR50');
  });

  it('skips code spans/fences during citation extraction/linkification and preserves mixed citation order (FILE-21-002)', () => {
    const sample =
      'Inline `[d1.s0.p1]` and fence:\n```\n[d2.s0.p1]\n```\nFirst [1](#cite:a1.s0.p1) then [b2.s0.p1] and [2](#cite:c3.s0.p1).';
    const order = extractAnchorOrder(sample);
    expect(order).toEqual(['a1.s0.p1', 'b2.s0.p1', 'c3.s0.p1']);

    const linked = linkifyCitations(sample, order);
    expect(linked).toContain('`[d1.s0.p1]`');
    expect(linked).toContain('```\n[d2.s0.p1]\n```');
    expect(linked).toContain('[3](#cite:b2.s0.p1)');
    expect(linked).toContain('[2](#cite:c3.s0.p1)');

    // Rendered DOM preserves literal anchor inside <code>/<pre> and does not trigger resolveCitations for code-only anchors.
    vi.useFakeTimers();
    const resolveCitations = vi.fn().mockResolvedValue([]);
    act(() => {
      root.render(
        React.createElement(MarkdownMessage, {
          text: 'Code `[d1.s0.p1]`\n\n```\n[d2.s0.p1]\n```',
          resolveCitations,
        }),
      );
    });
    act(() => { vi.advanceTimersByTime(350); });
    expect(resolveCitations).not.toHaveBeenCalled();
    expect(container.querySelector('code')?.textContent).toBe('[d1.s0.p1]');
    expect(container.querySelector('pre')?.textContent).toContain('[d2.s0.p1]');
  });

  it('does not leak HAST node prop onto rendered <a> elements (FILE-21-004)', () => {
    const resolveCitations = vi.fn().mockResolvedValue([]);
    act(() => {
      root.render(
        React.createElement(MarkdownMessage, {
          text: 'Visit [Docs](https://example.com/docs).',
          resolveCitations,
          onOpenExternalLink: vi.fn(),
        }),
      );
    });
    const extLink = container.querySelector('a');
    expect(extLink).not.toBeNull();
    expect(extLink!.hasAttribute('node')).toBe(false);

    act(() => {
      root.render(
        React.createElement(MarkdownMessage, {
          text: 'Visit [Docs](https://example.com/docs).',
          resolveCitations,
        }),
      );
    });
    const plainLink = container.querySelector('a');
    expect(plainLink).not.toBeNull();
    expect(plainLink!.hasAttribute('node')).toBe(false);
  });

  it('clears stale resolved citations when text transitions to having no anchors (XC-07-004)', async () => {
    vi.useFakeTimers();
    const resolveCitations = vi.fn().mockResolvedValue([
      {
        anchorId: 'd1.s1.p1',
        docId: 'doc-1',
        docTitle: 'Old Cited Source',
        docUrl: 'https://example.com/old',
        chunkText: 'excerpt',
        sectionPath: 'Intro',
        heading: 'Intro',
      },
    ]);

    act(() => {
      root.render(
        React.createElement(MarkdownMessage, {
          text: 'Initial claim [d1.s1.p1].',
          resolveCitations,
        }),
      );
    });
    await act(async () => { vi.advanceTimersByTime(350); });
    expect(container.textContent).toContain('Old Cited Source');

    // Transition to uncited replacement text — stale citation footer must disappear.
    act(() => {
      root.render(
        React.createElement(MarkdownMessage, {
          text: 'Replaced message without citations.',
          resolveCitations,
        }),
      );
    });
    expect(container.textContent).not.toContain('Old Cited Source');

    // Re-introducing the same anchor before the next debounce resolves must not flash stale resolved metadata.
    const neverResolve = vi.fn(() => new Promise<never[]>(() => {}));
    act(() => {
      root.render(
        React.createElement(MarkdownMessage, {
          text: 'New claim [d1.s1.p1].',
          resolveCitations: neverResolve,
        }),
      );
    });
    expect(container.textContent).not.toContain('Old Cited Source');
  });

  it('prevents duplicate [1] badges and keeps Sources footer aligned on mixed raw/pre-linkified citations (XC-07-XC07-006)', async () => {
    vi.useFakeTimers();
    const resolveCitations = vi.fn().mockResolvedValue([
      {
        anchorId: 'docA.s0.p1',
        docId: 'doc-A',
        docTitle: 'Paper Alpha',
        docUrl: 'https://example.com/a',
        chunkText: 'alpha',
        sectionPath: 'Intro',
        heading: 'Intro',
      },
      {
        anchorId: 'docB.s0.p1',
        docId: 'doc-B',
        docTitle: 'Paper Beta',
        docUrl: 'https://example.com/b',
        chunkText: 'beta',
        sectionPath: 'Methods',
        heading: 'Methods',
      },
    ]);

    act(() => {
      root.render(
        React.createElement(MarkdownMessage, {
          text: 'Early raw [docB.s0.p1] and pre-linked [[1](#cite:docA.s0.p1)].',
          resolveCitations,
        }),
      );
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(350);
    });

    const inlineChips = Array.from(container.querySelectorAll('button')).filter(b =>
      b.getAttribute('aria-label')?.startsWith('Citation '),
    );
    expect(inlineChips.map(b => `${b.textContent}:${b.getAttribute('aria-label')}`)).toEqual([
      '2:Citation 2: Paper Beta — Methods',
      '1:Citation 1: Paper Alpha — Intro',
    ]);

    const footerItems = Array.from(container.querySelectorAll('ol li')).map(li =>
      li.textContent?.replace(/\s+/g, ' ').trim(),
    );
    expect(footerItems).toEqual(['[1]Paper Alpha', '[2]Paper Beta']);
  });

  it('deduplicates shared pre-linkified source numbers and ignores pre-linkified citations in code fences (XC-07-XC07-006)', async () => {
    vi.useFakeTimers();
    const resolveCitations = vi.fn().mockResolvedValue([
      {
        anchorId: 'docA.s0.p1',
        docId: 'doc-A',
        docTitle: 'Paper Alpha',
        docUrl: 'https://example.com/a',
        chunkText: 'alpha 1',
        sectionPath: 'S1',
        heading: 'S1',
      },
      {
        anchorId: 'docA.s0.p2',
        docId: 'doc-A',
        docTitle: 'Paper Alpha',
        docUrl: 'https://example.com/a',
        chunkText: 'alpha 2',
        sectionPath: 'S2',
        heading: 'S2',
      },
      {
        anchorId: 'docB.s0.p1',
        docId: 'doc-B',
        docTitle: 'Paper Beta',
        docUrl: 'https://example.com/b',
        chunkText: 'beta',
        sectionPath: 'S1',
        heading: 'S1',
      },
      {
        anchorId: 'docC.s0.p1',
        docId: 'doc-C',
        docTitle: 'Paper Gamma',
        docUrl: 'https://example.com/c',
        chunkText: 'gamma',
        sectionPath: 'S1',
        heading: 'S1',
      },
    ]);

    const md = [
      '```',
      '[[9](#cite:fake.s0.p1)]',
      '```',
      'First [[1](#cite:docA.s0.p1)], again [[1](#cite:docA.s0.p2)], second [[2](#cite:docB.s0.p1)], raw [docC.s0.p1].',
    ].join('\n');

    act(() => {
      root.render(
        React.createElement(MarkdownMessage, {
          text: md,
          resolveCitations,
        }),
      );
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(350);
    });

    const inlineChips = Array.from(container.querySelectorAll('button')).filter(b =>
      b.getAttribute('aria-label')?.startsWith('Citation '),
    );
    expect(inlineChips.map(b => b.textContent)).toEqual(['1', '1', '2', '3']);

    const footerItems = Array.from(container.querySelectorAll('ol li')).map(li =>
      li.textContent?.replace(/\s+/g, ' ').trim(),
    );
    expect(footerItems).toEqual(['[1]Paper Alpha', '[2]Paper Beta', '[3]Paper Gamma']);
  });
});
