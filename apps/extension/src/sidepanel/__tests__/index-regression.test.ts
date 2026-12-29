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
  });
});
