// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { imageToPngDataUrl, extractEmbeddedImages } from '../pdf-image-helpers';

class FakeImageBitmap {
  readonly width: number;
  readonly height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }
  close(): void { /* noop */ }
}

const OPS = {
  paintImageXObject: 85,
  paintInlineImageXObject: 86,
  paintImageXObjectRepeat: 88,
};

function installMockCanvas(dataUrlPrefix = 'data:image/png;base64,') {
  const drawImage = vi.fn();
  const putImageData = vi.fn();
  let drawCount = 0;

  const origCreateElement = document.createElement.bind(document);
  const createElementSpy = vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
    if (tag === 'canvas') {
      const canvas = {
        width: 0,
        height: 0,
        getContext: (kind: string) => (kind === '2d' ? { drawImage, putImageData } : null),
        toDataURL: () => `${dataUrlPrefix}${'A'.repeat(160)}_${++drawCount}`,
      };
      return canvas as unknown as HTMLCanvasElement;
    }
    return origCreateElement(tag);
  }) as typeof document.createElement);

  return { drawImage, putImageData, createElementSpy };
}

describe('pdf-image-helpers regressions (FILE-71-1 & FILE-71-2)', () => {
  const origImageBitmap = (globalThis as Record<string, unknown>).ImageBitmap;
  const origImageData = (globalThis as Record<string, unknown>).ImageData;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).ImageBitmap = FakeImageBitmap;
    (globalThis as Record<string, unknown>).ImageData = class FakeImageData {
      constructor(public data: Uint8ClampedArray, public width: number, public height: number) {}
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    (globalThis as Record<string, unknown>).ImageBitmap = origImageBitmap;
    (globalThis as Record<string, unknown>).ImageData = origImageData;
  });

  it('unwraps pdf.js v4 { data: null, bitmap: ImageBitmap } payloads (FILE-71-1)', () => {
    const { drawImage } = installMockCanvas();
    const bmp = new FakeImageBitmap(240, 160);
    const pdfV4Img = { data: null, width: 240, height: 160, bitmap: bmp };

    const res = imageToPngDataUrl(pdfV4Img);
    expect(res).not.toBeNull();
    expect(res?.width).toBe(240);
    expect(res?.height).toBe(160);
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(drawImage).toHaveBeenCalledWith(bmp, 0, 0);
  });

  it('still handles bare ImageBitmap and raw RGBA payloads while filtering tiny icons', () => {
    const { drawImage, putImageData } = installMockCanvas();
    const bareBmp = new FakeImageBitmap(128, 96);
    expect(imageToPngDataUrl(bareBmp)).toMatchObject({ width: 128, height: 96 });
    expect(drawImage).toHaveBeenCalledWith(bareBmp, 0, 0);

    const tinyBmp = { data: null, width: 32, height: 32, bitmap: new FakeImageBitmap(32, 32) };
    expect(imageToPngDataUrl(tinyBmp)).toBeNull();

    const rawRgba = { width: 80, height: 80, kind: 3, data: new Uint8ClampedArray(80 * 80 * 4) };
    expect(imageToPngDataUrl(rawRgba)).toMatchObject({ width: 80, height: 80 });
    expect(putImageData).toHaveBeenCalledTimes(1);
  });

  it('resolves g_* IDs on page.commonObjs and non-g_* IDs on page.objs without leaking timers (FILE-71-2)', async () => {
    vi.useFakeTimers();
    installMockCanvas();

    const commonBmp = new FakeImageBitmap(180, 120);
    const localBmp = new FakeImageBitmap(200, 140);
    const commonGet = vi.fn((_id: string, cb: (v: unknown) => void) => {
      queueMicrotask(() => cb({ data: null, width: 180, height: 120, bitmap: commonBmp }));
      return null;
    });
    const localGet = vi.fn((_id: string, cb: (v: unknown) => void) => {
      queueMicrotask(() => cb({ data: null, width: 200, height: 140, bitmap: localBmp }));
      return null;
    });

    const page = {
      getOperatorList: async () => ({
        fnArray: [OPS.paintImageXObject, OPS.paintImageXObject],
        argsArray: [['g_d0_f1'], ['img_p1_1']],
      }),
      commonObjs: { get: commonGet },
      objs: { get: localGet },
    };

    const images = await extractEmbeddedImages(page, 1, 10, new Set<string>(), OPS);
    expect(images).toHaveLength(2);
    expect(images[0]).toMatchObject({ imgId: 'p1.1', width: 180, height: 120 });
    expect(images[1]).toMatchObject({ imgId: 'p1.2', width: 200, height: 140 });
    expect(commonGet).toHaveBeenCalledWith('g_d0_f1', expect.any(Function));
    expect(localGet).toHaveBeenCalledWith('img_p1_1', expect.any(Function));
    expect(commonGet).toHaveBeenCalledTimes(1);
    expect(localGet).toHaveBeenCalledTimes(1);
    // Early resolution must clear the 3000ms fallback timer so none remain pending.
    expect(vi.getTimerCount()).toBe(0);
  });

  it('settles cleanly after the 3000ms timeout if an image object never resolves', async () => {
    vi.useFakeTimers();
    installMockCanvas();

    const page = {
      getOperatorList: async () => ({
        fnArray: [OPS.paintImageXObject],
        argsArray: [['g_d0_missing']],
      }),
      commonObjs: { get: vi.fn() },
      objs: { get: vi.fn() },
    };

    const promise = extractEmbeddedImages(page, 2, 10, new Set<string>(), OPS);
    await vi.advanceTimersByTimeAsync(3000);
    const images = await promise;
    expect(images).toEqual([]);
    expect(page.commonObjs.get).toHaveBeenCalledWith('g_d0_missing', expect.any(Function));
    expect(page.objs.get).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
