import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const cssPath = resolve(dirname(fileURLToPath(import.meta.url)), '../index.css');

function extractReducedMotionBlock(css: string): string {
  const start = css.indexOf('@media (prefers-reduced-motion: reduce)');
  if (start === -1) return '';
  const openIdx = css.indexOf('{', start);
  if (openIdx === -1) return '';
  let depth = 0;
  for (let i = openIdx; i < css.length; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}') {
      depth--;
      if (depth === 0) return css.slice(openIdx + 1, i);
    }
  }
  return '';
}

describe('sidepanel index.css prefers-reduced-motion guard (XC13-11)', () => {
  it('globally disables animations, transitions, and smooth scrolling under prefers-reduced-motion: reduce', () => {
    const css = readFileSync(cssPath, 'utf8');
    const block = extractReducedMotionBlock(css);
    expect(block).toBeTruthy();

    expect(block).toContain('*, *::before, *::after');
    expect(block).toContain('animation-duration: 0.01ms !important');
    expect(block).toContain('animation-iteration-count: 1 !important');
    expect(block).toContain('transition-duration: 0.01ms !important');
    expect(block).toContain('scroll-behavior: auto !important');
    expect(block).toContain('.vesper-pulse-star');
    expect(block).toContain('.vesper-pulse-ring');
  });
});
