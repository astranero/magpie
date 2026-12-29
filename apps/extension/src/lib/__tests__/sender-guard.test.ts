import { describe, it, expect } from 'vitest';
import {
  isExtensionOriginSender,
  isAllowedRuntimeMessage,
  isAllowedPortSender,
  CONTENT_SCRIPT_ALLOWED_ACTIONS,
} from '../sender-guard';

const EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';

describe('sender-guard', () => {
  it('allows sidepanel and offscreen senders without a tab', () => {
    const sidepanel = { id: EXT_ID, url: `chrome-extension://${EXT_ID}/sidepanel.html` };
    const offscreen = { id: EXT_ID, url: `chrome-extension://${EXT_ID}/offscreen.html` };
    expect(isExtensionOriginSender(sidepanel, EXT_ID)).toBe(true);
    expect(isExtensionOriginSender(offscreen, EXT_ID)).toBe(true);
    expect(isAllowedPortSender(sidepanel, EXT_ID)).toBe(true);
  });

  it('allows extension page opened in a browser tab (e.g. Playwright E2E)', () => {
    const extTab = {
      id: EXT_ID,
      tab: { id: 42 },
      url: `chrome-extension://${EXT_ID}/sidepanel.html`,
    };
    expect(isExtensionOriginSender(extTab, EXT_ID)).toBe(true);
    expect(isAllowedRuntimeMessage('LIST_DOCUMENTS', extTab, EXT_ID)).toBe(true);
    expect(isAllowedPortSender(extTab, EXT_ID)).toBe(true);
  });

  it('rejects senders from another extension or missing id', () => {
    const foreign = { id: 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz', url: 'https://example.com' };
    expect(isExtensionOriginSender(foreign, EXT_ID)).toBe(false);
    expect(isAllowedRuntimeMessage('toggle_sidepanel', foreign, EXT_ID)).toBe(false);
    expect(isAllowedPortSender(foreign, EXT_ID)).toBe(false);
  });

  it('restricts web-page content scripts strictly to the allowlisted actions', () => {
    const contentSender = {
      id: EXT_ID,
      tab: { id: 7 },
      url: 'https://untrusted.example.com/article',
    };
    expect(isExtensionOriginSender(contentSender, EXT_ID)).toBe(false);
    expect(isAllowedPortSender(contentSender, EXT_ID)).toBe(false);

    for (const action of CONTENT_SCRIPT_ALLOWED_ACTIONS) {
      expect(isAllowedRuntimeMessage(action, contentSender, EXT_ID)).toBe(true);
    }

    const privileged = [
      'COPILOT_GET_STATUS',
      'DRIVE_SYNC',
      'LIST_DOCUMENTS',
      'DELETE_DOCUMENT',
      'SET_SETTINGS',
      'RUN_CLI_COMMAND',
      'CLOSE_OFFSCREEN_DOCUMENT',
      'FETCH_MODELS',
    ];
    for (const action of privileged) {
      expect(isAllowedRuntimeMessage(action, contentSender, EXT_ID)).toBe(false);
    }
  });

  it('allows Firefox (moz-extension://) and Safari (safari-web-extension://) extension origins while rejecting web tabs', () => {
    const ffOrigin = 'moz-extension://12345678-1234-4123-8123-123456789abc/';
    const ffId = 'vesper@astranero.dev';
    expect(
      isExtensionOriginSender({ id: ffId, tab: { id: 1 }, url: `${ffOrigin}sidepanel.html` }, ffId, ffOrigin)
    ).toBe(true);
    expect(
      isExtensionOriginSender({ id: ffId, tab: { id: 1 }, url: 'https://evil.example/' }, ffId, ffOrigin)
    ).toBe(false);

    const safariOrigin = 'safari-web-extension://ABCDEF12-3456-7890-ABCD-EF1234567890/';
    const safariId = 'ABCDEF12-3456-7890-ABCD-EF1234567890';
    expect(
      isExtensionOriginSender({ id: safariId, tab: { id: 3 }, url: `${safariOrigin}sidepanel.html` }, safariId, safariOrigin)
    ).toBe(true);
    expect(
      isAllowedPortSender({ id: safariId, tab: { id: 3 }, url: `${safariOrigin}sidepanel.html` }, safariId, safariOrigin)
    ).toBe(true);
    expect(
      isExtensionOriginSender({ id: safariId, tab: { id: 3 }, url: 'safari-web-extension://OTHER-EXT/sidepanel.html' }, safariId, safariOrigin)
    ).toBe(false);
  });
});
