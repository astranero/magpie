// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';
import { FieldLog, resolvePhaseRailState } from '../FieldLog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('FieldLog semantics, contrast, wrapping, and terminal phases (FILE-76-4/5/6, XC-14-04)', () => {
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
    vi.restoreAllMocks();
  });

  it('renders <ol> with direct <li> children and flex-wrap to prevent narrow-panel clipping', () => {
    act(() => {
      root.render(
        React.createElement(FieldLog, {
          log: ['[PLANNING] Plan', '[WEB] Searching sources'],
          onStop: vi.fn(),
        }),
      );
    });

    const ol = container.querySelector('ol[aria-label="Research progress"]') as HTMLOListElement;
    expect(ol).not.toBeNull();
    expect(ol.className).toContain('flex-wrap');

    const children = Array.from(ol.children);
    expect(children).toHaveLength(4);
    for (const child of children) {
      expect(child.tagName).toBe('LI');
    }
    expect(children[1].getAttribute('aria-current')).toBe('step');
    expect(children[0].getAttribute('aria-current')).toBeNull();
  });

  it('completes all phases on done and preserves prior phases on error without spinning loader', () => {
    const doneLog = [
      '[PLANNING] Plan',
      '[WEB] Searching',
      '[SYNTHESIZING] Drafting',
      '[AUDIT] Checking',
      '[DONE] Report ready',
    ];
    expect(resolvePhaseRailState(doneLog, 'done')).toEqual({ activeIdx: 4, erroredIdx: -1 });

    act(() => {
      root.render(React.createElement(FieldLog, { log: doneLog, onStop: vi.fn() }));
    });
    const doneBadges = Array.from(container.querySelectorAll('ol li span:last-child'));
    expect(doneBadges.every(b => b.className.includes('text-white/85'))).toBe(true);
    expect(container.querySelector('.animate-spin')).toBeNull();

    const errorLog = [
      '[PLANNING] Plan',
      '[WEB] Searching',
      '[SYNTHESIZING] Writing report',
      '[ERROR] Upstream rate limit',
    ];
    expect(resolvePhaseRailState(errorLog, 'error')).toEqual({ activeIdx: 2, erroredIdx: 2 });

    act(() => {
      root.render(React.createElement(FieldLog, { log: errorLog, onStop: vi.fn() }));
    });
    const errBadges = Array.from(container.querySelectorAll('ol li span:last-child'));
    expect(errBadges[0].className).toContain('text-white/85');
    expect(errBadges[1].className).toContain('text-white/85');
    expect(errBadges[2].className).toContain('text-red-300');
    expect(errBadges[3].className).toContain('text-white/60');
    expect(container.querySelector('.animate-spin')).toBeNull();

    // AGENTS, INDEX, and QUEUE labels also use non-spinning icons.
    for (const line of ['[AGENTS] Spawning workers', '[INDEX] Indexing 4 docs', '[QUEUE] Waiting slot']) {
      act(() => {
        root.render(React.createElement(FieldLog, { log: [line], onStop: vi.fn() }));
      });
      expect(container.querySelector('.animate-spin')).toBeNull();
    }
  });

  it('meets WCAG contrast classes on ink-panel and compiles village highlight override', async () => {
    act(() => {
      root.render(
        React.createElement(FieldLog, {
          log: ['[PLANNING] Plan', '[WEB] ✗ failed.com', '[WEB] ✓ ok.com'],
          onStop: vi.fn(),
        }),
      );
    });

    // Open raw log drawer to inspect log line contrast classes too.
    const stepsBtn = container.querySelector('button[aria-expanded]') as HTMLButtonElement;
    act(() => { stepsBtn.click(); });

    const html = container.innerHTML;
    expect(html).not.toContain('text-white/35');
    expect(html).not.toContain('opacity-45');
    expect(html).not.toContain('opacity-50');
    expect(html).toContain('text-white/60');
    expect(html).toContain('opacity-70');
    const panelEl = container.firstElementChild as HTMLElement;
    expect(panelEl.className).toContain('[.village_&]:[--highlight:24_85%_64%]');

    const result = await postcss([
      tailwindcss({
        content: [{ raw: `<div class="${panelEl.className}"></div>`, extension: 'html' }],
      }),
    ]).process('@tailwind utilities;', { from: undefined });
    expect(result.css).toMatch(/\.village\s+[^\s{]+\s*\{[^}]*--highlight:\s*24 85% 64%/);
  });
});
