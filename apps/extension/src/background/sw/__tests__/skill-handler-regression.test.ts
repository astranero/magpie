import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  saveDocument: vi.fn(async () => ({ id: 'doc-skill-1' })),
  listDocuments: vi.fn(async () => [{ id: 'd1', title: 'Competitive Analysis', enabled: true }]),
  getChatHistory: vi.fn(async () => []),
  linkDocumentToProject: vi.fn(async () => {}),
  searchSessionChunks: vi.fn(async () => [{ text: 'Detailed market research findings.' }]),
  chatWithCustom: vi.fn(),
}));

vi.mock('../../../lib/db', () => ({
  saveDocument: mocks.saveDocument,
  listDocuments: mocks.listDocuments,
  getChatHistory: mocks.getChatHistory,
  linkDocumentToProject: mocks.linkDocumentToProject,
}));

vi.mock('../../../lib/vector-store', () => ({
  searchSessionChunks: mocks.searchSessionChunks,
}));

vi.mock('../../llm-client', () => ({
  chatWithCustom: mocks.chatWithCustom,
}));

import { loadCustomSkills, sanitizeCustomSkill } from '../../../lib/commands';
import { handleCreateSkill } from '../skill-handler';

describe('handleCreateSkill collision suffix length clamping (FILE-42-FILE-42-002)', () => {
  const g = globalThis as Record<string, unknown>;
  const originalChrome = g.chrome;
  let storageData: Record<string, unknown>;

  const validSystemPrompt =
    'You are a domain specialist in competitive intelligence. Key knowledge: track market positioning, pricing tiers, and moat durability. When answering: cite concrete benchmarks and avoid speculation.';

  beforeEach(() => {
    vi.clearAllMocks();
    storageData = {};
    g.chrome = {
      storage: {
        local: {
          get: vi.fn(async (keys: string[]) => {
            const out: Record<string, unknown> = {};
            for (const k of keys) {
              if (k in storageData) out[k] = storageData[k];
            }
            return out;
          }),
          set: vi.fn(async (items: Record<string, unknown>) => {
            Object.assign(storageData, items);
          }),
        },
      },
    };
  });

  afterEach(() => {
    g.chrome = originalChrome;
  });

  it('clamps colliding 24-char skill commands so sanitizeCustomSkill and loadCustomSkills retain them', async () => {
    storageData.customSkills = [
      { cmd: '/competitive-intelligence', desc: 'Existing', systemPrompt: validSystemPrompt },
    ];
    mocks.chatWithCustom.mockResolvedValue(
      JSON.stringify({
        cmd: '/competitive-intelligence',
        desc: 'Competitive intel analyst',
        systemPrompt: validSystemPrompt,
      })
    );

    const res = await handleCreateSkill({ projectId: 'proj-1', instruction: 'competitive intel' });

    expect(res.cmd).toBe('/competitive-intelligen-2');
    expect((res.cmd as string).length).toBeLessThanOrEqual(25);
    expect(sanitizeCustomSkill({
      cmd: res.cmd as string,
      desc: res.desc as string,
      systemPrompt: res.systemPrompt as string,
    })).not.toBeNull();

    const loaded = await loadCustomSkills();
    expect(loaded.map((c) => c.cmd)).toContain(res.cmd);
  });

  it('handles multi-digit suffixes and strips trailing hyphens at the truncation boundary', async () => {
    // 25 chars total ('/' + 24 chars), with a hyphen right at slice(0, 23) boundary
    const baseCmd = '/123456789012345678901-23';
    storageData.customSkills = [
      { cmd: baseCmd, desc: 'Existing 1', systemPrompt: validSystemPrompt },
      ...Array.from({ length: 8 }, (_, i) => ({
        cmd: `/123456789012345678901-${i + 2}`,
        desc: `Existing ${i + 2}`,
        systemPrompt: validSystemPrompt,
      })),
    ];
    mocks.chatWithCustom.mockResolvedValue(
      JSON.stringify({
        cmd: baseCmd,
        desc: 'Boundary test skill',
        systemPrompt: validSystemPrompt,
      })
    );

    const res = await handleCreateSkill({ projectId: 'proj-1', instruction: 'boundary test' });

    expect(res.cmd).toBe('/123456789012345678901-10');
    expect((res.cmd as string).length).toBeLessThanOrEqual(25);
    expect(res.cmd).not.toContain('--');
    const loaded = await loadCustomSkills();
    expect(loaded.map((c) => c.cmd)).toContain(res.cmd);
  });
});
