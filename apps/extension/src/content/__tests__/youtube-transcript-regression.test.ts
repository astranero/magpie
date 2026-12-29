// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  fetchTimedtextTranscript,
  isYouTubeWatchLocation,
  tryScrapeYouTubePage,
} from '../youtube-transcript';

function mockWindowLocation(hostname: string, pathname: string, origin = `https://${hostname}`): void {
  Object.defineProperty(window, 'location', {
    value: {
      hostname,
      pathname,
      origin,
      href: `${origin}${pathname}`,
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
});
