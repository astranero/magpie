import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const extRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const repoRoot = resolve(extRoot, '../..');

interface PackageJson {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

function readJson(filePath: string): PackageJson {
  return JSON.parse(readFileSync(filePath, 'utf8')) as PackageJson;
}

describe('Monorepo and extension package.json hygiene (XC-18-01, XC-18-04, XC-18-05)', () => {
  it('declares all @fontsource* packages imported by index.css in apps/extension/package.json, not root', () => {
    const rootPkg = readJson(resolve(repoRoot, 'package.json'));
    const extPkg = readJson(resolve(extRoot, 'package.json'));
    const css = readFileSync(resolve(extRoot, 'src/sidepanel/index.css'), 'utf8');

    expect(rootPkg.dependencies?.['@fontsource-variable/lora']).toBeUndefined();
    expect(rootPkg.dependencies?.['@fontsource-variable/space-grotesk']).toBeUndefined();

    const importedFontPkgs = [...css.matchAll(/@import\s+["'](@fontsource[^/"']*\/[^/"']+)/g)].map((m) => m[1]);
    expect(importedFontPkgs.length).toBeGreaterThanOrEqual(1);
    expect(importedFontPkgs).toContain('@fontsource-variable/geist');
    for (const pkg of new Set(importedFontPkgs)) {
      expect(extPkg.dependencies?.[pkg], `Missing font package ${pkg} in apps/extension/package.json`).toBeTruthy();
    }
  });

  it('removes unused Tailwind v4 tw-animate-css and unused xstate from apps/extension/package.json', () => {
    const extPkg = readJson(resolve(extRoot, 'package.json'));
    expect(extPkg.devDependencies?.['tw-animate-css']).toBeUndefined();
    expect(extPkg.devDependencies?.['tailwindcss-animate']).toBeTruthy();
    expect(extPkg.dependencies?.['xstate']).toBeUndefined();
  });
});
