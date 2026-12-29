import { afterEach, describe, expect, it, vi } from 'vitest';
import { materializeDocImages, rewriteDocImageRefs } from '../useWorkspaceIO';

const originalChrome = globalThis.chrome;

afterEach(() => {
  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    writable: true,
    value: originalChrome,
  });
  vi.restoreAllMocks();
});

describe('rewriteDocImageRefs / materializeDocImages (FILE-37-001)', () => {
  it('does not suffer prefix collision between md.1 and md.10..md.12', () => {
    const imgs = Array.from({ length: 12 }, (_, i) => ({
      imgId: `md.${i + 1}`,
      dataUrl: i % 2 === 0 ? 'data:image/png;base64,AAA' : 'data:image/jpeg;base64,BBB',
    }));
    const markdown = imgs
      .map((im) => `![img ${im.imgId}](magpie-img://${im.imgId})`)
      .join('\n');

    const { content, images } = rewriteDocImageRefs('doc123456789', markdown, imgs);

    expect(images).toHaveLength(12);
    expect(content).toContain('![img md.1](images/doc12345-md.1.png)');
    expect(content).toContain('![img md.10](images/doc12345-md.10.jpg)');
    expect(content).toContain('![img md.11](images/doc12345-md.11.png)');
    expect(content).toContain('![img md.12](images/doc12345-md.12.jpg)');
    expect(content).not.toContain('.png0');
    expect(content).not.toContain('.png1');
    expect(content).not.toContain('.png2');
    expect(content).not.toContain('magpie-img://');
  });

  it('handles PDF figure IDs p1.1 and p1.10 in markdown titles and HTML img tags', () => {
    const imgs = [
      { imgId: 'p1.1', dataUrl: 'data:image/png;base64,AAA' },
      { imgId: 'p1.10', dataUrl: 'data:image/png;base64,BBB' },
    ];
    const input = [
      '![fig1](magpie-img://p1.1 "First")',
      '![fig10](magpie-img://p1.10 "Tenth")',
      '<img src="magpie-img://p1.10" alt="html">',
      '![missing](magpie-img://p1.99)',
    ].join('\n');

    const { content } = rewriteDocImageRefs('abcdef12345', input, imgs);

    expect(content).toBe([
      '![fig1](images/abcdef12-p1.1.png "First")',
      '![fig10](images/abcdef12-p1.10.png "Tenth")',
      '<img src="images/abcdef12-p1.10.png" alt="html">',
      '![missing](magpie-img://p1.99)',
    ].join('\n'));
  });

  it('fetches images via LIST_DOC_IMAGES and rewrites without prefix collision', async () => {
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        runtime: {
          sendMessage: (_payload: unknown, cb: (res: unknown) => void) => {
            cb({
              success: true,
              images: [
                { imgId: 'md.1', dataUrl: 'data:image/png;base64,1' },
                { imgId: 'md.10', dataUrl: 'data:image/png;base64,10' },
              ],
            });
          },
          lastError: undefined,
        },
      },
    });

    const result = await materializeDocImages(
      'doc-0001-full',
      '![](magpie-img://md.1) and ![](magpie-img://md.10)'
    );
    expect(result.content).toBe(
      '![](images/doc-0001-md.1.png) and ![](images/doc-0001-md.10.png)'
    );
    expect(result.images).toHaveLength(2);
  });
});
