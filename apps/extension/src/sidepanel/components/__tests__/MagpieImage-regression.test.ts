// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MagpieImage } from '../MagpieImage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type SendMsgCb = (res: { found?: boolean; dataUrl?: string } | undefined) => void;

describe('MagpieImage state reset and missing docId handling (FILE-34-FILE34-04)', () => {
  let container: HTMLDivElement;
  let root: Root;
  let pendingCallbacks: Array<{ docId: string; imgId: string; cb: SendMsgCb }>;
  const origChrome = (globalThis as Record<string, unknown>).chrome;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    pendingCallbacks = [];
    (globalThis as Record<string, unknown>).chrome = {
      runtime: {
        lastError: null,
        sendMessage: vi.fn((msg: { docId: string; imgId: string }, cb: SendMsgCb) => {
          pendingCallbacks.push({ docId: msg.docId, imgId: msg.imgId, cb });
        }),
      },
    };
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    container.remove();
    (globalThis as Record<string, unknown>).chrome = origChrome;
    vi.restoreAllMocks();
  });

  it('shows not-found fallback instead of hanging when docId is missing on magpie-img://', () => {
    act(() => {
      root.render(React.createElement(MagpieImage, { src: 'magpie-img://fig-1', alt: 'Chart A' }));
    });

    expect(container.textContent).toContain('[Chart A — image not found]');
    expect(container.querySelector('.animate-pulse')).toBeNull();
    expect(pendingCallbacks).toHaveLength(0);
  });

  it('resets failed state and renders valid image when src/docId updates', () => {
    act(() => {
      root.render(React.createElement(MagpieImage, { src: 'magpie-img://missing', docId: 'doc-1' }));
    });
    expect(pendingCallbacks).toHaveLength(1);
    act(() => { pendingCallbacks[0].cb({ found: false }); });
    expect(container.textContent).toContain('image not found');

    act(() => {
      root.render(React.createElement(MagpieImage, { src: 'magpie-img://valid', docId: 'doc-2', alt: 'Diagram' }));
    });
    // Loading state is shown (not stuck on prior failure) before response resolves.
    expect(container.textContent).not.toContain('image not found');
    expect(container.querySelector('.animate-pulse')).not.toBeNull();

    act(() => { pendingCallbacks[1].cb({ found: true, dataUrl: 'data:image/png;base64,AAA' }); });
    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    expect(img!.getAttribute('src')).toBe('data:image/png;base64,AAA');
    expect(img!.getAttribute('alt')).toBe('Diagram');
  });

  it('clears stale dataUrl immediately when switching to a new image and ignores late responses', () => {
    act(() => {
      root.render(React.createElement(MagpieImage, { src: 'magpie-img://img-1', docId: 'doc-1' }));
    });
    act(() => { pendingCallbacks[0].cb({ found: true, dataUrl: 'data:image/png;base64,FIRST' }); });
    expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,FIRST');

    act(() => {
      root.render(React.createElement(MagpieImage, { src: 'magpie-img://img-2', docId: 'doc-1' }));
    });
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('.animate-pulse')).not.toBeNull();

    // Late response for img-1 must not overwrite pending img-2.
    act(() => { pendingCallbacks[0].cb({ found: true, dataUrl: 'data:image/png;base64,STALE' }); });
    expect(container.querySelector('img')).toBeNull();

    act(() => { pendingCallbacks[1].cb({ found: true, dataUrl: 'data:image/png;base64,SECOND' }); });
    expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,SECOND');
  });

  it('guards loading pulse animation with motion-reduce:animate-none (XC13-11)', () => {
    act(() => {
      root.render(React.createElement(MagpieImage, { src: 'magpie-img://fig-2', docId: 'doc-1', alt: 'Figure 2' }));
    });
    const placeholder = container.querySelector('.animate-pulse');
    expect(placeholder).not.toBeNull();
    expect(placeholder!.className).toContain('motion-reduce:animate-none');
  });
});
