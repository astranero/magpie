import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { THEMES } from '../lib/theme';

const extRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

describe('DESIGN.md accuracy against live UI primitives and themes (XC-19-06..10)', () => {
  const designDoc = readFileSync(resolve(extRoot, 'DESIGN.md'), 'utf8');

  it('documents all four palettes including .ghibli and all five bundled fonts', () => {
    expect(THEMES).toContain('ghibli');
    expect(designDoc).toContain('Four palettes ship');
    expect(designDoc).toContain('`.ghibli`');
    expect(designDoc).not.toContain('Single family throughout');
    for (const font of ['Geist Variable', 'Space Grotesk Variable', 'Lora Variable', 'Caveat', 'Klee One']) {
      expect(designDoc, `DESIGN.md missing bundled font ${font}`).toContain(font);
    }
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

    expect(designDoc).toContain('FlyingMagpie');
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
