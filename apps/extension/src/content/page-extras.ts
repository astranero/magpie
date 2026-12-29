// ─────────────────────────────────────────────
// Page Extras Harvesting (Links, Site Nav, Comments, Mailbox)
// ─────────────────────────────────────────────
// Supplements Readability output with navigational links, comment discussions,
// site generator metadata, and visible webmail rows.

import { extractMailboxList } from './mailbox';

interface LinkCollectOpts {
  minLen: number;
  maxLen: number;
  maxItems: number;
  initialSeen?: Set<string>;
}

function collectUniqueLinks(
  anchors: HTMLAnchorElement[],
  pageUrl: string,
  opts: LinkCollectOpts
): string[] {
  const seen = opts.initialSeen ?? new Set<string>();
  const pageBase = pageUrl.split('#')[0];
  const items: string[] = [];

  for (const a of anchors) {
    const text = (a.textContent || '').replace(/\s+/g, ' ').trim();
    if (text.length < opts.minLen || text.length > opts.maxLen) continue;
    let abs: string;
    try { abs = new URL(a.getAttribute('href')!, window.location.href).href; } catch { continue; }
    if (!/^https?:\/\//.test(abs) || abs.split('#')[0] === pageBase || seen.has(abs)) continue;
    seen.add(abs);
    items.push(`- [${text.replace(/[\[\]]/g, '')}](${abs})`);
    if (items.length >= opts.maxItems) break;
  }
  return items;
}

function harvestPageLinksSection(markdown: string, url: string): string {
  const mdLinkCount = (markdown.match(/\]\(https?:\/\//g) || []).length;
  if (mdLinkCount >= 15) return '';

  const anchors = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href]'));
  const items = collectUniqueLinks(anchors, url, { minLen: 4, maxLen: 120, maxItems: 150 });
  return items.length >= 15 ? `\n\n## Links on this page\n\n${items.join('\n')}` : '';
}

function harvestSiteNavSection(markdown: string, url: string): string {
  const navSeen = new Set<string>(
    Array.from(markdown.matchAll(/\]\((https?:\/\/[^)\s]+)\)/g)).map(m => m[1])
  );
  const anchors = Array.from(document.querySelectorAll<HTMLAnchorElement>(
    'nav a[href], header a[href], footer a[href], [role="navigation"] a[href]'
  ));
  const navItems = collectUniqueLinks(anchors, url, {
    minLen: 2,
    maxLen: 60,
    maxItems: 40,
    initialSeen: navSeen,
  });
  return navItems.length > 0 ? `\n\n## Site navigation\n\n${navItems.join('\n')}` : '';
}

function collectCommentContainers(): HTMLElement[] {
  const commentSel = '#comments, .comments, #disqus_thread, [id*="comment-list"], [class*="comment-list"], [class*="responses"], [class*="discussion"]';
  const containers: HTMLElement[] = [];
  for (const el of Array.from(document.querySelectorAll<HTMLElement>(commentSel))) {
    if (containers.some(c => c.contains(el))) continue;
    containers.push(el);
  }
  return containers;
}

function harvestPageExtrasSection(): string {
  const extras: string[] = [];
  const generator = document.querySelector('meta[name="generator"]')?.getAttribute('content')?.trim();
  if (generator) extras.push(`**Site generator:** ${generator}`);

  const commentText = collectCommentContainers()
    .map(el => (el.innerText || '').replace(/\n{3,}/g, '\n\n').trim())
    .filter(t => t.length > 40)
    .join('\n\n---\n\n')
    .slice(0, 3500);
  if (commentText) extras.push(`### Comments / discussion\n\n${commentText}`);

  return extras.length > 0 ? `\n\n## Page extras (comments & build info)\n\n${extras.join('\n\n')}` : '';
}

function harvestMailboxSection(): string {
  try {
    const mailbox = extractMailboxList(document, window.location.hostname);
    if (mailbox.length > 0) {
      return `\n\n## Mailbox — messages visible on this page\n\n${mailbox.join('\n')}`;
    }
  } catch { /* extraction is best-effort — never break page capture over it */ }
  return '';
}

/**
 * Append rescued page links, site navigation, comments/generator info, and
 * webmail rows onto extracted markdown in exact order.
 */
export function appendPageExtras(markdown: string, url: string): string {
  let out = markdown;
  out += harvestPageLinksSection(out, url);
  out += harvestSiteNavSection(out, url);
  out += harvestPageExtrasSection();
  out += harvestMailboxSection();
  return out;
}
