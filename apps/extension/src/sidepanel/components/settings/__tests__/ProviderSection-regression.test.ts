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

vi.mock('../../../../components/ui/input', () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) =>
    React.createElement('input', props),
}));

vi.mock('../LocalCliSection', () => ({
  CompanionTokenField: ({ visible }: { visible: boolean }) =>
    visible
      ? React.createElement(
          'div',
          { 'data-testid': 'companion-token-field' },
          React.createElement('label', null, 'Companion token'),
          React.createElement('input', {
            type: 'password',
            placeholder: 'Generate one, then pass it to the companion',
          }),
        )
      : null,
  DetectedCliOptions: () => null,
  buildCliModelEntries: (clis: string[]) =>
    clis.map((c) => ({ model: `Local CLI (${c})`, group: 'Local CLI', meta: `cli-${c}` })),
  resolveCliDisplayValue: (tpl: string) =>
    tpl === 'auto' ? 'Local CLI (Smart Auto-Select)' : `Local CLI (${tpl})`,
  resolveCliTemplate: (meta: string) => meta.replace(/^cli-/, ''),
}));

import i18n from '../../../../i18n';
import { ProviderSection, type ProviderSectionProps } from '../ProviderSection';
import {
  COPILOT_SSO_SENTINEL,
  resolveMainModelState,
  sanitizeByokKey,
} from '../ProviderSection-helpers';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function installMockChrome(initial: Record<string, unknown> = {}) {
  const store: Record<string, unknown> = { ...initial };
  const listeners = new Set<
    (changes: Record<string, chrome.storage.StorageChange>, area: string) => void
  >();
  const storageGetMock = vi.fn(async (keys: string | string[]) => {
    const list = Array.isArray(keys) ? keys : [keys];
    const out: Record<string, unknown> = {};
    for (const k of list) {
      if (k in store) out[k] = store[k];
    }
    return out;
  });
  const storageSetMock = vi.fn(async (patch: Record<string, unknown>) => {
    const changes: Record<string, chrome.storage.StorageChange> = {};
    for (const [k, v] of Object.entries(patch)) {
      changes[k] = { oldValue: store[k], newValue: v };
      store[k] = v;
    }
    listeners.forEach((fn) => fn(changes, 'local'));
  });
  const sendMessageMock = vi.fn();

  const env = {
    store,
    lastError: undefined as { message: string } | undefined,
    storageGetMock,
    storageSetMock,
    sendMessageMock,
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
        get: storageGetMock,
        set: storageSetMock,
      },
      onChanged: {
        addListener: vi.fn((fn) => listeners.add(fn)),
        removeListener: vi.fn((fn) => listeners.delete(fn)),
      },
    },
  };
  return env;
}

type MockChromeEnv = ReturnType<typeof installMockChrome>;

function makeProps(overrides: Partial<ProviderSectionProps> = {}): ProviderSectionProps {
  return {
    customUrl: 'https://openrouter.ai/api/v1',
    setCustomUrl: vi.fn(),
    customKey: 'sk-user-key',
    setCustomKey: vi.fn(),
    customModel: 'openai/gpt-4.1',
    visionModel: '',
    setVisionModel: vi.fn(),
    classificationModel: '',
    setClassificationModel: vi.fn(),
    customModels: ['openai/gpt-4.1'],
    copilotModels: [],
    byokModels: ['openai/gpt-4.1'],
    activateProviderModel: vi.fn(),
    fetchCustomModels: vi.fn(),
    saveSettings: vi.fn(),
    routeChatThroughCli: 'disabled',
    setRouteChatThroughCli: vi.fn(),
    cliCommandTemplate: 'auto',
    setCliCommandTemplate: vi.fn(),
    localMcpCompanionUrl: 'http://localhost:3920/mcp',
    ...overrides,
  };
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('ProviderSection regressions (XC-19-04, FILE-23-1, FILE-23-2, FILE-23-3, XC-12-02)', () => {
  let env: MockChromeEnv;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    await i18n.changeLanguage('en');
    env = installMockChrome();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 401, json: async () => ({}) })),
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    act(() => {
      root.unmount();
    });
    container.remove();
    delete (globalThis as unknown as { chrome?: unknown }).chrome;
    await i18n.changeLanguage('en');
  });

  it('renders CompanionTokenField even when detect_clis fails with 401 on fresh setup (XC-19-04)', async () => {
    await act(async () => {
      root.render(React.createElement(ProviderSection, makeProps()));
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Companion token');
    const tokenInput = container.querySelector(
      'input[placeholder="Generate one, then pass it to the companion"]',
    );
    expect(tokenInput).not.toBeNull();
  });

  it('associates Base URL and API Key labels with their inputs via htmlFor/id (FILE-23-3)', async () => {
    await act(async () => {
      root.render(React.createElement(ProviderSection, makeProps()));
    });

    for (const labelText of ['Base URL', 'API Key']) {
      const label = Array.from(container.querySelectorAll('label')).find(
        (el) => el.textContent?.trim() === labelText,
      );
      expect(label, `Missing label "${labelText}"`).toBeDefined();
      const htmlFor = label!.getAttribute('for');
      expect(htmlFor, `Missing htmlFor on "${labelText}"`).toBeTruthy();
      const input = document.getElementById(htmlFor!);
      expect(input, `Missing input with id "${htmlFor}"`).not.toBeNull();
    }
  });

  it('does not leak Copilot models or active Copilot model into MainModelField when byokModels is empty (FILE-23-1)', async () => {
    await act(async () => {
      root.render(
        React.createElement(
          ProviderSection,
          makeProps({
            customUrl: 'https://api.githubcopilot.com/v1',
            customKey: '__copilot_sso__',
            customModel: 'gpt-4o',
            customModels: ['gpt-4o', 'claude-sonnet-4'],
            copilotModels: ['gpt-4o', 'claude-sonnet-4'],
            byokModels: [],
          }),
        ),
      );
    });

    const trigger = container.querySelector(
      'button[aria-label="AI provider model"]',
    ) as HTMLButtonElement | null;
    expect(trigger).not.toBeNull();
    expect(trigger!.textContent).not.toContain('gpt-4o');

    act(() => {
      trigger!.click();
    });
    const listbox = container.querySelector('[role="listbox"]');
    expect(listbox).not.toBeNull();
    expect(listbox!.textContent).not.toContain('gpt-4o');
    expect(listbox!.textContent).not.toContain('claude-sonnet-4');
  });

  it('isolates BYOK Base URL, API Key, and Fetch from Copilot SSO sentinel and URL (FILE-23-2)', async () => {
    env = installMockChrome({
      byokUrl: 'https://openrouter.ai/api/v1',
      byokKey: 'sk-byok-saved',
    });
    const props = makeProps({
      customUrl: 'https://api.githubcopilot.com/v1',
      customKey: '__copilot_sso__',
      customModel: 'gpt-4o',
      customModels: ['gpt-4o'],
      copilotModels: ['gpt-4o'],
      byokModels: [],
    });

    await act(async () => {
      root.render(React.createElement(ProviderSection, props));
      await Promise.resolve();
    });

    const urlInput = container.querySelector(
      'input[placeholder="https://openrouter.ai/api/v1"]',
    ) as HTMLInputElement;
    const keyInput = container.querySelector('input[placeholder="sk-..."]') as HTMLInputElement;
    expect(urlInput.value).toBe('https://openrouter.ai/api/v1');
    expect(keyInput.value).toBe('sk-byok-saved');
    expect(keyInput.value).not.toBe('__copilot_sso__');

    // Editing & blurring updates ONLY byokUrl/byokKey in storage without overwriting Copilot
    await act(async () => {
      setInputValue(urlInput, 'https://api.openai.com/v1');
      setInputValue(keyInput, 'sk-new-byok');
    });
    await act(async () => {
      keyInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      await Promise.resolve();
    });

    expect(props.setCustomUrl).not.toHaveBeenCalled();
    expect(props.setCustomKey).not.toHaveBeenCalled();
    expect(props.saveSettings).not.toHaveBeenCalled();
    expect(env.store.byokUrl).toBe('https://api.openai.com/v1');
    expect(env.store.byokKey).toBe('sk-new-byok');
    expect(env.store.customKey).toBeUndefined();

    // Clicking Fetch uses BYOK credentials, never sends __copilot_sso__, and stores byokModels only
    env.sendMessageMock.mockImplementationOnce((_msg: unknown, cb?: (res: unknown) => void) => {
      cb?.({ success: true, models: ['gpt-4.1', 'o4-mini'] });
    });
    const fetchBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Fetch',
    );
    expect(fetchBtn).toBeDefined();

    await act(async () => {
      fetchBtn!.click();
      await Promise.resolve();
    });

    expect(props.fetchCustomModels).not.toHaveBeenCalled();
    expect(env.sendMessageMock).toHaveBeenCalledWith(
      {
        action: 'FETCH_CUSTOM_MODELS',
        url: 'https://api.openai.com/v1',
        apiKey: 'sk-new-byok',
      },
      expect.any(Function),
    );
    expect(env.store.byokModels).toEqual(['gpt-4.1', 'o4-mini']);
    expect(env.store.customModels).toBeUndefined();
  });

  it('uses i18n settings.provider and settings.providerSub translations (XC-12-02 owned slice)', async () => {
    await i18n.changeLanguage('fi');
    await act(async () => {
      root.render(React.createElement(ProviderSection, makeProps()));
    });
    expect(container.textContent).toContain('Tekoälypalvelun asetukset');
    expect(container.textContent).toContain('Määritä tekoälypalvelu');
  });

  it('shows empty BYOK fields and alerts on Fetch when Copilot is active with no saved BYOK URL (FILE-23-2)', async () => {
    env = installMockChrome({ byokKey: COPILOT_SSO_SENTINEL });
    const props = makeProps({
      customUrl: 'https://api.githubcopilot.com/v1',
      customKey: COPILOT_SSO_SENTINEL,
      customModel: 'gpt-4o',
      customModels: ['gpt-4o'],
      copilotModels: ['gpt-4o'],
      byokModels: [],
    });

    await act(async () => {
      root.render(React.createElement(ProviderSection, props));
      await Promise.resolve();
    });

    const urlInput = container.querySelector(
      'input[placeholder="https://openrouter.ai/api/v1"]',
    ) as HTMLInputElement;
    const keyInput = container.querySelector('input[placeholder="sk-..."]') as HTMLInputElement;
    expect(urlInput.value).toBe('');
    expect(keyInput.value).toBe('');
    expect(sanitizeByokKey(COPILOT_SSO_SENTINEL)).toBe('');

    const fetchBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Fetch',
    );
    await act(async () => {
      fetchBtn!.click();
      await Promise.resolve();
    });

    expect(props.fetchCustomModels).not.toHaveBeenCalled();
    expect(env.sendMessageMock).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Base URL');
  });

  it('resolveMainModelState keeps legacy customModels for BYOK and hides Copilot models under Copilot SSO (FILE-23-1)', () => {
    expect(
      resolveMainModelState({
        byokModels: [],
        customModels: ['gpt-4o'],
        customModel: 'gpt-4o',
        customKey: COPILOT_SSO_SENTINEL,
        routeChatThroughCli: 'disabled',
        cliCommandTemplate: 'auto',
      }),
    ).toEqual({ providerList: [], value: '' });

    expect(
      resolveMainModelState({
        byokModels: ['openai/gpt-4.1'],
        customModels: ['gpt-4o'],
        customModel: 'gpt-4o',
        customKey: COPILOT_SSO_SENTINEL,
        routeChatThroughCli: 'disabled',
        cliCommandTemplate: 'auto',
      }),
    ).toEqual({ providerList: ['openai/gpt-4.1'], value: '' });

    expect(
      resolveMainModelState({
        byokModels: [],
        customModels: ['legacy-byok-model'],
        customModel: 'legacy-byok-model',
        customKey: 'sk-real-key',
        routeChatThroughCli: 'disabled',
        cliCommandTemplate: 'auto',
      }),
    ).toEqual({ providerList: ['legacy-byok-model'], value: 'legacy-byok-model' });
  });

  it('C3-V2: flushes unblurred BYOK edits on unmount without writing when untouched', async () => {
    env = installMockChrome({
      byokUrl: 'https://openrouter.ai/api/v1',
      byokKey: 'sk-initial',
    });
    const props = makeProps({
      customUrl: 'https://api.githubcopilot.com/v1',
      customKey: COPILOT_SSO_SENTINEL,
      customModel: 'gpt-4o',
      customModels: ['gpt-4o'],
      copilotModels: ['gpt-4o'],
      byokModels: [],
    });

    await act(async () => {
      root.render(React.createElement(ProviderSection, props));
      await Promise.resolve();
    });

    // Unmounting without edits must NOT write to chrome.storage.local
    act(() => {
      root.unmount();
    });
    expect(env.storageSetMock).not.toHaveBeenCalled();

    // Remount, edit without blurring, and unmount -> must flush edits
    root = createRoot(container);
    await act(async () => {
      root.render(React.createElement(ProviderSection, props));
      await Promise.resolve();
    });
    const urlInput = container.querySelector(
      'input[placeholder="https://openrouter.ai/api/v1"]',
    ) as HTMLInputElement;
    const keyInput = container.querySelector('input[placeholder="sk-..."]') as HTMLInputElement;
    await act(async () => {
      setInputValue(urlInput, 'https://api.anthropic.com/v1');
      setInputValue(keyInput, 'sk-unblurred');
    });
    expect(env.storageSetMock).not.toHaveBeenCalled();

    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
    expect(env.storageSetMock).toHaveBeenCalledWith({
      byokUrl: 'https://api.anthropic.com/v1',
      byokKey: 'sk-unblurred',
    });
    expect(env.store.byokUrl).toBe('https://api.anthropic.com/v1');
    expect(env.store.byokKey).toBe('sk-unblurred');
  });
});
