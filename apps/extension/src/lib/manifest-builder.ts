// ─────────────────────────────────────────────
// Multi-Browser Manifest Builder (Chrome / Chromium, Firefox, Safari)
// ─────────────────────────────────────────────
// Transforms the canonical Chrome MV3 `src/manifest.json` into target-specific
// MV3 manifests without duplicating metadata, icons, or version numbers.

export type BuildBrowserTarget = 'chrome' | 'firefox' | 'safari';

const FIREFOX_UNSUPPORTED_PERMS = new Set(['sidePanel', 'offscreen']);
const SAFARI_UNSUPPORTED_PERMS = new Set(['sidePanel', 'offscreen', 'unlimitedStorage']);

export function normalizeBrowserTarget(raw: string | undefined): BuildBrowserTarget {
  const lowered = (raw || '').trim().toLowerCase();
  if (lowered === 'firefox') return 'firefox';
  if (lowered === 'safari') return 'safari';
  return 'chrome';
}

export function getOutDirForBrowser(target: BuildBrowserTarget): string {
  if (target === 'firefox') return 'dist-firefox';
  if (target === 'safari') return 'dist-safari';
  return 'dist';
}

function filterPermissions(perms: unknown, dropSet: ReadonlySet<string>): string[] {
  if (!Array.isArray(perms)) return [];
  return perms.filter((p): p is string => typeof p === 'string' && !dropSet.has(p));
}

export function buildBrowserManifest(
  baseManifest: Record<string, unknown>,
  target: BuildBrowserTarget
): Record<string, unknown> {
  const cloned = JSON.parse(JSON.stringify(baseManifest)) as Record<string, unknown>;
  if (target === 'chrome') return cloned;

  delete cloned.side_panel;
  delete cloned.oauth2;

  if (target === 'firefox') {
    cloned.permissions = filterPermissions(cloned.permissions, FIREFOX_UNSUPPORTED_PERMS);
    cloned.background = { page: 'background.html' };
    cloned.sidebar_action = {
      default_panel: 'sidepanel.html',
      default_title: String(cloned.name || 'Vesper'),
      default_icon: cloned.icons,
    };
    cloned.browser_specific_settings = {
      gecko: {
        id: 'vesper@astranero.dev',
        strict_min_version: '121.0',
      },
    };
    return cloned;
  }

  // Safari MV3 (macOS 13+ / Safari 16.4+ & iOS)
  cloned.permissions = filterPermissions(cloned.permissions, SAFARI_UNSUPPORTED_PERMS);
  cloned.background = { page: 'background.html', persistent: false };
  cloned.web_accessible_resources = [
    {
      resources: ['sidepanel.html', 'assets/*', 'icons/*', 'transformers/*'],
      matches: ['<all_urls>'],
    },
  ];
  return cloned;
}
