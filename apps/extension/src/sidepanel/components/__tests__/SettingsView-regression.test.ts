// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../settings/AppearanceSection', () => ({ AppearanceSection: () => null }));
vi.mock('../settings/CopilotSSOSection', () => ({ CopilotSSOSection: () => null }));
vi.mock('../settings/ProviderSection', () => ({ ProviderSection: () => null }));
vi.mock('../settings/AnsweringSection', () => ({ AnsweringSection: () => null }));
vi.mock('../settings/ResearchSection', () => ({
  ResearchSection: () => null,
  ResearchApisSection: () => null,
}));
vi.mock('../settings/McpServersSection', () => ({ McpServersSection: () => null }));
vi.mock('../settings/CustomCommandsSection', () => ({ CustomCommandsSection: () => null }));
vi.mock('../settings/WorkspaceSection', () => ({
  CaptureSection: () => null,
  WorkspaceRulesSection: () => null,
}));
vi.mock('../settings/StorageSection', () => ({ StorageSection: () => null }));
vi.mock('../settings/AppInfoSections', () => ({
  AboutSection: () => null,
  ShortcutsSection: () => null,
}));

import i18n from '../../../i18n';
import { SettingsView } from '../SettingsView';
import type { SettingsViewProps } from '../settings/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeSettingsProps(): SettingsViewProps {
  const noop = vi.fn();
  return {
    customUrl: '',
    setCustomUrl: noop,
    customKey: '',
    setCustomKey: noop,
    customModel: '',
    setCustomModel: noop,
    visionModel: '',
    setVisionModel: noop,
    classificationModel: '',
    setClassificationModel: noop,
    customModels: [],
    copilotModels: [],
    byokModels: [],
    activateProviderModel: noop,
    fetchCustomModels: noop,
    docCount: 0,
    globalDocCount: 0,
    onCleanupOrphans: noop,
    authed: false,
    profile: null,
    login: noop,
    logout: noop,
    folderName: 'Magpie',
    setFolderName: noop,
    exportWorkspace: noop,
    autoLinkCaptures: true,
    setAutoLinkCaptures: noop,
    saveSettings: noop,
    syncResearchSources: false,
    setSyncResearchSources: noop,
    forceResync: noop,
    reconcileFromDrive: noop,
    driveBusy: false,
    routeChatThroughCli: 'disabled',
    setRouteChatThroughCli: noop,
    cliCommandTemplate: 'auto',
    setCliCommandTemplate: noop,
    localMcpCompanionUrl: '',
    setLocalMcpCompanionUrl: noop,
    enterpriseGitHubUrl: '',
    setEnterpriseGitHubUrl: noop,
    workspaceName: 'Default',
    workspaceRules: '',
    saveWorkspaceRules: noop,
  };
}

describe('SettingsView i18n integration (XC-12-02)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    await i18n.changeLanguage('en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    act(() => {
      root.unmount();
    });
    container.remove();
    await i18n.changeLanguage('en');
  });

  it('uses i18n settings.copilot and settings.copilotSub translations', async () => {
    act(() => {
      root.render(React.createElement(SettingsView, makeSettingsProps()));
    });
    expect(container.textContent).toContain('GitHub Copilot');
    expect(container.textContent).toContain('Sign in with your enterprise GitHub account.');

    await act(async () => {
      await i18n.changeLanguage('fi');
    });
    expect(container.textContent).toContain('GitHub Copilot');
    expect(container.textContent).toContain('Kirjaudu enterprise GitHub-tililläsi.');
  });
});
