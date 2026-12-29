// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { downscaleImage, msg, sanitizeSegment } from '../sidepanelUtils';

describe('sidepanelUtils regressions (FILE-65-2, FILE-65-3, FILE-65-4)', () => {
  let origChrome: unknown;

  beforeEach(() => {
    origChrome = (globalThis as Record<string, unknown>).chrome;
  });

  afterEach(() => {
    (globalThis as Record<string, unknown>).chrome = origChrome;
    vi.restoreAllMocks();
  });

  describe('sanitizeSegment (FILE-65-2)', () => {
    it('never returns ".", "..", or whitespace-padded dot traversal segments', () => {
      expect(sanitizeSegment(' .. ')).toBe('');
      expect(sanitizeSegment(' . ')).toBe('');
      expect(sanitizeSegment(' /.. ')).toBe('');
      expect(sanitizeSegment(' . .. . ')).toBe('');
      expect(sanitizeSegment('...')).toBe('');
    });

    it('strips trailing dots and whitespace left after slicing to 100 chars', () => {
      const trailingDot = 'a'.repeat(99) + '.b';
      expect(sanitizeSegment(trailingDot)).toBe('a'.repeat(99));

      const trailingSpaceDot = 'a'.repeat(98) + ' .b';
      expect(sanitizeSegment(trailingSpaceDot)).toBe('a'.repeat(98));
    });

    it('strips leading dots/spaces before slicing and preserves valid internal dots', () => {
      expect(sanitizeSegment('  ..hello.world..  ')).toBe('hello.world');
      const longWithLeading = '  ... ' + 'x'.repeat(110);
      expect(sanitizeSegment(longWithLeading)).toBe('x'.repeat(100));
    });
  });

  describe('msg() synchronous throw resilience (FILE-65-3)', () => {
    it('resolves { success: false, error } instead of rejecting when sendMessage throws synchronously', async () => {
      (globalThis as Record<string, unknown>).chrome = {
        runtime: {
          lastError: null,
          sendMessage: vi.fn(() => {
            throw new Error('Extension context invalidated.');
          }),
        },
      };

      const res = await msg('GET_CHAT_HISTORY', { chatId: 'c1' });
      expect(res).toEqual({
        success: false,
        error: 'Extension context invalidated.',
      });
    });

    it('resolves { success: false, error } when chrome.runtime.sendMessage is unavailable', async () => {
      (globalThis as Record<string, unknown>).chrome = { runtime: {} };
      const res = await msg('PING');
      expect(res).toEqual({
        success: false,
        error: 'Chrome API not available',
      });
    });
  });

  describe('downscaleImage extreme aspect ratio clamping (FILE-65-4)', () => {
    it('clamps canvas height to >= 1px for 2500x1 image so toDataURL never receives a 0px canvas', async () => {
      const origFileReader = globalThis.FileReader;
      const origImage = globalThis.Image;
      const origCreateElement = document.createElement.bind(document);

      const capturedDims: Array<{ width: number; height: number }> = [];
      const drawImageSpy = vi.fn();

      vi.spyOn(document, 'createElement').mockImplementation((tagName: string) => {
        if (tagName.toLowerCase() === 'canvas') {
          const fakeCanvas = {
            width: 0,
            height: 0,
            getContext: () => ({ drawImage: drawImageSpy }),
            toDataURL: () => {
              capturedDims.push({ width: fakeCanvas.width, height: fakeCanvas.height });
              return fakeCanvas.width === 0 || fakeCanvas.height === 0
                ? 'data:,'
                : 'data:image/jpeg;base64,VALID';
            },
          };
          return fakeCanvas as unknown as HTMLCanvasElement;
        }
        return origCreateElement(tagName);
      });

      class FakeFileReader {
        result: string | null = null;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        readAsDataURL(): void {
          this.result = 'data:image/png;base64,FALLBACK';
          queueMicrotask(() => this.onload?.());
        }
      }

      class FakeImage {
        width = 2500;
        height = 1;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        set src(_v: string) {
          queueMicrotask(() => this.onload?.());
        }
      }

      globalThis.FileReader = FakeFileReader as unknown as typeof FileReader;
      globalThis.Image = FakeImage as unknown as typeof Image;

      try {
        const file = new File(['dummy'], 'strip.png', { type: 'image/png' });
        const result = await downscaleImage(file);
        expect(capturedDims).toEqual([{ width: 1024, height: 1 }]);
        expect(drawImageSpy).toHaveBeenCalledWith(expect.any(FakeImage), 0, 0, 1024, 1);
        expect(result).toBe('data:image/jpeg;base64,VALID');
      } finally {
        globalThis.FileReader = origFileReader;
        globalThis.Image = origImage;
      }
    });
  });
});
