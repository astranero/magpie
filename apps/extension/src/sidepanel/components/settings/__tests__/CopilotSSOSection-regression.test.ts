// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../components/ui/button', () => ({
  Button: ({
    children,
    variant: _variant,
    size: _size,
    ...rest
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: string; size?: string }) =>
    React.createElement('button', { type: 'button', ...rest }, children),
}));

import i18n from '../../../../i18n';
import { COPILOT_PENDING_KEY } from '../../../../lib/copilot-auth';
import {
  CopilotSignedOutBody,
  CopilotSSOSection,
  reducePendingAuth,
  requestDeviceFlowCode,
  sanitizeVerificationUrl,
  sendCopilotMessage,
} from '../CopilotSSOSection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface MockChromeEnv {
  store: Record<string, unknown>;
  lastError: { message: string } | undefined;
  sendMessageMock: ReturnType<typeof vi.fn>;
  tabsCreateMock: ReturnType<typeof vi.fn>;
  storageRemoveMock: ReturnType<typeof vi.fn>;
  emitChange: (changes: Record<string, chrome.storage.StorageChange>, area?: string) => void;
}

function installMockChrome(): MockChromeEnv {
  const store: Record<string, unknown> = {};
  const listeners = new Set<
    (changes: Record<string, chrome.storage.StorageChange>, area: string) => void
  >();
  const env: MockChromeEnv = {
    store,
    lastError: undefined,
    sendMessageMock: vi.fn(),
    tabsCreateMock: vi.fn(),
    emitChange: (changes, area = 'local') => {
      listeners.forEach((fn) => fn(changes, area));
    },
    storageRemoveMock: vi.fn().mockImplementation(async (keys: string | string[]) => {
      const list = Array.isArray(keys) ? keys : [keys];
      const changes: Record<string, chrome.storage.StorageChange> = {};
      for (const k of list) {
        if (k in store) {
          changes[k] = { oldValue: store[k], newValue: undefined };
          delete store[k];
        }
      }
      if (Object.keys(changes).length > 0) {
        listeners.forEach((fn) => fn(changes, 'local'));
      }
    }),
  };

  (globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: {
      get lastError() {
        return env.lastError;
      },
      sendMessage: (msg: unknown, cb?: (res: unknown) => void) => {
        env.sendMessageMock(msg, cb);
      },
    },
    storage: {
      local: {
        get: vi.fn(async (key: string) => ({ [key]: store[key] })),
        remove: env.storageRemoveMock,
      },
      onChanged: {
        addListener: vi.fn((fn) => listeners.add(fn)),
        removeListener: vi.fn((fn) => listeners.delete(fn)),
      },
    },
    tabs: {
      create: env.tabsCreateMock,
    },
  };
  return env;
}

describe('CopilotSSOSection error handling, URL validation, and cancel cleanup', () => {
  let env: MockChromeEnv;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    env = installMockChrome();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    delete (globalThis as unknown as { chrome?: unknown }).chrome;
  });

  it('sendCopilotMessage checks chrome.runtime.lastError and surfaces transport error (FILE-12-02)', async () => {
    env.sendMessageMock.mockImplementation((_msg: unknown, cb?: (res: unknown) => void) => {
      env.lastError = { message: 'Could not establish connection. Receiving end does not exist.' };
      cb?.(undefined);
    });

    const res = await sendCopilotMessage('COPILOT_START_DEVICE_FLOW');

    expect(res).toEqual({
      success: false,
      error: 'Could not establish connection. Receiving end does not exist.',
    });
  });

  it('requestDeviceFlowCode preserves detailed background errors instead of generic message (FILE-12-02)', async () => {
    env.sendMessageMock.mockImplementation((_msg: unknown, cb?: (res: unknown) => void) => {
      env.lastError = undefined;
      cb?.({
        success: false,
        error: 'GitHub device code request failed at https://ghes.acme/login/device/code: 404 Not Found',
      });
    });

    await expect(requestDeviceFlowCode()).rejects.toThrow(
      'GitHub device code request failed at https://ghes.acme/login/device/code: 404 Not Found'
    );
  });

  it('requestDeviceFlowCode surfaces runtime.lastError and falls back when error is empty (FILE-12-02)', async () => {
    env.sendMessageMock.mockImplementationOnce((_msg: unknown, cb?: (res: unknown) => void) => {
      env.lastError = { message: 'Service worker inactive' };
      cb?.(undefined);
    });
    await expect(requestDeviceFlowCode()).rejects.toThrow('Service worker inactive');

    env.sendMessageMock.mockImplementationOnce((_msg: unknown, cb?: (res: unknown) => void) => {
      env.lastError = undefined;
      cb?.({});
    });
    await expect(requestDeviceFlowCode()).rejects.toThrow('No device code returned');
  });

  it('sanitizeVerificationUrl allows only http(s) URLs and falls back safely (FILE-12-05)', () => {
    expect(sanitizeVerificationUrl('https://github.com/login/device')).toBe(
      'https://github.com/login/device'
    );
    expect(sanitizeVerificationUrl('https://github.acme.com/login/device')).toBe(
      'https://github.acme.com/login/device'
    );
    expect(sanitizeVerificationUrl('http://localhost:8080/login/device')).toBe(
      'http://localhost:8080/login/device'
    );

    const dangerous = [
      'file:///etc/passwd',
      'chrome://settings',
      'chrome-extension://abcdef/sidepanel.html',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      '',
      'not a url',
    ];
    for (const url of dangerous) {
      expect(sanitizeVerificationUrl(url)).toBe('https://github.com/login/device');
    }
  });

  it('openVerification blocks non-http(s) verification_uri and cancelSignIn clears storage (FILE-12-05, FILE-12-01)', async () => {
    env.store[COPILOT_PENDING_KEY] = {
      userCode: 'ABCD-1234',
      verificationUri: 'chrome://settings',
      deviceCode: 'dev-code',
      expiresAt: Date.now() + 60_000,
      status: 'polling',
    };
    env.sendMessageMock.mockImplementation((_msg: unknown, cb?: (res: unknown) => void) => {
      env.lastError = undefined;
      cb?.({ configured: false });
    });

    await act(async () => {
      root.render(
        React.createElement(CopilotSSOSection, {
          enterpriseGitHubUrl: '',
          setEnterpriseGitHubUrl: vi.fn(),
          saveSettings: vi.fn(),
          customModel: '',
          copilotModels: [],
          activateProviderModel: vi.fn(),
        })
      );
    });

    const openBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Open ')
    );
    expect(openBtn).toBeDefined();
    act(() => {
      openBtn!.click();
    });
    expect(env.tabsCreateMock).toHaveBeenCalledWith({
      url: 'https://github.com/login/device',
      active: false,
    });

    const cancelBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Cancel'
    );
    expect(cancelBtn).toBeDefined();
    await act(async () => {
      cancelBtn!.click();
    });

    expect(env.storageRemoveMock).toHaveBeenCalledWith(COPILOT_PENDING_KEY);
    expect(env.store[COPILOT_PENDING_KEY]).toBeUndefined();
    expect(container.textContent).toContain('Sign in with GitHub');
    expect(container.textContent).not.toContain('ABCD-1234');
  });

  it('reducePendingAuth clears polling state when pending key is removed', () => {
    const pollingState = {
      status: 'polling' as const,
      configured: false,
      userCode: 'WXYZ-9999',
      verifyUrl: 'https://github.com/login/device',
      error: '',
    };
    expect(reducePendingAuth(pollingState, null)).toEqual({
      status: 'idle',
      configured: false,
      userCode: '',
      verifyUrl: '',
      error: '',
    });
  });

  it('reducePendingAuth marks expired polling entries as error and clears stale code (FILE-12-03)', () => {
    const idleState = {
      status: 'idle' as const,
      configured: false,
      userCode: 'OLD-CODE',
      verifyUrl: 'https://github.com/login/device',
      error: '',
    };
    const next = reducePendingAuth(
      idleState,
      {
        userCode: 'EXPD-0001',
        verificationUri: 'https://github.com/login/device',
        deviceCode: 'dev-exp',
        expiresAt: 1000,
        status: 'polling',
      },
      2000,
    );
    expect(next).toEqual({
      status: 'error',
      configured: false,
      userCode: '',
      verifyUrl: '',
      error: 'Device code expired — please try again',
    });
  });

  it('syncs cross-panel sign-out when auth key is removed and associates Enterprise GitHub label (FILE-12-03, FILE-12-06)', async () => {
    env.sendMessageMock.mockImplementation((_msg: unknown, cb?: (res: unknown) => void) => {
      env.lastError = undefined;
      cb?.({ configured: true });
    });

    await act(async () => {
      root.render(
        React.createElement(CopilotSSOSection, {
          enterpriseGitHubUrl: '',
          setEnterpriseGitHubUrl: vi.fn(),
          saveSettings: vi.fn(),
          customModel: '',
          copilotModels: [],
          activateProviderModel: vi.fn(),
        }),
      );
    });

    expect(container.textContent).toContain('Connected to GitHub Copilot');
    const urlInput = container.querySelector<HTMLInputElement>('input[type="url"]')!;
    const urlLabel = container.querySelector<HTMLLabelElement>(`label[for="${urlInput.id}"]`);
    expect(urlInput.id).toBeTruthy();
    expect(urlLabel?.textContent?.trim()).toBe('Enterprise GitHub URL');

    // Another panel signs out and removes magpie-copilot-auth.
    await act(async () => {
      env.emitChange({
        'magpie-copilot-auth': { oldValue: { accessToken: 'tok' }, newValue: undefined },
      });
    });

    expect(container.textContent).toContain('Sign in with GitHub');
    expect(container.textContent).not.toContain('Connected to GitHub Copilot');
  });

  it('hides CopilotDeviceFlowCard until device code arrives and avoids stale userCode (FILE-12-04)', async () => {
    let resolveDeviceFlow!: (res: unknown) => void;
    env.sendMessageMock.mockImplementation((msg: { action?: string }, cb?: (res: unknown) => void) => {
      env.lastError = undefined;
      if (msg.action === 'COPILOT_STATUS') {
        cb?.({ configured: false });
      } else if (msg.action === 'COPILOT_START_DEVICE_FLOW') {
        resolveDeviceFlow = (res) => cb?.(res);
      }
    });

    await act(async () => {
      root.render(
        React.createElement(CopilotSSOSection, {
          enterpriseGitHubUrl: '',
          setEnterpriseGitHubUrl: vi.fn(),
          saveSettings: vi.fn(),
          customModel: '',
          copilotModels: [],
          activateProviderModel: vi.fn(),
        }),
      );
    });

    const signInBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Sign in with GitHub'),
    )!;
    act(() => {
      signInBtn.click();
    });

    // While request is in flight, card must NOT render with an empty code.
    expect(container.textContent).toContain('Starting sign-in…');
    expect(container.textContent).not.toContain('1. Copy this code:');

    await act(async () => {
      resolveDeviceFlow({ user_code: 'FRESH-42', verification_uri: 'https://github.com/login/device' });
      await Promise.resolve();
    });

    expect(container.textContent).toContain('FRESH-42');
    expect(container.textContent).toContain('1. Copy this code:');
  });

  it('tracks copy reset timer across rapid clicks and clears on unmount (FILE-12-07) and uses AA contrast when done (XC14-06)', async () => {
    vi.useFakeTimers();
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextMock },
      configurable: true,
    });
    env.store[COPILOT_PENDING_KEY] = {
      userCode: 'COPY-777',
      verificationUri: 'https://github.com/login/device',
      deviceCode: 'dev-copy',
      expiresAt: Date.now() + 60_000,
      status: 'polling',
    };
    env.sendMessageMock.mockImplementation((_msg: unknown, cb?: (res: unknown) => void) => {
      env.lastError = undefined;
      cb?.({ configured: false });
    });

    await act(async () => {
      root.render(
        React.createElement(CopilotSSOSection, {
          enterpriseGitHubUrl: '',
          setEnterpriseGitHubUrl: vi.fn(),
          saveSettings: vi.fn(),
          customModel: '',
          copilotModels: [],
          activateProviderModel: vi.fn(),
        }),
      );
      await Promise.resolve();
    });

    const getCopyBtn = () =>
      Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.trim() === 'Copy' || b.textContent?.trim() === 'Copied',
      )!;

    await act(async () => {
      getCopyBtn().click();
      await Promise.resolve();
    });
    expect(getCopyBtn().textContent?.trim()).toBe('Copied');

    act(() => {
      vi.advanceTimersByTime(1500);
    });
    await act(async () => {
      getCopyBtn().click();
      await Promise.resolve();
    });
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(getCopyBtn().textContent?.trim()).toBe('Copied');

    // Unmount cleans up pending timer.
    expect(vi.getTimerCount()).toBe(1);
    act(() => {
      root.unmount();
    });
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });

  it('clears expired pending entry on mount instead of staying stuck in polling (FILE-12-03)', async () => {
    env.store[COPILOT_PENDING_KEY] = {
      userCode: 'STALE-12',
      verificationUri: 'https://github.com/login/device',
      deviceCode: 'dev-stale',
      expiresAt: Date.now() - 5_000,
      status: 'polling',
    };
    env.sendMessageMock.mockImplementation((_msg: unknown, cb?: (res: unknown) => void) => {
      env.lastError = undefined;
      cb?.({ configured: false });
    });

    await act(async () => {
      root.render(
        React.createElement(CopilotSSOSection, {
          enterpriseGitHubUrl: '',
          setEnterpriseGitHubUrl: vi.fn(),
          saveSettings: vi.fn(),
          customModel: '',
          copilotModels: [],
          activateProviderModel: vi.fn(),
        }),
      );
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Device code expired');
    expect(container.textContent).not.toContain('STALE-12');
    expect(container.textContent).not.toContain('Waiting for authorization');
    expect(env.storageRemoveMock).toHaveBeenCalledWith(COPILOT_PENDING_KEY);
  });

  it('uses WCAG AA emerald-700/emerald-400 confirmation styling instead of green-600 (XC14-06)', () => {
    act(() => {
      root.render(
        React.createElement(CopilotSignedOutBody, {
          auth: {
            status: 'done',
            configured: true,
            userCode: '',
            verifyUrl: '',
            error: '',
          },
          copied: false,
          onStartSignIn: vi.fn(),
          onCopyCode: vi.fn(),
          onOpenVerification: vi.fn(),
          onCancel: vi.fn(),
        }),
      );
    });

    const p = container.querySelector('p')!;
    expect(p.textContent).toContain('Connected successfully.');
    expect(p.className).toContain('text-emerald-700');
    expect(p.className).toContain('dark:text-emerald-400');
    expect(p.className).not.toContain('text-green-600');
  });

  it('uses i18n settings.copilotSignIn/copilotConnected/copilotSignOut and guards pulse animation with motion-reduce (XC-12-02, XC13-11)', async () => {
    try {
      await i18n.changeLanguage('fi');
      env.sendMessageMock.mockImplementation((_msg: unknown, cb?: (res: unknown) => void) => {
        env.lastError = undefined;
        cb?.({ configured: true });
      });

      await act(async () => {
        root.render(
          React.createElement(CopilotSSOSection, {
            enterpriseGitHubUrl: '',
            setEnterpriseGitHubUrl: vi.fn(),
            saveSettings: vi.fn(),
            customModel: '',
            copilotModels: [],
            activateProviderModel: vi.fn(),
          }),
        );
      });
      expect(container.textContent).toContain('Yhdistetty GitHub Copilotiin');
      expect(container.textContent).toContain('Kirjaudu ulos');

      // Signed-out button uses translated sign-in label
      act(() => {
        root.render(
          React.createElement(CopilotSignedOutBody, {
            auth: { status: 'idle', configured: false, userCode: '', verifyUrl: '', error: '' },
            copied: false,
            onStartSignIn: vi.fn(),
            onCopyCode: vi.fn(),
            onOpenVerification: vi.fn(),
            onCancel: vi.fn(),
          }),
        );
      });
      expect(container.textContent).toContain('Kirjaudu GitHubilla');

      // Polling status respects prefers-reduced-motion
      act(() => {
        root.render(
          React.createElement(CopilotSignedOutBody, {
            auth: {
              status: 'polling',
              configured: false,
              userCode: 'ABCD-1234',
              verifyUrl: 'https://github.com/login/device',
              error: '',
            },
            copied: false,
            onStartSignIn: vi.fn(),
            onCopyCode: vi.fn(),
            onOpenVerification: vi.fn(),
            onCancel: vi.fn(),
          }),
        );
      });
      const waitingEl = container.querySelector('.animate-pulse');
      expect(waitingEl).not.toBeNull();
      expect(waitingEl!.className).toContain('motion-reduce:animate-none');
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});
