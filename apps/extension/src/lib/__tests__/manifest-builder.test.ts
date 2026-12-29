import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildBrowserManifest,
  getOutDirForBrowser,
  normalizeBrowserTarget,
} from '../manifest-builder';

const srcDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const baseManifest = JSON.parse(
  readFileSync(resolve(srcDir, 'manifest.json'), 'utf8')
) as Record<string, unknown>;

describe('manifest-builder cross-browser manifest generation', () => {
  it('normalizes target browser names and resolves output directories', () => {
    expect(normalizeBrowserTarget(undefined)).toBe('chrome');
    expect(normalizeBrowserTarget('chrome')).toBe('chrome');
    expect(normalizeBrowserTarget('FIREFOX')).toBe('firefox');
    expect(normalizeBrowserTarget('safari')).toBe('safari');
    expect(normalizeBrowserTarget('unknown')).toBe('chrome');

    expect(getOutDirForBrowser('chrome')).toBe('dist');
    expect(getOutDirForBrowser('firefox')).toBe('dist-firefox');
    expect(getOutDirForBrowser('safari')).toBe('dist-safari');
  });

  it('preserves canonical Chrome/Edge/Brave/Arc MV3 manifest intact for chrome target', () => {
    const out = buildBrowserManifest(baseManifest, 'chrome');
    expect(out.name).toBe('Vesper');
    expect(out.side_panel).toEqual({ default_path: 'sidepanel.html' });
    expect((out.permissions as string[])).toContain('sidePanel');
    expect((out.permissions as string[])).toContain('offscreen');
    expect((out.background as Record<string, unknown>).service_worker).toBe('background.js');
  });

  it('builds a valid Firefox MV3 manifest with sidebar_action, background.page, and gecko settings', () => {
    const out = buildBrowserManifest(baseManifest, 'firefox');
    expect(out.manifest_version).toBe(3);
    expect(out.name).toBe('Vesper');
    expect(out.side_panel).toBeUndefined();
    expect(out.oauth2).toBeUndefined();
    expect((out.permissions as string[])).not.toContain('sidePanel');
    expect((out.permissions as string[])).not.toContain('offscreen');
    expect(out.background).toEqual({ page: 'background.html' });
    expect(out.sidebar_action).toMatchObject({
      default_panel: 'sidepanel.html',
      default_title: 'Vesper',
    });
    expect(out.browser_specific_settings).toEqual({
      gecko: {
        id: 'vesper@astranero.dev',
        strict_min_version: '121.0',
      },
    });
  });

  it('builds a valid Safari MV3 manifest with non-persistent background page and web_accessible_resources for drawer', () => {
    const out = buildBrowserManifest(baseManifest, 'safari');
    expect(out.manifest_version).toBe(3);
    expect(out.name).toBe('Vesper');
    expect(out.side_panel).toBeUndefined();
    expect(out.oauth2).toBeUndefined();
    expect((out.permissions as string[])).not.toContain('sidePanel');
    expect((out.permissions as string[])).not.toContain('offscreen');
    expect((out.permissions as string[])).not.toContain('unlimitedStorage');
    expect(out.background).toEqual({ page: 'background.html', persistent: false });
    expect(out.web_accessible_resources).toEqual([
      {
        resources: ['sidepanel.html', 'assets/*', 'icons/*', 'transformers/*'],
        matches: ['<all_urls>'],
      },
    ]);
  });
});
