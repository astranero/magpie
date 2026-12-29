// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  fetchTimedtextTranscript,
  isYouTubeWatchLocation,
  scrapeTranscriptPanel,
  tryScrapeYouTubePage,
} from '../youtube-transcript';

function mockWindowLocation(
  hostname: string,
  pathname: string,
  origin = `https://${hostname}`,
  search = '',
): void {
  Object.defineProperty(window, 'location', {
    value: {
      hostname,
      pathname,
      origin,
      search,
      href: `${origin}${pathname}${search}`,
    },
    configurable: true,
    writable: true,
  });
}

describe('youtube-transcript hostname validation', () => {
  const originalLocation = window.location;

  beforeEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  afterEach(() => {
    Object.defineProperty(window, 'location', {
      value: originalLocation,
      configurable: true,
      writable: true,
    });
    vi.unstubAllGlobals();
  });

  it('matches only exact youtube.com or subdomains on /watch', () => {
    expect(isYouTubeWatchLocation({ hostname: 'youtube.com', pathname: '/watch' })).toBe(true);
    expect(isYouTubeWatchLocation({ hostname: 'www.youtube.com', pathname: '/watch' })).toBe(true);
    expect(isYouTubeWatchLocation({ hostname: 'm.youtube.com', pathname: '/watch' })).toBe(true);

    expect(isYouTubeWatchLocation({ hostname: 'youtube.com.attacker.com', pathname: '/watch' })).toBe(false);
    expect(isYouTubeWatchLocation({ hostname: 'not-youtube.com', pathname: '/watch' })).toBe(false);
    expect(isYouTubeWatchLocation({ hostname: 'myyoutube.com', pathname: '/watch' })).toBe(false);
    expect(isYouTubeWatchLocation({ hostname: 'www.youtube.com', pathname: '/results' })).toBe(false);
    expect(isYouTubeWatchLocation({ hostname: 'www.youtube.com', pathname: '/watch/extra' })).toBe(false);
  });

  it('immediately returns null on spoofed domains without messaging, fetching, or clicking transcript buttons', async () => {
    const sendMessage = vi.fn();
    const fetchMock = vi.fn();
    vi.stubGlobal('chrome', { runtime: { sendMessage } });
    vi.stubGlobal('fetch', fetchMock);

    const onClick = vi.fn();
    document.body.innerHTML = '<button aria-label="Show transcript">Show transcript</button>';
    document.querySelector('button')!.addEventListener('click', onClick);

    mockWindowLocation('youtube.com.attacker.com', '/watch');
    expect(await tryScrapeYouTubePage('Spoofed Page')).toBeNull();

    mockWindowLocation('not-youtube.com', '/watch');
    expect(await tryScrapeYouTubePage('Spoofed Page')).toBeNull();

    expect(sendMessage).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(onClick).not.toHaveBeenCalled();
  });

  it('rejects untrusted non-YouTube track.baseUrl in fetchTimedtextTranscript', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    mockWindowLocation('www.youtube.com', '/watch');

    const transcript = await fetchTimedtextTranscript({
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [
            { languageCode: 'en', baseUrl: 'https://attacker.example/steal?v=1' },
          ],
        },
      },
    });

    expect(transcript).toBe('');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('extracts timedtext transcript on genuine www.youtube.com/watch', async () => {
    mockWindowLocation('www.youtube.com', '/watch');
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      text: async () => JSON.stringify({
        events: [{ tStartMs: 12000, segs: [{ utf8: 'Hello YouTube world' }] }],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: (_msg: unknown, cb: (res: unknown) => void) => {
          cb({
            data: {
              videoDetails: { title: 'Real Video', author: 'Real Channel', shortDescription: 'Desc' },
              captions: {
                playerCaptionsTracklistRenderer: {
                  captionTracks: [
                    { languageCode: 'en', baseUrl: 'https://www.youtube.com/api/timedtext?v=abc&lang=en' },
                  ],
                },
              },
            },
          });
        },
      },
    });

    const res = await tryScrapeYouTubePage('Real Video - YouTube');
    expect(res).not.toBeNull();
    expect(res!.kind).toBe('youtube');
    expect(res!.title).toBe('Real Video');
    expect(res!.author).toBe('Real Channel');
    expect(res!.markdown).toContain('[0:12] Hello YouTube world');
  });

  it('XC-09-07: ignores stale ytInitialPlayerResponse from a previous video after SPA navigation', async () => {
    mockWindowLocation('www.youtube.com', '/watch', 'https://www.youtube.com', '?v=videoB');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: (_msg: unknown, cb: (res: unknown) => void) => {
          cb({
            data: {
              videoDetails: {
                videoId: 'videoA',
                title: 'Stale Video A Title',
                author: 'Stale Channel A',
                shortDescription: 'Stale description A',
              },
              captions: {
                playerCaptionsTracklistRenderer: {
                  captionTracks: [
                    { languageCode: 'en', baseUrl: 'https://www.youtube.com/api/timedtext?v=videoA&lang=en' },
                  ],
                },
              },
            },
          });
        },
      },
    });

    // Open visible transcript panel for video B
    document.body.innerHTML =
      `<ytd-engagement-panel-section-list-renderer target-id="engagement-panel-searchable-transcript" visibility="ENGAGEMENT_PANEL_VISIBILITY_EXPANDED">` +
      `<ytd-transcript-segment-renderer><div class="segment-timestamp">0:05</div><div class="segment-text">Fresh Video B transcript</div></ytd-transcript-segment-renderer>` +
      `</ytd-engagement-panel-section-list-renderer>`;

    const res = await tryScrapeYouTubePage('Video B Title - YouTube');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(res).not.toBeNull();
    expect(res!.title).toBe('Video B Title');
    expect(res!.author).toBe('');
    expect(res!.markdown).toContain('[0:05] Fresh Video B transcript');
    expect(res!.markdown).not.toContain('Stale Video A Title');
    expect(res!.markdown).not.toContain('Stale Channel A');
    expect(res!.markdown).not.toContain('Stale description A');
  });

  it('XC-09-07: ignores hidden transcript panel segments and re-opens panel to load fresh segments', async () => {
    vi.useFakeTimers();
    try {
      document.body.innerHTML =
        `<button aria-label="Show transcript">Show transcript</button>` +
        `<ytd-engagement-panel-section-list-renderer target-id="engagement-panel-searchable-transcript" visibility="ENGAGEMENT_PANEL_VISIBILITY_HIDDEN">` +
        `<div id="visibility-button"><button id="close-btn">Close</button></div>` +
        `<ytd-transcript-segment-renderer><div class="segment-timestamp">0:01</div><div class="segment-text">Stale hidden segment</div></ytd-transcript-segment-renderer>` +
        `</ytd-engagement-panel-section-list-renderer>`;

      const showBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Show transcript"]')!;
      const panel = document.querySelector<HTMLElement>('ytd-engagement-panel-section-list-renderer')!;
      const closeClick = vi.fn();
      document.getElementById('close-btn')!.addEventListener('click', closeClick);

      showBtn.addEventListener('click', () => {
        panel.setAttribute('visibility', 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED');
        panel.querySelector('.segment-timestamp')!.textContent = '0:10';
        panel.querySelector('.segment-text')!.textContent = 'Fresh opened segment';
      });

      const promise = scrapeTranscriptPanel();
      await vi.advanceTimersByTimeAsync(300);
      const text = await promise;
      expect(text).toBe('[0:10] Fresh opened segment\n');
      expect(closeClick).toHaveBeenCalledTimes(1);

      // When panel is hidden and no Show transcript button exists, do NOT return stale segments
      document.body.innerHTML =
        `<ytd-engagement-panel-section-list-renderer target-id="engagement-panel-searchable-transcript" visibility="ENGAGEMENT_PANEL_VISIBILITY_HIDDEN">` +
        `<ytd-transcript-segment-renderer><div class="segment-timestamp">0:01</div><div class="segment-text">Stale hidden segment</div></ytd-transcript-segment-renderer>` +
        `</ytd-engagement-panel-section-list-renderer>`;
      expect(await scrapeTranscriptPanel()).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });
});
