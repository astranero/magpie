import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';

const sidepanelDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const extRoot = resolve(sidepanelDir, '../..');
const indexCssPath = join(sidepanelDir, 'index.css');
const shadcnCssPath = join(sidepanelDir, 'shadcn-tailwind.css');

describe('sidepanel/index.css Tailwind v3 build hygiene (XC-14-01)', () => {
  it('removes Tailwind v4 imports and deletes unused shadcn-tailwind.css', () => {
    const css = readFileSync(indexCssPath, 'utf8');
    expect(css).not.toMatch(/@import\s+["']tw-animate-css["']/);
    expect(css).not.toMatch(/@import\s+["']\.\/shadcn-tailwind\.css["']/);
    expect(existsSync(shadcnCssPath)).toBe(false);
  });

  it('places every @import before all other CSS at-rules and selectors', () => {
    const css = readFileSync(indexCssPath, 'utf8');
    const root = postcss.parse(css, { from: indexCssPath });
    let seenNonImport = false;
    root.each((node) => {
      if (node.type === 'comment') return;
      if (node.type === 'atrule' && node.name === 'import') {
        expect(seenNonImport, `@import ${node.params} appeared after a non-import rule`).toBe(false);
      } else {
        seenNonImport = true;
      }
    });
  });

  it('compiles cleanly with Tailwind v3 + tailwindcss-animate and emits zero v4 directives', async () => {
    const css = readFileSync(indexCssPath, 'utf8');
    const configPath = join(extRoot, 'tailwind.config.js');
    const result = await postcss([tailwindcss(configPath)]).process(css, { from: indexCssPath });
    const out = result.css;

    expect(out).not.toMatch(/@theme\b/);
    expect(out).not.toMatch(/@utility\b/);
    expect(out).not.toMatch(/@custom-variant\b/);
    expect(out).not.toMatch(/@variant\b/);

    // Verify tailwindcss-animate and .no-scrollbar classes actually compile.
    expect(out).toContain('.animate-in');
    expect(out).toContain('.fade-in');
    expect(out).toContain('.slide-in-from-top-2');
    expect(out).toContain('.slide-in-from-bottom-2');
    expect(out).toContain('.no-scrollbar');
  }, 15_000);
});

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const sn = s / 100;
  const ln = l / 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = sn * Math.min(ln, 1 - ln);
  const f = (n: number) => ln - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
  return [f(0), f(8), f(4)];
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrastRatio(a: [number, number, number], b: [number, number, number]): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

const HSL_TOKEN_RE = /:\s*([\d.]+)\s+([\d.]+)%\s+([\d.]+)%/;

function parseHslVar(block: string, varName: string): [number, number, number] {
  const line = block.split('\n').find((l) => l.trim().startsWith(`${varName}:`));
  const m = line ? HSL_TOKEN_RE.exec(line) : null;
  expect(m, `Expected ${varName} HSL token in .ghibli`).not.toBeNull();
  return hslToRgb(Number(m![1]), Number(m![2]), Number(m![3]));
}

describe('sidepanel/index.css Vesper WCAG AA contrast & pulse indicator theming (XC-14-XC14-02, FILE-26-FILE-26-8)', () => {
  it('XC-14-XC14-02: both Obsidian Dark (.dark) and Crisp Daylight (:root) meet WCAG 2.1 AA (>= 4.5:1)', () => {
    const css = readFileSync(indexCssPath, 'utf8');
    const lightBlock = css.match(/:root\s*\{([\s\S]*?)\n\s*\}/)?.[1] ?? '';
    const darkBlock = css.match(/\.dark\s*\{([\s\S]*?)\n\s*\}/)?.[1] ?? '';
    expect(lightBlock.length).toBeGreaterThan(0);
    expect(darkBlock.length).toBeGreaterThan(0);

    for (const [label, block] of [['light', lightBlock], ['dark', darkBlock]] as const) {
      const bg = parseHslVar(block, '--background');
      const card = parseHslVar(block, '--card');
      const fg = parseHslVar(block, '--foreground');
      const mutedFg = parseHslVar(block, '--muted-foreground');
      const primary = parseHslVar(block, '--primary');
      const primaryFg = parseHslVar(block, '--primary-foreground');
      const destructive = parseHslVar(block, '--destructive');
      const destructiveFg = parseHslVar(block, '--destructive-foreground');

      expect(contrastRatio(fg, bg), `${label} fg/bg`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(mutedFg, bg), `${label} mutedFg/bg`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(mutedFg, card), `${label} mutedFg/card`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(primary, bg), `${label} primary/bg`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(primary, primaryFg), `${label} primary/primaryFg`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(destructive, bg), `${label} destructive/bg`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(destructive, destructiveFg), `${label} destructive/destructiveFg`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('FILE-26-FILE-26-8: defines .vesper-pulse-core with --background default and --ink-panel inside .ink-panel', () => {
    const css = readFileSync(indexCssPath, 'utf8');
    expect(css).toMatch(/\.vesper-pulse-core\s*\{\s*fill:\s*hsl\(var\(--background\)\);/);
    expect(css).toMatch(/\.ink-panel\s+\.vesper-pulse-core\s*\{\s*fill:\s*hsl\(var\(--ink-panel\)\);/);
  });
});
