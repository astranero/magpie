// ─────────────────────────────────────────────
// YouTube Transcript Extraction Helpers
// ─────────────────────────────────────────────
// Attempt 1: timedtext caption track from MAIN-world player response.
// Attempt 2: open YouTube's transcript panel and read segments from the DOM.

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

function formatTimestamp(totalSeconds: number): string {
  const mins = Math.floor(totalSeconds / 60);
  const secs = Math.floor(totalSeconds % 60).toString().padStart(2, '0');
  return `[${mins}:${secs}]`;
}

function pickCaptionTrack(captionTracks: any[]): any {
  return captionTracks.find(
    (t: any) => t.languageCode === 'en' || t.languageCode === 'en-US' || t.languageCode === 'en-GB'
  ) || captionTracks[0];
}

function parseJson3Transcript(raw: string): string {
  const data = JSON.parse(raw);
  if (!data.events) return '';

  let transcriptText = '';
  for (const event of data.events) {
    if (!event.segs || event.segs.length === 0) continue;
    const textContent = event.segs.map((s: any) => s.utf8).join('').replace(/\n/g, ' ').trim();
    if (!textContent || textContent === '\n') continue;
    const startSec = (event.tStartMs || 0) / 1000;
    transcriptText += `${formatTimestamp(startSec)} ${textContent}\n`;
  }
  return transcriptText;
}

function parseXmlTranscript(raw: string): string {
  const parser = new DOMParser();
  const xmlDoc = parser.parseFromString(raw, 'text/xml');
  const textNodes = xmlDoc.getElementsByTagName('text');

  let transcriptText = '';
  for (let i = 0; i < textNodes.length; i++) {
    const start = parseFloat(textNodes[i].getAttribute('start') || '0');
    const textContent = textNodes[i].textContent
      ?.replace(/&#39;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, '&') || '';
    transcriptText += `${formatTimestamp(start)} ${textContent}\n`;
  }
  return transcriptText;
}

function isYouTubeHost(hostname: string): boolean {
  const host = (hostname || '').toLowerCase();
  return host === 'youtube.com' || host.endsWith('.youtube.com');
}

export function isYouTubeWatchLocation(loc: Pick<Location, 'hostname' | 'pathname'>): boolean {
  return isYouTubeHost(loc.hostname) && loc.pathname === '/watch';
}

function resolveSafeTimedtextUrl(baseUrl: unknown): string | null {
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) return null;
  try {
    const origin = typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'https://www.youtube.com';
    const parsed = new URL(baseUrl, origin);
    if (parsed.protocol !== 'https:' || !isYouTubeHost(parsed.hostname)) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Attempt 1: fetch the timedtext caption track from the player response.
 * YouTube increasingly requires a PO token on this endpoint and answers
 * with an empty 200 — callers MUST treat an empty result as failure.
 */
export async function fetchTimedtextTranscript(ytResponse: any): Promise<string> {
  const captionTracks = ytResponse?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
  if (!captionTracks || captionTracks.length === 0) return '';

  const track = pickCaptionTrack(captionTracks);
  const safeBaseUrl = resolveSafeTimedtextUrl(track?.baseUrl);
  if (!safeBaseUrl) return '';
  const sep = safeBaseUrl.includes('?') ? '&' : '?';
  const jsonUrl = safeBaseUrl + (safeBaseUrl.includes('fmt=json3') ? '' : `${sep}fmt=json3`);
  let transcriptRes = await fetch(jsonUrl, { credentials: 'include' });
  if (!transcriptRes.ok) {
    transcriptRes = await fetch(safeBaseUrl, { credentials: 'include' });
  }
  const transcriptTextRaw = await transcriptRes.text();
  if (!transcriptTextRaw.trim()) return '';

  try {
    return parseJson3Transcript(transcriptTextRaw);
  } catch {
    return parseXmlTranscript(transcriptTextRaw);
  }
}

const TRANSCRIPT_PANEL_SELECTOR =
  'ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-searchable-transcript"]';

function isTranscriptPanelHidden(panel: HTMLElement): boolean {
  if (panel.hasAttribute('hidden') || panel.getAttribute('aria-hidden') === 'true') {
    return true;
  }
  const visibility = panel.getAttribute('visibility');
  if (visibility && visibility !== 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED') {
    return true;
  }
  return panel.style?.display === 'none' || panel.style?.visibility === 'hidden';
}

function collectSegmentsFromRoot(root: ParentNode): string {
  const rows = root.querySelectorAll('ytd-transcript-segment-renderer');
  if (rows.length === 0) return '';
  let out = '';
  rows.forEach(row => {
    if (row.closest('[hidden], [aria-hidden="true"]')) return;
    const ts = row.querySelector('.segment-timestamp')?.textContent?.trim() ?? '';
    const text = row.querySelector('.segment-text')?.textContent?.trim() ?? '';
    if (text) out += ts ? `[${ts}] ${text}\n` : `${text}\n`;
  });
  return out;
}

function readTranscriptSegments(): string {
  const panels = Array.from(document.querySelectorAll<HTMLElement>(TRANSCRIPT_PANEL_SELECTOR));
  if (panels.length > 0) {
    for (const panel of panels) {
      if (isTranscriptPanelHidden(panel)) continue;
      const text = collectSegmentsFromRoot(panel);
      if (text) return text;
    }
    return '';
  }
  return collectSegmentsFromRoot(document);
}

function readHiddenPanelSnapshot(): string {
  const panels = Array.from(document.querySelectorAll<HTMLElement>(TRANSCRIPT_PANEL_SELECTOR));
  for (const panel of panels) {
    if (!isTranscriptPanelHidden(panel)) continue;
    const rows = panel.querySelectorAll('ytd-transcript-segment-renderer');
    let out = '';
    rows.forEach(row => {
      const ts = row.querySelector('.segment-timestamp')?.textContent?.trim() ?? '';
      const text = row.querySelector('.segment-text')?.textContent?.trim() ?? '';
      if (text) out += ts ? `[${ts}] ${text}\n` : `${text}\n`;
    });
    if (out) return out;
  }
  return '';
}

/**
 * Attempt 2: open YouTube's own transcript panel and read the segments
 * from the DOM. Immune to the PO-token requirement on direct timedtext fetches.
 */
export async function scrapeTranscriptPanel(): Promise<string> {
  let text = readTranscriptSegments();
  if (text) return text;

  const staleHiddenText = readHiddenPanelSnapshot();
  const button =
    document.querySelector<HTMLElement>('ytd-video-description-transcript-section-renderer button') ||
    document.querySelector<HTMLElement>('button[aria-label="Show transcript"]');
  if (!button) return '';
  button.click();

  for (let i = 0; i < 40; i++) {
    await sleep(250);
    text = readTranscriptSegments();
    if (text && (i > 0 || !staleHiddenText || text !== staleHiddenText)) break;
  }

  document.querySelector<HTMLElement>(
    `${TRANSCRIPT_PANEL_SELECTOR} #visibility-button button`
  )?.click();

  return text;
}

function requestMainWorldYtResponse(): Promise<any> {
  return new Promise<any>((resolve) => {
    chrome.runtime.sendMessage({ action: 'GET_MAIN_WORLD_YT_RESPONSE' }, (response) => {
      if (chrome.runtime.lastError) {
        resolve(null);
      } else {
        resolve(response?.data || null);
      }
    });
  });
}

function formatYouTubeMarkdown(
  title: string,
  author: string,
  description: string,
  transcriptText: string
): string {
  return (
    `# ${title}\n\n` +
    (author ? `**Channel:** ${author}\n\n` : '') +
    (description ? `## Description\n\n${description}\n\n` : '') +
    `## Transcript\n\n${transcriptText}`
  );
}

function getCurrentWatchVideoId(): string | null {
  const search = typeof window !== 'undefined' ? (window.location?.search || '') : '';
  return new URLSearchParams(search).get('v');
}

function isMatchingPlayerResponse(ytResponse: any, currentVideoId: string | null): boolean {
  if (!ytResponse) return false;
  const responseVideoId = ytResponse?.videoDetails?.videoId;
  if (
    currentVideoId &&
    typeof responseVideoId === 'string' &&
    responseVideoId &&
    responseVideoId !== currentVideoId
  ) {
    return false;
  }
  return true;
}

/**
 * Attempt YouTube transcript extraction when on a `/watch` page.
 * Returns null if not on YouTube or if captions cannot be obtained.
 */
export async function tryScrapeYouTubePage(fallbackTitle: string): Promise<{
  title: string;
  markdown: string;
  wordCount: number;
  kind: 'youtube';
  author: string;
} | null> {
  if (!isYouTubeWatchLocation(window.location)) {
    return null;
  }

  try {
    const rawYtResponse = await requestMainWorldYtResponse();
    const ytResponse = isMatchingPlayerResponse(rawYtResponse, getCurrentWatchVideoId())
      ? rawYtResponse
      : null;
    let transcriptText = '';
    if (ytResponse) {
      try {
        transcriptText = await fetchTimedtextTranscript(ytResponse);
      } catch (e) {
        console.log('YouTube timedtext fetch notice:', e);
      }
    }
    if (!transcriptText.trim()) {
      transcriptText = await scrapeTranscriptPanel();
    }
    if (!transcriptText.trim()) {
      console.log('YouTube transcript: no captions found via timedtext or panel; falling back to page extraction');
      return null;
    }

    const title = ytResponse?.videoDetails?.title || fallbackTitle.replace(/ - YouTube$/, '');
    const author = ytResponse?.videoDetails?.author || '';
    const description = (ytResponse?.videoDetails?.shortDescription || '').trim();
    const markdown = formatYouTubeMarkdown(title, author, description, transcriptText);
    const wordCount = markdown.split(/\s+/).filter(w => w.length > 0).length;
    return { title, markdown, wordCount, kind: 'youtube', author };
  } catch (err) {
    console.log('YouTube transcript fallback:', err);
    return null;
  }
}
