// @vitest-environment jsdom
import React, { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalDocument, ResolvedCitation } from '../../../types';
import { DocumentContent, makeMdComponents } from '../DocumentMarkdown';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeDoc(content: string): LocalDocument {
  return {
    id: 'doc-1',
    title: 'Doc',
    url: 'https://example.com/doc',
    capturedAt: '2026-01-01T00:00:00.000Z',
    wordCount: 20,
    syncedToDrive: false,
    content,
  };
}

describe('DocumentMarkdown MarkdownLink fragment and sanitized link behavior (FILE-54-002)', () => {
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
  });

  const renderMarkdown = (
    md: string,
    opts?: {
      onOpenExternalLink?: (url: string) => void;
      onOpenDocument?: (docId: string, anchorId?: string) => void;
      citations?: Map<string, ResolvedCitation>;
    },
  ) => {
    const doc = makeDoc(md);
    const Harness: React.FC = () => {
      const highlightRef = useRef<HTMLDivElement>(null);
      const mdComponents = makeMdComponents(
        opts?.onOpenExternalLink,
        opts?.citations,
        opts?.onOpenDocument,
        doc.id,
      );
      return React.createElement(DocumentContent, {
        document: doc,
        highlight: null,
        highlightRef,
        showRaw: false,
        body: md,
        content: md,
        contentToRender: md,
        anchorOrder: [],
        mdComponents,
      });
    };
    act(() => {
      root.render(React.createElement(Harness));
    });
  };

  it('renders sanitized unsafe URLs as non-navigating spans instead of <a href="" target="_blank">', () => {
    renderMarkdown('Click [danger](javascript:alert(1)) or [evil](data:text/html,hi).');

    expect(container.querySelectorAll('a')).toHaveLength(0);
    expect(container.textContent).toContain('danger');
    expect(container.textContent).toContain('evil');
  });

  it('renders internal #heading and GFM footnote links without target="_blank"', () => {
    renderMarkdown(
      'See [Section 2](#section-2) and note[^1].\n\n[^1]: Footnote body.\n\n## Section 2',
    );

    const links = Array.from(container.querySelectorAll('a'));
    expect(links.length).toBeGreaterThanOrEqual(3); // #section-2, fn ref, fn backref
    for (const link of links) {
      expect(link.getAttribute('href')?.startsWith('#')).toBe(true);
      expect(link.hasAttribute('target')).toBe(false);
    }
  });

  it('keeps #cite: links as citation buttons and routes http(s) links to onOpenExternalLink', () => {
    const onOpenExternalLink = vi.fn();
    const onOpenDocument = vi.fn();
    const citations = new Map<string, ResolvedCitation>([
      [
        'd1.s1.p1',
        {
          anchorId: 'd1.s1.p1',
          docId: 'doc-src',
          docTitle: 'Source Paper',
          docUrl: 'https://example.org/paper',
          chunkText: 'excerpt',
          sectionPath: 'Intro',
          heading: 'Intro',
        },
      ],
    ]);

    renderMarkdown('Claim [1](#cite:d1.s1.p1) and [ext](https://example.org/spec).', {
      onOpenExternalLink,
      onOpenDocument,
      citations,
    });

    const citeBtn = container.querySelector('button');
    expect(citeBtn).not.toBeNull();
    act(() => {
      citeBtn!.click();
    });
    expect(onOpenDocument).toHaveBeenCalledWith('doc-src', 'd1.s1.p1');

    const extLink = container.querySelector<HTMLAnchorElement>('a[href="https://example.org/spec"]');
    expect(extLink).not.toBeNull();
    act(() => {
      extLink!.click();
    });
    expect(onOpenExternalLink).toHaveBeenCalledWith('https://example.org/spec');
  });
});
