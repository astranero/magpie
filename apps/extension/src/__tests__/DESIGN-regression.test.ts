import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { THEMES } from '../lib/theme';

const extRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

describe('DESIGN.md accuracy against live Vesper UI primitives and themes (XC-19-06..10)', () => {
  const designDoc = readFileSync(resolve(extRoot, 'DESIGN.md'), 'utf8');

  it('documents Vesper Linear / Arc Precision palettes and bundled Geist Variable font', () => {
    expect(THEMES).toEqual(['dark', 'light', 'system']);
    expect(designDoc).toContain('Obsidian Dark');
    expect(designDoc).toContain('Crisp Daylight');
    expect(designDoc).toContain('Geist Variable');
    expect(designDoc).toContain('Zero bottom navigation bar');
  });

  it('documents current rounded-lg border primitive defaults without legacy AGENT_WORKSPACE warnings', () => {
    expect(designDoc).not.toContain('AGENT_WORKSPACE');
    expect(designDoc).not.toContain('rounded-none border-2');
    expect(designDoc).not.toContain('border-2 rounded-none');
    expect(designDoc).toContain('rounded-lg border');
    expect(designDoc).toContain('rounded-lg border border-border bg-popover text-popover-foreground shadow-card');
  });

  it('documents Regenerate two-step confirmation, FieldLog layout, and active Image icon usage', () => {
    expect(designDoc).not.toContain('needs no confirm');
    expect(designDoc).toContain('Replace answer?');
    expect(designDoc).toContain('3.5 s');

    expect(designDoc).toContain('VesperPulse');
    expect(designDoc).toContain('PhaseRail');
    expect(designDoc).toContain('SourceTally');
    expect(designDoc).toContain('ReadingProgress');
    expect(designDoc).toContain('RawLogDrawer');

    expect(designDoc).not.toContain('Image` was removed');
    expect(designDoc).toContain('ChatComposer');
    expect(designDoc).toContain('AddContextButton');
    expect(designDoc).not.toContain('(tw-animate-css)');
  });
});
