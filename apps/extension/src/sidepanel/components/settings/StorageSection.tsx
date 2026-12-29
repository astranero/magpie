import React from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Section } from '../Section';
import { SyncStatusPanel } from './SyncStatusPanel';
import type { SettingsViewProps, UserProfile } from './types';

export type StorageSectionProps = Pick<
  SettingsViewProps,
  | 'docCount'
  | 'globalDocCount'
  | 'onCleanupOrphans'
  | 'authed'
  | 'profile'
  | 'login'
  | 'logout'
  | 'folderName'
  | 'setFolderName'
  | 'exportWorkspace'
  | 'saveSettings'
  | 'syncResearchSources'
  | 'setSyncResearchSources'
  | 'forceResync'
  | 'reconcileFromDrive'
  | 'driveBusy'
>;

function confirmAndReindexLibrary(): void {
  const confirmed = window.confirm(
    'Re-chunk and re-embed all documents? Existing chat citations into old chunks will lose their exact highlight position.',
  );
  if (!confirmed) return;
  if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
    chrome.runtime.sendMessage({ action: 'REINDEX_LIBRARY' }, () => void chrome.runtime.lastError);
  }
}

const LibraryStatsRows: React.FC<{
  docCount: number;
  globalDocCount: number;
  onCleanupOrphans: () => void;
}> = ({ docCount, globalDocCount, onCleanupOrphans }) => (
  <>
    <div className="flex items-center justify-between mt-4">
      <div>
        <span className="text-xs font-medium">Workspace Docs</span>
        <p className="text-[10px] text-muted-foreground font-mono mt-0.5">
          Linked to the active workspace
        </p>
      </div>
      <span className="text-sm font-bold font-mono">{docCount}</span>
    </div>

    <div className="flex items-center justify-between mt-2">
      <div>
        <span className="text-xs font-medium">Global Library</span>
        <p className="text-[10px] text-muted-foreground font-mono mt-0.5">
          All docs across workspaces
        </p>
      </div>
      <span className="text-sm font-bold font-mono">{globalDocCount}</span>
    </div>

    <div className="flex items-center justify-between mt-2 gap-3">
      <div className="min-w-0">
        <span className="text-xs font-medium">Clean up global library</span>
        <p className="text-[10px] text-muted-foreground font-mono mt-0.5 leading-normal">
          Remove unlinked documents.
        </p>
      </div>
      <Button
        variant="outline"
        className="shrink-0 h-8 text-[10px] rounded-lg font-medium"
        onClick={onCleanupOrphans}
      >
        Clean up
      </Button>
    </div>
  </>
);

const LocalLibraryBlock: React.FC<{
  docCount: number;
  globalDocCount: number;
  exportWorkspace: () => void;
  onCleanupOrphans: () => void;
}> = ({ docCount, globalDocCount, exportWorkspace, onCleanupOrphans }) => (
  <>
    <div className="flex items-center justify-between gap-3">
      <div className="min-w-0">
        <span className="text-xs font-medium">Re-index library</span>
        <p className="text-[10px] text-muted-foreground font-mono mt-0.5 leading-normal">
          Re-chunks and re-embeds all local documents.
        </p>
      </div>
      <Button
        variant="outline"
        className="shrink-0 h-8 text-[10px] rounded-lg font-medium"
        onClick={confirmAndReindexLibrary}
      >
        Re-index
      </Button>
    </div>
    <div>
      <span className="text-xs font-medium">Stored in your browser</span>
      <p className="text-[10px] text-muted-foreground mt-0.5 leading-normal">
        All workspaces and files reside locally in browser IndexedDB.
      </p>
    </div>
    <Button
      variant="outline"
      size="sm"
      className="w-full mt-1 rounded-lg font-medium text-xs"
      onClick={exportWorkspace}
    >
      Export active workspace to a folder…
    </Button>
    <LibraryStatsRows
      docCount={docCount}
      globalDocCount={globalDocCount}
      onCleanupOrphans={onCleanupOrphans}
    />
  </>
);

const GoogleDriveAuthBlock: React.FC<{
  authed: boolean;
  profile: UserProfile | null;
  login: () => void;
  logout: () => void;
}> = ({ authed, profile, login, logout }) => (
  <>
    <div className="flex items-center justify-between">
      <span className="text-xs font-medium">Google Drive</span>
      {authed ? (
        <span className="inline-flex items-center rounded-full px-2.5 py-0.5 text-[10px] font-medium bg-primary text-primary-foreground">
          <span className="w-1.5 h-1.5 rounded-full bg-background mr-1.5" /> Connected
        </span>
      ) : (
        <span className="inline-flex items-center rounded-full border border-muted px-2.5 py-0.5 text-[10px] font-medium text-muted-foreground">
          Optional
        </span>
      )}
    </div>

    {authed && profile ? (
      <div className="flex items-center justify-between bg-muted/30 p-2 rounded-lg border border-border">
        <div className="flex items-center gap-2">
          {profile.picture && (
            <img className="w-6 h-6 rounded-full border border-border" src={profile.picture} alt="" />
          )}
          <span className="text-xs font-medium">{profile.email}</span>
        </div>
        <Button variant="ghost" size="sm" onClick={logout} className="rounded-md font-medium text-xs">
          Sign out
        </Button>
      </div>
    ) : (
      <>
        <Button variant="outline" size="sm" className="w-full mt-2 rounded-lg font-medium text-xs" onClick={login}>
          Sign in with Google
        </Button>
        <p className="text-[10px] text-muted-foreground mt-1 leading-normal">
          Cross-device Google Drive workspace synchronization.
        </p>
      </>
    )}
  </>
);

const SyncRawSourcesToggle: React.FC<{
  checked: boolean;
  onToggle: () => void;
}> = ({ checked, onToggle }) => (
  <div className="flex items-center justify-between pt-1">
    <span className="text-xs text-muted-foreground">Sync raw research sources</span>
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={onToggle}
      className={`shrink-0 w-10 h-5 border rounded-full transition-colors relative ${
        checked ? 'bg-primary border-primary' : 'bg-muted border-border'
      }`}
    >
      <span
        className={`absolute top-0.5 w-3 h-3 rounded-full bg-background transition-all ${
          checked ? 'right-0.5' : 'left-0.5'
        }`}
      />
    </button>
  </div>
);

const GoogleDriveSyncControls: React.FC<{
  folderName: string;
  setFolderName: (val: string) => void;
  saveSettings: () => void;
  syncResearchSources: boolean;
  setSyncResearchSources: (val: boolean) => void;
  forceResync: () => void;
  reconcileFromDrive: () => void;
  driveBusy?: boolean;
}> = ({
  folderName,
  setFolderName,
  saveSettings,
  syncResearchSources,
  setSyncResearchSources,
  forceResync,
  reconcileFromDrive,
  driveBusy,
}) => (
  <div className="space-y-3 pt-2">
    <div className="space-y-1.5">
      <label className="text-xs font-medium">Sync Folder Name</label>
      <Input
        type="text"
        value={folderName}
        onChange={(e) => setFolderName(e.target.value)}
        onBlur={saveSettings}
        className="rounded-lg text-xs"
      />
    </div>
    <SyncRawSourcesToggle
      checked={syncResearchSources}
      onToggle={() => {
        setSyncResearchSources(!syncResearchSources);
        setTimeout(saveSettings, 50);
      }}
    />
    <SyncStatusPanel />
    <Button
      variant="outline"
      size="sm"
      disabled={driveBusy}
      className="w-full rounded-lg font-medium text-xs mt-1"
      onClick={forceResync}
    >
      Force Resync All
    </Button>
    <Button
      variant="outline"
      size="sm"
      disabled={driveBusy}
      className="w-full rounded-lg font-medium text-xs mt-1"
      onClick={reconcileFromDrive}
    >
      Restore all from Drive
    </Button>
    <p className="text-[10px] text-muted-foreground mt-1 leading-normal">
      Pulls every workspace back from Drive — recreating any that exist only in the cloud. Use this
      after a reinstall to get your library back.
    </p>
  </div>
);

export const StorageSection: React.FC<StorageSectionProps> = ({
  docCount,
  globalDocCount,
  onCleanupOrphans,
  authed,
  profile,
  login,
  logout,
  folderName,
  setFolderName,
  exportWorkspace,
  saveSettings,
  syncResearchSources,
  setSyncResearchSources,
  forceResync,
  reconcileFromDrive,
  driveBusy,
}) => (
  <Section
    id="storage"
    title="Storage"
    subtitle="Local library & cross-device sync."
    defaultOpen={false}
  >
    <LocalLibraryBlock
      docCount={docCount}
      globalDocCount={globalDocCount}
      exportWorkspace={exportWorkspace}
      onCleanupOrphans={onCleanupOrphans}
    />
    <div className="h-0.5 bg-border w-full my-4" />
    <GoogleDriveAuthBlock authed={authed} profile={profile} login={login} logout={logout} />
    {authed && (
      <GoogleDriveSyncControls
        folderName={folderName}
        setFolderName={setFolderName}
        saveSettings={saveSettings}
        syncResearchSources={syncResearchSources}
        setSyncResearchSources={setSyncResearchSources}
        forceResync={forceResync}
        reconcileFromDrive={reconcileFromDrive}
        driveBusy={driveBusy}
      />
    )}
  </Section>
);
