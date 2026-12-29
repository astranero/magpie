// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { VesperPulse } from '../FlyingMagpie';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

describe('VesperPulse regression tests (FILE-26-FILE-26-8)', () => {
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

  it('uses .vesper-pulse-core CSS class instead of hardcoded --background fill so dark ink-panel surfaces stay legible', () => {
    act(() => {
      root.render(React.createElement(VesperPulse));
    });

    const core = container.querySelector('circle.vesper-pulse-core');
    expect(core).not.toBeNull();
    expect(core!.getAttribute('fill')).toBeNull();
  });
});
