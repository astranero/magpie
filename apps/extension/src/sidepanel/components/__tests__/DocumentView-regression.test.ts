// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalDocument, ResolvedCitation } from '../../types';

vi.mock('../../../components/ui/button', () => ({
  Button: ({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement('button', { type: 'button', ...rest }, children),
}));

import { DocumentView } from '../DocumentView';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeDoc(content: string): LocalDocument {
  return {
    id: 'doc-report',
    title: 'Synthesis Report',
    url: 'https://example.com/report',
    capturedAt: '2026-01-01T00:00:00.000Z',
    wordCount: 50,
    syncedToDrive: false,
    content,
  };
}

describe('DocumentView grouped citation normalization and code-fence safety (XC-07-XC07-007 & FILE-21-FILE-21-002)', () => {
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
    vi.restoreAllMocks();
  });

  it('normalizes grouped citations in citeBody and rendered markdown while preserving code literals', async () => {
    vi.useFakeTimers();
    const onOpenDocument = vi.fn();
    const resolved: ResolvedCitation[] = [
      {
        anchorId: 'd1.s0.p1',
        docId: 'src-1',
        docTitle: 'First Source',
        docUrl: 'https://example.org/1',
        chunkText: 'first excerpt',
        sectionPath: 'Sec 1',
        heading: 'Sec 1',
      },
      {
        anchorId: 'd2.s1.p3',
        docId: 'src-2',
        docTitle: 'Second Source',
        docUrl: 'https://example.org/2',
        chunkText: 'second excerpt',
        sectionPath: 'Sec 2',
        heading: 'Sec 2',
      },
    ];
    const resolveCitations = vi.fn().mockResolvedValue(resolved);

    const content = [
      '---',
      'title: Synthesis Report',
      '---',
      'Corroborated [d1.s0.p1, d2.s1.p3].',
      '',
      'Inline `[d9.s0.p1, d8.s0.p1]` stays raw.',
      '',
      '```',
      '[d7.s0.p1]',
      '```',
    ].join('\n');

    act(() => {
      root.render(
        React.createElement(DocumentView, {
          document: makeDoc(content),
          onBack: vi.fn(),
          timeAgo: () => '1m ago',
          resolveCitations,
          onOpenDocument,
        }),
      );
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });

    expect(resolveCitations).toHaveBeenCalledTimes(1);
    const resolveArg = resolveCitations.mock.calls[0][0] as string;
    expect(resolveArg).toContain('[d1.s0.p1][d2.s1.p3]');
    expect(resolveArg).toContain('[d1.s0.p1] [d2.s1.p3]');

    const citeButtons = Array.from(container.querySelectorAll('button')).filter(b =>
      b.getAttribute('aria-label')?.startsWith('Citation '),
    );
    expect(citeButtons.map(b => b.textContent)).toEqual(['1', '2']);
    expect(citeButtons[0].getAttribute('aria-label')).toContain('First Source');
    expect(citeButtons[1].getAttribute('aria-label')).toContain('Second Source');

    act(() => {
      citeButtons[1].click();
    });
    expect(onOpenDocument).toHaveBeenCalledWith('src-2', 'd2.s1.p3');

    const codeEls = Array.from(container.querySelectorAll('code'));
    expect(codeEls.some(el => el.textContent === '[d9.s0.p1, d8.s0.p1]')).toBe(true);
    expect(container.querySelector('pre')?.textContent).toContain('[d7.s0.p1]');
  });

  it('prevents duplicate [1] badges when pre-linkified citations appear alongside grouped raw citations', () => {
    const content = 'Early grouped [docB.s0.p1, docC.s0.p1], known [[1](#cite:docA.s0.p1)].';

    act(() => {
      root.render(
        React.createElement(DocumentView, {
          document: makeDoc(content),
          onBack: vi.fn(),
          timeAgo: () => '1m ago',
          resolveCitations: vi.fn().mockResolvedValue([]),
        }),
      );
    });

    const chipButtons = Array.from(container.querySelectorAll('button')).filter(b =>
      b.getAttribute('aria-label')?.startsWith('Source: '),
    );
    expect(chipButtons.map(b => b.textContent)).toEqual(['2', '3', '1']);
  });
});
