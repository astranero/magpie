import { describe, it, expect, vi, beforeEach } from 'vitest';
import { buildFrontmatter, splitFrontmatter } from '../../../lib/frontmatter';

const mockFindDocumentIds = vi.fn();
const mockGetDocument = vi.fn();
const mockListProjects = vi.fn();
const mockUpdateDocumentContent = vi.fn();
const mockAddChunks = vi.fn();
const mockInvalidateDoc = vi.fn();
const mockChatWithCustom = vi.fn();
const mockHandleSyncToDrive = vi.fn();

vi.mock('../../../lib/db', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/db')>('../../../lib/db');
  return {
    ...actual,
    findDocumentIds: (...args: unknown[]) => mockFindDocumentIds(...args),
    getDocument: (...args: unknown[]) => mockGetDocument(...args),
    listProjects: (...args: unknown[]) => mockListProjects(...args),
    updateDocumentContent: (...args: unknown[]) => mockUpdateDocumentContent(...args),
  };
});

vi.mock('../../../lib/vector-store', () => ({
  addChunksToVectorStore: (...args: unknown[]) => mockAddChunks(...args),
  invalidateDocInVectorStore: (...args: unknown[]) => mockInvalidateDoc(...args),
}));

vi.mock('../../llm-client', () => ({
  chatWithCustom: (...args: unknown[]) => mockChatWithCustom(...args),
}));

vi.mock('../drive-sync', () => ({
  handleSyncToDrive: (...args: unknown[]) => mockHandleSyncToDrive(...args),
}));

import {
  buildSynthesizedMarkdown,
  isUnsynthesizedYouTubeDoc,
  isYouTubeVideoUrl,
  synthesizePendingYouTubeDocs,
  synthesizeYouTubeCapture,
} from '../youtube-synthesis';

describe('isYouTubeVideoUrl', () => {
  it('accepts authentic YouTube watch, shorts, and youtu.be URLs', () => {
    expect(isYouTubeVideoUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe(true);
    expect(isYouTubeVideoUrl('https://m.youtube.com/watch?v=abc123')).toBe(true);
    expect(isYouTubeVideoUrl('https://youtube.com/shorts/abc123')).toBe(true);
    expect(isYouTubeVideoUrl('https://youtu.be/dQw4w9WgXcQ')).toBe(true);
  });

  it('rejects lookalike domains, non-video paths, and non-http schemes', () => {
    expect(isYouTubeVideoUrl('https://youtube.com.attacker.com/watch?v=1')).toBe(false);
    expect(isYouTubeVideoUrl('https://not-youtube.com/watch?v=1')).toBe(false);
    expect(isYouTubeVideoUrl('https://www.youtube.com/results?search_query=test')).toBe(false);
    expect(isYouTubeVideoUrl('https://youtu.be/')).toBe(false);
    expect(isYouTubeVideoUrl('javascript:alert("youtube.com/watch")')).toBe(false);
    expect(isYouTubeVideoUrl(undefined)).toBe(false);
  });
});

describe('isUnsynthesizedYouTubeDoc', () => {
  it('matches genuine unsynthesized primary YouTube captures', () => {
    const content = buildFrontmatter({
      title: 'Systems Design Deep Dive',
      type: 'youtube',
      source: 'https://www.youtube.com/watch?v=abc123',
      author: 'Tech Channel',
    }) + '# Systems Design Deep Dive\n\n## Transcript\n\n[0:00] Welcome everyone.';

    expect(isUnsynthesizedYouTubeDoc({
      url: 'https://www.youtube.com/watch?v=abc123',
      title: 'Systems Design Deep Dive',
      content,
    })).toBe(true);
  });

  it('rejects articles about YouTube and pages containing ## Transcript', () => {
    const blogAboutYt = buildFrontmatter({
      title: 'How YouTube Recommendation Works',
      type: 'web-capture',
      source: 'https://engineering.example.com/youtube-recs',
    }) + '# How YouTube Recommendation Works\n\nDetailed engineering post.';

    const podcastWithTranscript = buildFrontmatter({
      title: 'Episode 42 Interview',
      type: 'web-capture',
      source: 'https://podcast.example.com/ep42',
    }) + '# Episode 42\n\n## Transcript\n\nHost: Hello!';

    const legacyPodcastNoFm = '# Episode 42\n\n## Transcript\n\nHost: Hello!';

    expect(isUnsynthesizedYouTubeDoc({
      url: 'https://engineering.example.com/youtube-recs',
      title: 'How YouTube Recommendation Works',
      content: blogAboutYt,
    })).toBe(false);

    expect(isUnsynthesizedYouTubeDoc({
      url: 'https://podcast.example.com/ep42',
      title: 'Episode 42 Interview',
      content: podcastWithTranscript,
    })).toBe(false);

    expect(isUnsynthesizedYouTubeDoc({
      url: 'https://podcast.example.com/ep42',
      title: 'YouTube Podcast Transcript',
      content: legacyPodcastNoFm,
    })).toBe(false);
  });

  it('rejects YouTube URLs saved as web-capture, deep-research, or research sources', () => {
    const fallbackWebCapture = buildFrontmatter({
      title: 'No Captions Video',
      type: 'web-capture',
      source: 'https://www.youtube.com/watch?v=nocap',
    }) + '# No Captions Video\n\nPage body.';

    const commentResearchSource = buildFrontmatter({
      title: 'Comment on: Cool Video',
      type: 'research-sources',
      source: 'https://www.youtube.com/watch?v=xyz',
      tags: ['research-source'],
    }) + 'Great point about caching!';

    const taggedResearchSource = buildFrontmatter({
      title: 'Video Research Source',
      type: 'youtube',
      source: 'https://www.youtube.com/watch?v=xyz',
      tags: ['research-source'],
    }) + '## Transcript\n\nSnippet';

    expect(isUnsynthesizedYouTubeDoc({
      url: 'https://www.youtube.com/watch?v=nocap',
      title: 'No Captions Video',
      content: fallbackWebCapture,
    })).toBe(false);

    expect(isUnsynthesizedYouTubeDoc({
      url: 'https://www.youtube.com/watch?v=xyz',
      title: 'Comment on: Cool Video',
      content: commentResearchSource,
      isResearchSource: true,
    })).toBe(false);

    expect(isUnsynthesizedYouTubeDoc({
      url: 'https://www.youtube.com/watch?v=xyz',
      title: 'Video Research Source',
      content: taggedResearchSource,
    })).toBe(false);
  });

  it('rejects already-synthesized YouTube docs via heading or frontmatter flag', () => {
    const withSynthesizedFlag = buildFrontmatter({
      title: 'Already Done',
      type: 'youtube',
      source: 'https://www.youtube.com/watch?v=done',
      extra: { synthesized: 1 },
    }) + '# Already Done\n\n## Transcript\n\n[0:00] Hello.';

    const withHeading = buildFrontmatter({
      title: 'Already Done',
      type: 'youtube',
      source: 'https://www.youtube.com/watch?v=done',
    }) + '# Already Done\n\n## Overview & Synthesized Notes\n\nSummary here.';

    expect(isUnsynthesizedYouTubeDoc({
      url: 'https://www.youtube.com/watch?v=done',
      title: 'Already Done',
      content: withSynthesizedFlag,
    })).toBe(false);

    expect(isUnsynthesizedYouTubeDoc({
      url: 'https://www.youtube.com/watch?v=done',
      title: 'Already Done',
      content: withHeading,
    })).toBe(false);
  });

  it('still supports legacy frontmatter-less YouTube transcript captures', () => {
    expect(isUnsynthesizedYouTubeDoc({
      url: 'https://www.youtube.com/watch?v=legacy1',
      title: 'Legacy Talk',
      content: '# Legacy Talk\n\n## Transcript\n\n[0:00] Old capture.',
    })).toBe(true);

    expect(isUnsynthesizedYouTubeDoc({
      url: 'https://youtube.com.attacker.com/watch?v=spoof',
      title: 'Spoofed',
      content: '# Spoofed\n\n## Transcript\n\n[0:00] Evil.',
    })).toBe(false);
  });
});

describe('buildSynthesizedMarkdown & synthesizePendingYouTubeDocs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockHandleSyncToDrive.mockResolvedValue({ synced: 1, total: 1, errors: [] });
    mockListProjects.mockResolvedValue([{ id: 'proj-1', documentIds: ['yt-1'] }]);
    mockUpdateDocumentContent.mockResolvedValue([{ id: 'c1', docId: 'yt-1', text: 'chunk' }]);
    mockAddChunks.mockResolvedValue(undefined);
    mockChatWithCustom.mockResolvedValue(
      '## Executive Summary\n\nDetailed synthesis of the architecture, tradeoffs, and exact tooling discussed in the video.'
    );
  });

  it('strips existing frontmatter from rawMarkdown so output has a single frontmatter block', () => {
    const rawWithFrontmatter = buildFrontmatter({
      title: 'Demo Video',
      type: 'youtube',
      source: 'https://www.youtube.com/watch?v=demo',
      author: 'Demo Author',
    }) + '# Demo Video\n\n## Transcript\n\n[0:00] Hello world.';

    const out = buildSynthesizedMarkdown(
      {
        docId: 'yt-1',
        linkTarget: null,
        title: 'Demo Video',
        author: 'Demo Author',
        url: 'https://www.youtube.com/watch?v=demo',
        rawMarkdown: rawWithFrontmatter,
      },
      '## Executive Summary\n\nComprehensive summary text that exceeds fifty characters easily.'
    );

    const { yaml, body } = splitFrontmatter(out);
    expect(yaml).toContain('type: youtube');
    expect(yaml).toContain('synthesized: 1');
    expect(body).toContain('## Full Raw Transcript');
    expect(body).not.toMatch(/## Full Raw Transcript\s+---/);
    expect(body).not.toContain('tags:\n  - research-assistant');
  });

  it('only synthesizes genuine unsynthesized YouTube docs and preserves clean author metadata', async () => {
    const genuineYtContent = buildFrontmatter({
      title: 'Real Video',
      type: 'youtube',
      source: 'https://www.youtube.com/watch?v=real',
      author: 'Fireship',
    }) + '# Real Video\n\n**Channel:** Fireship\n\n## Transcript\n\n[0:00] Fast paced intro.';

    const unrelatedArticle = buildFrontmatter({
      title: 'Why YouTube Matters for Docs',
      type: 'web-capture',
      source: 'https://blog.example.com/yt',
    }) + '# Why YouTube Matters\n\n## Transcript\n\nNot a YouTube capture.';

    const docs = [
      { id: 'yt-1', title: 'Real Video', url: 'https://www.youtube.com/watch?v=real', content: genuineYtContent },
      { id: 'web-1', title: 'Why YouTube Matters for Docs', url: 'https://blog.example.com/yt', content: unrelatedArticle },
    ];
    mockFindDocumentIds.mockImplementation(async (pred: (d: any) => boolean) => docs.filter(pred).map(d => d.id));
    mockGetDocument.mockImplementation(async (id: string) => docs.find(d => d.id === id));

    const count = await synthesizePendingYouTubeDocs();
    expect(count).toBe(1);
    expect(mockFindDocumentIds).toHaveBeenCalledTimes(1);
    expect(mockGetDocument).toHaveBeenCalledTimes(1);
    expect(mockGetDocument).toHaveBeenCalledWith('yt-1');
    expect(mockUpdateDocumentContent).toHaveBeenCalledTimes(1);
    expect(mockUpdateDocumentContent.mock.calls[0][0]).toBe('yt-1');
    expect(mockHandleSyncToDrive).toHaveBeenCalledTimes(1);

    const savedMarkdown = mockUpdateDocumentContent.mock.calls[0][1] as string;
    const { yaml, body } = splitFrontmatter(savedMarkdown);
    expect(yaml).toContain('author: "Fireship"');
    expect(yaml).not.toContain('author: "\\"Fireship\\""');
    expect(body).toContain('**Channel:** Fireship');
    expect(body).not.toMatch(/## Full Raw Transcript\s+---/);
  });

  it('FILE-58-4: does not count failed or short/empty syntheses as succeeded', async () => {
    const makeYtDoc = (id: string) => ({
      id,
      title: `Video ${id}`,
      url: `https://www.youtube.com/watch?v=${id}`,
      content: buildFrontmatter({
        title: `Video ${id}`,
        type: 'youtube',
        source: `https://www.youtube.com/watch?v=${id}`,
        author: 'Channel',
      }) + `# Video ${id}\n\n## Transcript\n\n[0:00] Content for ${id}.`,
    });

    const docs = [
      makeYtDoc('yt-ok'),
      makeYtDoc('yt-short'),
      makeYtDoc('yt-err'),
    ];
    mockFindDocumentIds.mockImplementation(async (pred: (d: any) => boolean) => docs.filter(pred).map(d => d.id));
    mockGetDocument.mockImplementation(async (id: string) => docs.find(d => d.id === id));

    mockChatWithCustom
      .mockResolvedValueOnce('## Executive Summary\n\nDetailed synthesis text that easily exceeds the minimum length threshold.')
      .mockResolvedValueOnce('too short')
      .mockRejectedValueOnce(new Error('LLM request timed out'));

    const count = await synthesizePendingYouTubeDocs();
    expect(count).toBe(1);
    expect(mockUpdateDocumentContent).toHaveBeenCalledTimes(1);
    expect(mockUpdateDocumentContent.mock.calls[0][0]).toBe('yt-ok');
    expect(mockHandleSyncToDrive).toHaveBeenCalledTimes(1);

    // Direct call returns false when reindexing fails and does NOT trigger Drive sync
    mockHandleSyncToDrive.mockClear();
    mockChatWithCustom.mockResolvedValueOnce(
      '## Executive Summary\n\nAnother valid synthesis response exceeding fifty characters.'
    );
    mockUpdateDocumentContent.mockRejectedValueOnce(new Error('IDB write error'));
    const directOk = await synthesizeYouTubeCapture({
      docId: 'yt-reindex-fail',
      linkTarget: null,
      title: 'Reindex Fail',
      author: 'Channel',
      url: 'https://www.youtube.com/watch?v=reindex',
      rawMarkdown: '# Reindex Fail\n\n## Transcript\n\n[0:00] Body.',
    });
    expect(directOk).toBe(false);
    expect(mockHandleSyncToDrive).not.toHaveBeenCalled();
  });

  it('XC-08-XC-08-10: triggers background Drive re-sync after direct synthesizeYouTubeCapture succeeds', async () => {
    const ok = await synthesizeYouTubeCapture({
      docId: 'yt-direct-1',
      linkTarget: 'proj-1',
      title: 'Direct Video',
      author: 'Channel',
      url: 'https://www.youtube.com/watch?v=direct1',
      rawMarkdown: '# Direct Video\n\n## Transcript\n\n[0:00] Detailed walkthrough.',
    });

    expect(ok).toBe(true);
    expect(mockUpdateDocumentContent).toHaveBeenCalledTimes(1);
    expect(mockHandleSyncToDrive).toHaveBeenCalledTimes(1);
  });
});
