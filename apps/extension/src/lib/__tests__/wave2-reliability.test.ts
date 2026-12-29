import { describe, it, expect, vi, beforeEach } from 'vitest';
import { assertSafeDriveFolderCreation } from '../drive-guard';
import { needsReembed } from '../reindex-helper';
import i18n from '../../i18n';
import { handleFetchCustomModels } from '../../background/llm-client';
import { extractModelContextLengths } from '../../background/llm-client';

describe('Drive wrong-folder guard', () => {
  it('allows creating a new folder when no local documents have ever synced to Drive', () => {
    expect(() => assertSafeDriveFolderCreation('Magpie', 0)).not.toThrow();
  });

  it('blocks silently creating a fresh empty folder when local documents already reference Drive files', () => {
    expect(() => assertSafeDriveFolderCreation('Magpie', 12)).toThrow(/Magpie/);
    expect(() => assertSafeDriveFolderCreation('Magpie', 12)).toThrow(/12/);
  });

  it('allows creation when explicitly confirmed by caller', () => {
    expect(() => assertSafeDriveFolderCreation('Magpie', 12, true)).not.toThrow();
  });
});

describe('Re-index idempotency helper', () => {
  const vec384 = Array.from({ length: 384 }, () => 0.1);

  it('skips re-embedding when existing chunks match anchors/text and already have 384-dim embeddings', () => {
    const raw = [{ anchorId: 'd1.s0.p0', text: 'hello world' }];
    const existing = [{ anchorId: 'd1.s0.p0', text: 'hello world', embedding: vec384 }];
    expect(needsReembed(existing, raw, false)).toBe(false);
  });

  it('re-embeds when force=true (model migration)', () => {
    const raw = [{ anchorId: 'd1.s0.p0', text: 'hello world' }];
    const existing = [{ anchorId: 'd1.s0.p0', text: 'hello world', embedding: vec384 }];
    expect(needsReembed(existing, raw, true)).toBe(true);
  });

  it('re-embeds when any chunk is missing an embedding or has wrong dimension', () => {
    const raw = [{ anchorId: 'd1.s0.p0', text: 'hello world' }];
    expect(needsReembed([{ anchorId: 'd1.s0.p0', text: 'hello world' }], raw, false)).toBe(true);
    expect(needsReembed([{ anchorId: 'd1.s0.p0', text: 'hello world', embedding: [0.1, 0.2] }], raw, false)).toBe(true);
  });

  it('re-embeds when chunk count or content changed', () => {
    const raw = [{ anchorId: 'd1.s0.p0', text: 'updated text' }];
    const existing = [{ anchorId: 'd1.s0.p0', text: 'old text', embedding: vec384 }];
    expect(needsReembed(existing, raw, false)).toBe(true);
  });
});

describe('i18n Finnish locale wiring', () => {
  it('registers both en and fi translation bundles', () => {
    expect(i18n.hasResourceBundle('en', 'translation')).toBe(true);
    expect(i18n.hasResourceBundle('fi', 'translation')).toBe(true);
  });
});

describe('Model catalog context_length retention', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('extracts context_length from OpenRouter and OpenAI-compatible model entries', () => {
    const lengths = extractModelContextLengths([
      { id: 'anthropic/claude-3.5-sonnet', context_length: 200000 },
      { id: 'openai/gpt-4o', top_provider: { context_length: 128000 } },
      { id: 'local/llama3', max_context_length: 8192 },
      { id: 'unknown/model' },
    ]);
    expect(lengths).toEqual({
      'anthropic/claude-3.5-sonnet': 200000,
      'openai/gpt-4o': 128000,
      'local/llama3': 8192,
    });
  });

  it('returns modelContextLengths alongside models from handleFetchCustomModels', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          { id: 'model-a', context_length: 65536 },
          { id: 'model-b' },
        ],
      }),
    }));
    const res = await handleFetchCustomModels({ url: 'https://api.example.com/v1', apiKey: 'test-key' });
    expect(res.models).toEqual(['model-a', 'model-b']);
    expect(res.modelContextLengths).toEqual({ 'model-a': 65536 });
  });
});
