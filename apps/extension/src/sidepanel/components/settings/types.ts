export interface UserProfile {
  name: string;
  email: string;
  picture: string;
}

export interface SettingsViewProps {
  customUrl: string;
  setCustomUrl: (val: string) => void;
  customKey: string;
  setCustomKey: (val: string) => void;
  customModel: string;
  setCustomModel: (val: string) => void;
  visionModel: string;
  setVisionModel: (val: string) => void;
  classificationModel: string;
  setClassificationModel: (val: string) => void;
  customModels: string[];
  copilotModels: string[];
  byokModels: string[];
  /** Make provider+model the live config — single writer shared with the chat header. */
  activateProviderModel: (provider: 'copilot' | 'byok', model: string) => void;
  fetchCustomModels: () => void;

  docCount: number;
  globalDocCount: number;
  onCleanupOrphans: () => void;
  authed: boolean;
  profile: UserProfile | null;
  login: () => void;
  logout: () => void;
  folderName: string;
  setFolderName: (val: string) => void;
  exportWorkspace: () => void;
  autoLinkCaptures: boolean;
  setAutoLinkCaptures: (val: boolean) => void;
  saveSettings: () => void;
  syncResearchSources: boolean;
  setSyncResearchSources: (val: boolean) => void;
  forceResync: () => void;
  reconcileFromDrive: () => void;
  driveBusy?: boolean;
  routeChatThroughCli: string;
  setRouteChatThroughCli: (val: string) => void;
  cliCommandTemplate: string;
  setCliCommandTemplate: (val: string) => void;
  localMcpCompanionUrl: string;
  setLocalMcpCompanionUrl: (val: string) => void;
  enterpriseGitHubUrl: string;
  setEnterpriseGitHubUrl: (val: string) => void;
  workspaceName: string;
  workspaceRules: string;
  saveWorkspaceRules: (rules: string) => void | Promise<void>;
}
