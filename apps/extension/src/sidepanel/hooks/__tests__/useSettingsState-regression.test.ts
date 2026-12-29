// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  activateProviderModelAction,
  applyFetchedCustomModels,
  applyProviderStorageChanges,
  DEFAULT_CUSTOM_URL,
  refreshByokCatalog,
  refreshCopilotCatalog,
  saveAllSettingsToStorage,
  SETTINGS_STORAGE_KEYS,
  useSettingsState,
  type ProviderCatalog,
  type StorageMirrorTarget,
} from '../useSettingsState';

const originalChrome = globalThis.chrome;

function makeProviderCatalog(overrides: Partial<ProviderCatalog> = {}): ProviderCatalog {
  return {
    customUrl: DEFAULT_CUSTOM_URL,
    setCustomUrl: vi.fn(),
    customKey: '',
    setCustomKey: vi.fn(),
    customModel: '',
    setCustomModel: vi.fn(),
    visionModel: '',
    setVisionModel: vi.fn(),
    classificationModel: '',
    setClassificationModel: vi.fn(),
    customModels: [],
    setCustomModels: vi.fn(),
    activeProvider: 'byok',
    setActiveProvider: vi.fn(),
    copilotModels: [],
    setCopilotModels: vi.fn(),
    byokModels: [],
    setByokModels: vi.fn(),
    byokUrl: '',
    setByokUrl: vi.fn(),
    byokKey: '',
    setByokKey: vi.fn(),
    copilotApiBase: '',
    setCopilotApiBase: vi.fn(),
    ...overrides,
  };
}

function makePrefState() {
  return {
    folderName: 'Magpie',
    setFolderName: vi.fn(),
    syncResearchSources: false,
    setSyncResearchSources: vi.fn(),
    routeChatThroughCli: 'disabled',
    setRouteChatThroughCli: vi.fn(),
    cliCommandTemplate: 'auto',
    setCliCommandTemplate: vi.fn(),
    localMcpCompanionUrl: 'http://localhost:3920/mcp',
    setLocalMcpCompanionUrl: vi.fn(),
    enterpriseGitHubUrl: '',
    setEnterpriseGitHubUrl: vi.fn(),
    autoLinkCaptures: true,
    setAutoLinkCaptures: vi.fn(),
    includePageContext: true,
    setIncludePageContext: vi.fn(),
    sourceMode: 'auto' as const,
    setSourceMode: vi.fn(),
    imageOutput: false,
    setImageOutput: vi.fn(),
    imageOutputRef: { current: false },
    customCommands: [],
    setCustomCommands: vi.fn(),
  };
}

afterEach(() => {
  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    writable: true,
    value: originalChrome,
  });
  vi.restoreAllMocks();
});

describe('applyProviderStorageChanges (FILE-18-02)', () => {
  it('mirrors customUrl and customKey on Copilot sign-in', () => {
    const target: StorageMirrorTarget = {
      setCustomCommands: vi.fn(),
      setCopilotModels: vi.fn(),
      setCopilotApiBase: vi.fn(),
      setCustomModels: vi.fn(),
      setActiveProvider: vi.fn(),
      setCustomModel: vi.fn(),
      setCustomUrl: vi.fn(),
      setCustomKey: vi.fn(),
      setByokModels: vi.fn(),
      setByokUrl: vi.fn(),
      setByokKey: vi.fn(),
    };

    applyProviderStorageChanges(
      {
        activeProvider: { oldValue: 'byok', newValue: 'copilot' },
        copilotApiBase: { newValue: 'https://api.githubcopilot.com/v1' },
        copilotModels: { newValue: ['gpt-4o', 'claude-sonnet-4'] },
        customModels: { newValue: ['gpt-4o', 'claude-sonnet-4'] },
        customModel: { newValue: 'gpt-4o' },
        customUrl: { newValue: 'https://api.githubcopilot.com/v1' },
        customKey: { newValue: '__copilot_sso__' },
      },
      target
    );

    expect(target.setActiveProvider).toHaveBeenCalledWith('copilot');
    expect(target.setCustomUrl).toHaveBeenCalledWith('https://api.githubcopilot.com/v1');
    expect(target.setCustomKey).toHaveBeenCalledWith('__copilot_sso__');
    expect(target.setCopilotModels).toHaveBeenCalledWith(['gpt-4o', 'claude-sonnet-4']);
    expect(target.setCustomModels).toHaveBeenCalledWith(['gpt-4o', 'claude-sonnet-4']);
    expect(target.setCustomModel).toHaveBeenCalledWith('gpt-4o');
  });

  it('clears state fields when storage keys are removed on Copilot sign-out', () => {
    const target: StorageMirrorTarget = {
      setCustomCommands: vi.fn(),
      setCopilotModels: vi.fn(),
      setCopilotApiBase: vi.fn(),
      setCustomModels: vi.fn(),
      setActiveProvider: vi.fn(),
      setCustomModel: vi.fn(),
      setCustomUrl: vi.fn(),
      setCustomKey: vi.fn(),
    };

    applyProviderStorageChanges(
      {
        copilotApiBase: { oldValue: 'https://api.githubcopilot.com/v1', newValue: undefined },
        copilotModels: { oldValue: ['gpt-4o'], newValue: undefined },
        customUrl: { oldValue: 'https://api.githubcopilot.com/v1', newValue: undefined },
        customKey: { oldValue: '__copilot_sso__', newValue: undefined },
        customModel: { oldValue: 'gpt-4o', newValue: undefined },
        customModels: { oldValue: ['gpt-4o'], newValue: undefined },
        activeProvider: { oldValue: 'copilot', newValue: 'byok' },
      },
      target
    );

    expect(target.setCopilotModels).toHaveBeenCalledWith([]);
    expect(target.setCustomModels).toHaveBeenCalledWith([]);
    expect(target.setCopilotApiBase).toHaveBeenCalledWith('');
    expect(target.setCustomModel).toHaveBeenCalledWith('');
    expect(target.setCustomKey).toHaveBeenCalledWith('');
    expect(target.setCustomUrl).toHaveBeenCalledWith(DEFAULT_CUSTOM_URL);
    expect(target.setActiveProvider).toHaveBeenCalledWith('byok');
  });
});

describe('saveAllSettingsToStorage (FILE-18-03 & XC-15-03)', () => {
  it('syncs byokUrl and byokKey to state and storage when saving non-Copilot settings', () => {
    const set = vi.fn();
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: { storage: { local: { set } } },
    });

    const cat = makeProviderCatalog({
      customUrl: 'https://api.custom.example/v1',
      customKey: 'sk-fresh-key',
      byokUrl: 'https://old.example/v1',
      byokKey: 'sk-old-key',
    });
    const saved = saveAllSettingsToStorage(cat, makePrefState(), true);

    expect(saved).toBe(true);
    expect(cat.setByokUrl).toHaveBeenCalledWith('https://api.custom.example/v1');
    expect(cat.setByokKey).toHaveBeenCalledWith('sk-fresh-key');
    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({
        customUrl: 'https://api.custom.example/v1',
        customKey: 'sk-fresh-key',
        byokUrl: 'https://api.custom.example/v1',
        byokKey: 'sk-fresh-key',
      }),
      expect.any(Function)
    );
  });

  it('does not overwrite byokUrl/byokKey when saving while Copilot SSO is active', () => {
    const set = vi.fn();
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: { storage: { local: { set } } },
    });

    const cat = makeProviderCatalog({
      activeProvider: 'copilot',
      customUrl: 'https://api.githubcopilot.com/v1',
      customKey: '__copilot_sso__',
    });
    saveAllSettingsToStorage(cat, makePrefState(), true);

    expect(cat.setByokUrl).not.toHaveBeenCalled();
    expect(cat.setByokKey).not.toHaveBeenCalled();
    const payload = set.mock.calls[0][0] as Record<string, unknown>;
    expect(payload).not.toHaveProperty('byokUrl');
    expect(payload).not.toHaveProperty('byokKey');
  });

  it('skips saving before storage hydration completes', () => {
    const set = vi.fn();
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: { storage: { local: { set } } },
    });

    const cat = makeProviderCatalog();
    expect(saveAllSettingsToStorage(cat, makePrefState(), false)).toBe(false);
    expect(set).not.toHaveBeenCalled();
  });
});

describe('refreshByokCatalog / useSettingsState pre-hydration race (XC-15-03)', () => {
  it('discards stale BYOK refresh response when provider or credentials changed mid-flight', async () => {
    const storageSet = vi.fn(async () => {});
    let resolveFetch!: (res: unknown) => void;
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        runtime: {
          sendMessage: (_payload: unknown, cb: (res: unknown) => void) => {
            resolveFetch = cb;
          },
          lastError: undefined,
        },
        storage: { local: { set: storageSet } },
      },
    });

    let currentCat = makeProviderCatalog({
      activeProvider: 'byok',
      customUrl: DEFAULT_CUSTOM_URL,
      customKey: '',
    });

    const pending = refreshByokCatalog(() => currentCat, DEFAULT_CUSTOM_URL, '');

    // Hydration finishes mid-flight and loads real BYOK credentials (or Copilot)
    currentCat = makeProviderCatalog({
      activeProvider: 'byok',
      customUrl: 'https://real-proxy.example/v1',
      customKey: 'sk-real',
      byokUrl: 'https://real-proxy.example/v1',
      byokKey: 'sk-real',
    });

    resolveFetch({ success: true, models: ['openrouter/free-model'] });
    const applied = await pending;

    expect(applied).toBe(false);
    expect(currentCat.setByokUrl).not.toHaveBeenCalled();
    expect(currentCat.setByokKey).not.toHaveBeenCalled();
    expect(currentCat.setCustomModels).not.toHaveBeenCalled();
    expect(storageSet).not.toHaveBeenCalled();
  });

  it('discards stale Copilot refresh response if activeProvider switched to BYOK mid-flight', async () => {
    const storageSet = vi.fn(async () => {});
    let resolveFetch!: (res: unknown) => void;
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        runtime: {
          sendMessage: (_payload: unknown, cb: (res: unknown) => void) => {
            resolveFetch = cb;
          },
          lastError: undefined,
        },
        storage: { local: { set: storageSet } },
      },
    });

    let currentCat = makeProviderCatalog({ activeProvider: 'copilot' });
    const pending = refreshCopilotCatalog(() => currentCat);
    currentCat = makeProviderCatalog({ activeProvider: 'byok' });

    resolveFetch({ success: true, models: ['gpt-4o'], apiBase: 'https://api.githubcopilot.com/v1' });
    expect(await pending).toBe(false);
    expect(storageSet).not.toHaveBeenCalled();
  });

  it('skips refreshProviderModels and saveSettings before storage hydration, then runs after hydration', async () => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    let resolveHydrate!: (r: Record<string, unknown>) => void;
    const storageSet = vi.fn();
    const sendMessage = vi.fn((_payload: unknown, cb: (res: unknown) => void) => {
      cb({ success: true, models: ['my-model'] });
    });

    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        runtime: { sendMessage, lastError: undefined },
        storage: {
          local: {
            get: vi.fn((_keys: unknown, cb?: (r: Record<string, unknown>) => void) => {
              if (cb) {
                resolveHydrate = cb;
                return undefined;
              }
              return Promise.resolve({ customSkills: [] });
            }),
            set: storageSet,
          },
          onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
        },
      },
    });

    let hookResult!: ReturnType<typeof useSettingsState>;
    function Harness() {
      hookResult = useSettingsState(vi.fn());
      return null;
    }

    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () => {
      root.render(React.createElement(Harness));
    });

    // Before hydration resolves: both refresh and save must be no-ops
    await act(async () => {
      await hookResult.refreshProviderModels();
      hookResult.saveSettings();
    });
    expect(sendMessage).not.toHaveBeenCalled();
    expect(storageSet).not.toHaveBeenCalled();

    // Now storage hydration resolves with saved BYOK config
    await act(async () => {
      resolveHydrate({
        activeProvider: 'byok',
        customUrl: 'https://saved.example/v1',
        customKey: 'sk-saved',
        byokUrl: 'https://saved.example/v1',
        byokKey: 'sk-saved',
      });
    });

    await act(async () => {
      await hookResult.refreshProviderModels();
    });
    expect(sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'FETCH_CUSTOM_MODELS',
        url: 'https://saved.example/v1',
        apiKey: 'sk-saved',
      }),
      expect.any(Function)
    );

    await act(async () => {
      root.unmount();
    });
  });
});

describe('chatSourceMode & chatImageOutput hydration (FILE-18-FILE-18-01)', () => {
  it('requests chatSourceMode and chatImageOutput in SETTINGS_STORAGE_KEYS and hydrates them on mount', async () => {
    expect(SETTINGS_STORAGE_KEYS).toContain('chatSourceMode');
    expect(SETTINGS_STORAGE_KEYS).toContain('chatImageOutput');

    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    let requestedKeys: string[] = [];
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        storage: {
          local: {
            get: vi.fn((keys: string[], cb?: (r: Record<string, unknown>) => void) => {
              if (cb) {
                requestedKeys = keys;
                cb({ chatSourceMode: 'sources', chatImageOutput: true });
                return undefined;
              }
              return Promise.resolve({ customSkills: [] });
            }),
            set: vi.fn(),
          },
          onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
        },
      },
    });

    let hook!: ReturnType<typeof useSettingsState>;
    function Harness() {
      hook = useSettingsState(vi.fn());
      return null;
    }

    const root = createRoot(document.createElement('div'));
    await act(async () => { root.render(React.createElement(Harness)); });

    expect(requestedKeys).toContain('chatSourceMode');
    expect(requestedKeys).toContain('chatImageOutput');
    expect(hook.sourceMode).toBe('sources');
    expect(hook.imageOutput).toBe(true);

    await act(async () => { root.unmount(); });
  });
});

describe('activateProviderModelAction Copilot sentinel guard (FILE-18-FILE-18-04)', () => {
  it('strips __copilot_sso__ sentinel and Copilot API base when activating BYOK with empty byokKey', () => {
    const storageSet = vi.fn();
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: { storage: { local: { set: storageSet } } },
    });

    const cat = makeProviderCatalog({
      activeProvider: 'copilot',
      customUrl: 'https://api.githubcopilot.com/v1',
      customKey: '__copilot_sso__',
      customModels: ['gpt-4o'],
      copilotModels: ['gpt-4o'],
      copilotApiBase: 'https://api.githubcopilot.com/v1',
      byokUrl: '',
      byokKey: '',
      byokModels: [],
    });

    activateProviderModelAction(cat, 'byok', 'anthropic/claude-3.5-sonnet', true);

    expect(cat.setActiveProvider).toHaveBeenCalledWith('byok');
    expect(cat.setCustomKey).toHaveBeenCalledWith('');
    expect(cat.setCustomUrl).toHaveBeenCalledWith(DEFAULT_CUSTOM_URL);
    expect(storageSet).toHaveBeenCalledWith({
      activeProvider: 'byok',
      customUrl: DEFAULT_CUSTOM_URL,
      customKey: '',
      customModel: 'anthropic/claude-3.5-sonnet',
      customModels: [],
    });
  });
});

describe('applyFetchedCustomModels default persistence (FILE-18-FILE-18-05)', () => {
  it('persists customModel: models[0] to chrome.storage.local when no saved model exists', () => {
    const storageSet = vi.fn();
    const storageGet = vi.fn((_keys: string[], cb: (r: Record<string, unknown>) => void) => cb({}));
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: { storage: { local: { set: storageSet, get: storageGet } } },
    });

    const cat = makeProviderCatalog({ customKey: 'sk-test', customModel: '' });
    applyFetchedCustomModels(['model-alpha', 'model-beta'], cat);

    expect(cat.setCustomModel).toHaveBeenCalledWith('model-alpha');
    expect(storageSet).toHaveBeenCalledWith({ customModel: 'model-alpha' });
  });
});
