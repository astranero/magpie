import React, { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import '../../i18n';
import { Section } from './Section';
import { AppearanceSection } from './settings/AppearanceSection';
import { CopilotSSOSection } from './settings/CopilotSSOSection';
import { ProviderSection, type ProviderSectionProps } from './settings/ProviderSection';
import { AnsweringSection } from './settings/AnsweringSection';
import { ResearchApisSection, ResearchSection } from './settings/ResearchSection';
import { McpServersSection } from './settings/McpServersSection';
import { CustomCommandsSection } from './settings/CustomCommandsSection';
import { CaptureSection, WorkspaceRulesSection } from './settings/WorkspaceSection';
import { StorageSection, type StorageSectionProps } from './settings/StorageSection';
import { AboutSection, ShortcutsSection } from './settings/AppInfoSections';
import type { SettingsViewProps } from './settings/types';

function SectionGroupHeader({ title, subtitle }: { title: string; subtitle?: string }) {
  return (
    <div className="px-4 pt-4 pb-1">
      <h2 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
        {title}
      </h2>
      {subtitle && (
        <p className="text-[10px] text-muted-foreground/80 mt-0.5 leading-snug">{subtitle}</p>
      )}
    </div>
  );
}

function useAutoSaveOnUnmount(saveSettings: () => void): void {
  // Auto-save the latest values when the component unmounts
  const saveSettingsRef = useRef(saveSettings);
  useEffect(() => {
    saveSettingsRef.current = saveSettings;
  }, [saveSettings]);

  useEffect(() => {
    return () => {
      saveSettingsRef.current();
    };
  }, []);
}

function toProviderProps(props: SettingsViewProps): ProviderSectionProps {
  return {
    customUrl: props.customUrl,
    setCustomUrl: props.setCustomUrl,
    customKey: props.customKey,
    setCustomKey: props.setCustomKey,
    customModel: props.customModel,
    visionModel: props.visionModel,
    setVisionModel: props.setVisionModel,
    classificationModel: props.classificationModel,
    setClassificationModel: props.setClassificationModel,
    customModels: props.customModels,
    copilotModels: props.copilotModels,
    byokModels: props.byokModels,
    activateProviderModel: props.activateProviderModel,
    fetchCustomModels: props.fetchCustomModels,
    saveSettings: props.saveSettings,
    routeChatThroughCli: props.routeChatThroughCli,
    setRouteChatThroughCli: props.setRouteChatThroughCli,
    cliCommandTemplate: props.cliCommandTemplate,
    setCliCommandTemplate: props.setCliCommandTemplate,
    localMcpCompanionUrl: props.localMcpCompanionUrl,
  };
}

function toStorageProps(props: SettingsViewProps): StorageSectionProps {
  return {
    docCount: props.docCount,
    globalDocCount: props.globalDocCount,
    onCleanupOrphans: props.onCleanupOrphans,
    authed: props.authed,
    profile: props.profile,
    login: props.login,
    logout: props.logout,
    folderName: props.folderName,
    setFolderName: props.setFolderName,
    exportWorkspace: props.exportWorkspace,
    saveSettings: props.saveSettings,
    syncResearchSources: props.syncResearchSources,
    setSyncResearchSources: props.setSyncResearchSources,
    forceResync: props.forceResync,
    reconcileFromDrive: props.reconcileFromDrive,
    driveBusy: props.driveBusy,
  };
}

function ModelConnectGroup({ props }: { props: SettingsViewProps }) {
  const { t } = useTranslation();
  return (
    <>
      <SectionGroupHeader
        title="Connect a model"
        subtitle="Needed once, before anything else works."
      />
      <ProviderSection {...toProviderProps(props)} />
      <Section
        id="copilot"
        title={t('settings.copilot')}
        subtitle={t('settings.copilotSub')}
        defaultOpen={true}
      >
        <CopilotSSOSection
          enterpriseGitHubUrl={props.enterpriseGitHubUrl}
          setEnterpriseGitHubUrl={props.setEnterpriseGitHubUrl}
          saveSettings={props.saveSettings}
          customModel={props.customModel}
          copilotModels={props.copilotModels}
          activateProviderModel={props.activateProviderModel}
        />
      </Section>
    </>
  );
}

function AnswerGenerationGroup() {
  return (
    <>
      <SectionGroupHeader
        title="How answers are made"
        subtitle="Where answers come from and how deeply they are researched."
      />
      <AnsweringSection />
      <ResearchSection />
      <ResearchApisSection />
      <McpServersSection />
      <CustomCommandsSection />
    </>
  );
}

function AppSettingsGroup() {
  return (
    <>
      <SectionGroupHeader title="The app itself" />
      <Section
        id="appearance"
        title="Appearance"
        subtitle="Pick a palette. Village and Ghibli are illustrated light themes."
      >
        <AppearanceSection />
      </Section>
      <ShortcutsSection />
      <AboutSection />
    </>
  );
}

export const SettingsView: React.FC<SettingsViewProps> = (props) => {
  useAutoSaveOnUnmount(props.saveSettings);

  return (
    <div className="flex-1 overflow-y-auto no-scrollbar">
      <ModelConnectGroup props={props} />
      <AnswerGenerationGroup />
      <SectionGroupHeader
        title="This workspace"
        subtitle="Applies only to the workspace you have open."
      />
      <WorkspaceRulesSection
        workspaceName={props.workspaceName}
        workspaceRules={props.workspaceRules}
        saveWorkspaceRules={props.saveWorkspaceRules}
      />
      <CaptureSection
        autoLinkCaptures={props.autoLinkCaptures}
        setAutoLinkCaptures={props.setAutoLinkCaptures}
      />
      <SectionGroupHeader
        title="Your library"
        subtitle="Where documents live and how they sync."
      />
      <StorageSection {...toStorageProps(props)} />
      <AppSettingsGroup />
    </div>
  );
};
