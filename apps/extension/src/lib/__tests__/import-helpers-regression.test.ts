import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { inlineRelativeImages } from '../import-helpers';

interface FakeFile {
  size: number;
  type: string;
  content: string;
}

class MockFileReader {
  result: string | null = null;
  error: Error | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;

  readAsDataURL(file: FakeFile): void {
    const b64 = Buffer.from(file.content, 'utf8').toString('base64');
    this.result = `data:${file.type};base64,${b64}`;
    queueMicrotask(() => this.onload?.());
  }
}

function makeFileHandle(content: string, type = 'image/png') {
  const file: FakeFile = { size: content.length, type, content };
  return { getFile: async () => file };
}

describe('inlineRelativeImages regressions', () => {
  beforeEach(() => {
    vi.stubGlobal('FileReader', MockFileReader);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('skips malformed percent-encoded image paths instead of throwing URIError', async () => {
    const files = new Map<string, any>([
      ['docs/valid.png', makeFileHandle('PNGDATA')],
    ]);
    const md = 'Chart: ![growth](100%_growth.png)\nValid: ![ok](valid.png)';

    const out = await inlineRelativeImages(md, 'docs/report.md', files);

    expect(out).toContain('![growth](100%_growth.png)');
    expect(out).toContain('![ok](data:image/png;base64,');
  });

  it('inlines titled markdown images while leaving regular links and parenthetical text untouched', async () => {
    const files = new Map<string, any>([
      ['notes/diagram.png', makeFileHandle('IMG_BYTES')],
    ]);
    const md = [
      'Titled: ![arch](diagram.png "Architecture")',
      'Plain: ![plain](diagram.png)',
      'Link: [Download diagram](diagram.png)',
      'Prose: see the file (diagram.png) for details.',
    ].join('\n');

    const out = await inlineRelativeImages(md, 'notes/index.md', files);
    const expectedDataUrl = `data:image/png;base64,${Buffer.from('IMG_BYTES', 'utf8').toString('base64')}`;

    expect(out).toContain(`Titled: ![arch](${expectedDataUrl} "Architecture")`);
    expect(out).toContain(`Plain: ![plain](${expectedDataUrl})`);
    expect(out).toContain('Link: [Download diagram](diagram.png)');
    expect(out).toContain('Prose: see the file (diagram.png) for details.');
  });
});
