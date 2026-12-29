import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SLASH_COMMANDS } from '../lib/commands';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

describe('README.md command documentation parity (XC-19-11)', () => {
  const readme = readFileSync(resolve(repoRoot, 'README.md'), 'utf8');

  it('documents every built-in slash command from SLASH_COMMANDS', () => {
    for (const entry of SLASH_COMMANDS) {
      const escaped = entry.cmd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      expect(readme, `README.md is missing command ${entry.cmd}`).toMatch(
        new RegExp(`\\|\\s*\`${escaped}(?:\\s[^\`]+)?\``)
      );
    }
  });

  it('lists OpenAlex and PubMed for /academic and marks /create-skill instruction optional', () => {
    const academicRow = readme.split('\n').find((line) => line.includes('`/academic '));
    expect(academicRow).toBeDefined();
    expect(academicRow).toContain('OpenAlex');
    expect(academicRow).toContain('PubMed');

    expect(readme).toContain('`/create-skill [instruction]`');
    expect(readme).not.toContain('`/create-skill <instruction>`');
  });

  it('describes cross-browser MV3 Architecture accurately instead of Chrome-only copy', () => {
    const archSection = readme.split('## Architecture')[1]?.split('\n## ')[0] ?? '';
    expect(archSection).not.toContain('A Chrome MV3 extension');
    expect(archSection).toMatch(/cross-browser MV3/i);
    expect(archSection).toContain('Service Worker');
    expect(archSection).toContain('Offscreen');
    expect(archSection).toContain('Background Page');
    expect(archSection).toContain('Side Panel');
    expect(archSection).toContain('Sidebar');
    expect(archSection).toContain('Slide-over Drawer');
    expect(archSection).not.toMatch(/in-page on Firefox/i);
  });
});
