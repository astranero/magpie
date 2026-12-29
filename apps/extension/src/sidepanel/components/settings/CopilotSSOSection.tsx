import React, { useId } from 'react';
import { useTranslation } from 'react-i18next';
import '../../../i18n';
import { Button } from '../../../components/ui/button';
import { ModelSelect, type ModelEntry } from '../ModelSelect';
import {
  sanitizeVerificationUrl,
  sendCopilotMessage,
  reducePendingAuth,
  requestDeviceFlowCode,
  useCopilotAuth,
  useCopilotModelsRefresh,
  type CopilotAuthState,
} from './CopilotSSOSection-auth';

export {
  sanitizeVerificationUrl,
  sendCopilotMessage,
  reducePendingAuth,
  requestDeviceFlowCode,
};

function extractHostname(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

/**
 * Enterprise GitHub URL field. Rendered in BOTH the signed-in and signed-out
 * Copilot branches (the user sees exactly one), so it lives here rather than
 * being written twice — the two copies had already drifted in styling.
 */
function EnterpriseGitHubField({
  value,
  onChange,
  placeholder,
  hint,
  compact,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  hint: React.ReactNode;
  compact?: boolean;
}) {
  const inputId = useId();
  const sizeClass = compact ? 'px-2 py-1 text-[11px]' : 'px-2.5 py-1.5 text-xs';
  return (
    <div>
      <label htmlFor={inputId} className="text-[10px] font-medium text-muted-foreground">
        Enterprise GitHub URL
      </label>
      <input
        id={inputId}
        type="url"
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={`mt-1 w-full rounded-md border border-border bg-background text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none ${sizeClass}`}
      />
      <p className="mt-1 text-[10px] text-muted-foreground">{hint}</p>
    </div>
  );
}

function CopilotModelPicker({
  customModel,
  copilotModels,
  modelsRefreshing,
  modelsError,
  onRefresh,
  onSelectModel,
}: {
  customModel: string;
  copilotModels: string[];
  modelsRefreshing: boolean;
  modelsError: string;
  onRefresh: () => void;
  onSelectModel: (model: string) => void;
}) {
  const entries = copilotModels.map((m) => ({ model: m, group: 'GitHub Copilot' }));
  const selected = copilotModels.includes(customModel) ? customModel : '';

  return (
    <div className="space-y-1.5 rounded-lg border border-border bg-muted/20 p-2.5">
      <div className="flex items-center justify-between">
        <label className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wide">
          GitHub Copilot model
        </label>
        <Button
          variant="ghost"
          size="sm"
          className="h-6 rounded-md text-[10px] px-2"
          onClick={onRefresh}
          disabled={modelsRefreshing}
        >
          {modelsRefreshing ? 'Refreshing…' : 'Refresh'}
        </Button>
      </div>
      {copilotModels.length > 0 ? (
        <ModelSelect
          aria-label="GitHub Copilot model"
          entries={entries}
          value={selected}
          placeholder="Select a Copilot model…"
          onSelect={(e: ModelEntry) => onSelectModel(e.model)}
        />
      ) : (
        <p className="text-[10px] text-muted-foreground leading-snug">
          {customModel ? (
            <>
              No model list available from your Copilot endpoint — using{' '}
              <span className="font-mono">{customModel}</span>. Some enterprise deployments don't
              expose a models list; try Refresh, or contact your admin for the exact model id.
            </>
          ) : (
            'No models loaded yet — click Refresh.'
          )}
        </p>
      )}
      {modelsError && <p className="text-[10px] text-destructive">{modelsError}</p>}
    </div>
  );
}

interface CopilotConnectedViewProps {
  enterpriseGitHubUrl: string;
  onEnterpriseUrlChange: (v: string) => void;
  customModel: string;
  copilotModels: string[];
  modelsRefreshing: boolean;
  modelsError: string;
  onRefreshModels: () => void;
  onSelectModel: (model: string) => void;
  onSignOut: () => void;
}

function CopilotConnectedView({
  enterpriseGitHubUrl, onEnterpriseUrlChange, customModel, copilotModels,
  modelsRefreshing, modelsError, onRefreshModels, onSelectModel, onSignOut,
}: CopilotConnectedViewProps) {
  const { t } = useTranslation();
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <span className="w-2 h-2 rounded-full bg-green-500" />
        <span className="text-xs font-medium text-foreground">{t('settings.copilotConnected')}</span>
        {enterpriseGitHubUrl && (
          <span className="text-[10px] text-muted-foreground">
            ({extractHostname(enterpriseGitHubUrl)})
          </span>
        )}
      </div>

      {/* Copilot model picker — clearly labeled so it isn't mistaken for the
          BYOK "AI Provider Configuration" model select further down. */}
      <CopilotModelPicker
        customModel={customModel}
        copilotModels={copilotModels}
        modelsRefreshing={modelsRefreshing}
        modelsError={modelsError}
        onRefresh={onRefreshModels}
        onSelectModel={onSelectModel}
      />

      <Button variant="secondary" size="sm" className="rounded-lg text-xs" onClick={onSignOut}>
        {t('settings.copilotSignOut')}
      </Button>
      {/* Enterprise URL config — always visible, even when signed in */}
      <div className="pt-2 border-t border-border">
        <EnterpriseGitHubField
          compact
          value={enterpriseGitHubUrl}
          onChange={onEnterpriseUrlChange}
          placeholder="https://github.acme.com"
          hint="Changed hosts? Click Refresh above to pull that host's model list."
        />
      </div>
    </div>
  );
}

function CopilotDeviceFlowCard({
  userCode,
  verifyUrl,
  copied,
  onCopyCode,
  onOpenVerification,
  onCancel,
}: {
  userCode: string;
  verifyUrl: string;
  copied: boolean;
  onCopyCode: () => void;
  onOpenVerification: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-3">
      <p className="text-xs font-medium">1. Copy this code:</p>
      <div className="flex items-center gap-2">
        <code className="flex-1 text-center text-lg font-bold font-mono tracking-widest text-primary select-all">
          {userCode}
        </code>
        <Button
          variant="secondary"
          size="sm"
          className="rounded-lg text-xs shrink-0"
          onClick={onCopyCode}
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      <p className="text-xs font-medium pt-1">2. Open GitHub and paste it:</p>
      <Button
        variant="secondary"
        size="sm"
        className="rounded-lg text-xs w-full"
        onClick={onOpenVerification}
      >
        Open {verifyUrl ? sanitizeVerificationUrl(verifyUrl) : 'github.com/login/device'} ↗
      </Button>
      <p className="text-[10px] text-muted-foreground">
        Opens in a background tab so this panel stays open. The code also appears in any other tab's
        panel.
      </p>
      <p className="text-[10px] text-muted-foreground animate-pulse motion-reduce:animate-none">Waiting for authorization…</p>
      <Button variant="ghost" size="sm" className="rounded-lg text-xs w-full mt-1" onClick={onCancel}>
        Cancel
      </Button>
    </div>
  );
}

export function CopilotSignedOutBody({
  auth,
  copied,
  onStartSignIn,
  onCopyCode,
  onOpenVerification,
  onCancel,
}: {
  auth: CopilotAuthState;
  copied: boolean;
  onStartSignIn: () => void;
  onCopyCode: () => void;
  onOpenVerification: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  if (auth.status === 'idle' || auth.status === 'error') {
    return (
      <>
        <Button variant="default" size="sm" className="rounded-lg text-xs w-full" onClick={onStartSignIn}>
          {t('settings.copilotSignIn')}
        </Button>
        {auth.error && <p className="text-[10px] text-destructive">{auth.error}</p>}
      </>
    );
  }
  if (auth.status === 'starting' || (auth.status === 'polling' && !auth.userCode)) {
    return (
      <Button variant="default" size="sm" className="rounded-lg text-xs w-full" disabled>
        Starting sign-in…
      </Button>
    );
  }
  if (auth.status === 'polling') {
    return (
      <CopilotDeviceFlowCard
        userCode={auth.userCode}
        verifyUrl={auth.verifyUrl}
        copied={copied}
        onCopyCode={onCopyCode}
        onOpenVerification={onOpenVerification}
        onCancel={onCancel}
      />
    );
  }
  return (
    <p className="text-xs text-emerald-700 dark:text-emerald-400 font-medium">
      Connected successfully. Reload the panel to start chatting.
    </p>
  );
}

export interface CopilotSSOSectionProps {
  enterpriseGitHubUrl: string;
  setEnterpriseGitHubUrl: (v: string) => void;
  saveSettings: () => void;
  /** The live model — shown as selected here only when it IS a Copilot model. */
  customModel: string;
  /** Copilot's OWN catalog — independent of the BYOK section's list, so the
   *  two provider setups can coexist without overwriting each other's view. */
  copilotModels: string[];
  activateProviderModel: (provider: 'copilot' | 'byok', model: string) => void;
}

export function CopilotSSOSection({
  enterpriseGitHubUrl,
  setEnterpriseGitHubUrl,
  saveSettings,
  customModel,
  copilotModels,
  activateProviderModel,
}: CopilotSSOSectionProps) {
  const { auth, copied, startSignIn, copyCode, openVerification, signOut, cancelSignIn } =
    useCopilotAuth();
  const { modelsRefreshing, modelsError, refreshModels } = useCopilotModelsRefresh();

  const handleEnterpriseUrlChange = (v: string) => {
    setEnterpriseGitHubUrl(v);
    setTimeout(saveSettings, 0);
  };

  if (auth.configured) {
    return (
      <CopilotConnectedView
        enterpriseGitHubUrl={enterpriseGitHubUrl}
        onEnterpriseUrlChange={handleEnterpriseUrlChange}
        customModel={customModel}
        copilotModels={copilotModels}
        modelsRefreshing={modelsRefreshing}
        modelsError={modelsError}
        onRefreshModels={refreshModels}
        onSelectModel={(model) => activateProviderModel('copilot', model)}
        onSignOut={signOut}
      />
    );
  }

  return (
    <div className="space-y-3">
      {/* Enterprise URL input at the top */}
      <EnterpriseGitHubField
        value={enterpriseGitHubUrl}
        onChange={handleEnterpriseUrlChange}
        placeholder="https://github.acme.com (leave empty for github.com)"
        hint="Used for repo file-tree fetching, raw file content, and Copilot SSO."
      />
      {/* Sign-in button below */}
      <p className="text-[10px] text-muted-foreground leading-normal">
        Sign in with GitHub to use your enterprise Copilot as the AI backend — no API key needed.
      </p>
      <CopilotSignedOutBody
        auth={auth}
        copied={copied}
        onStartSignIn={startSignIn}
        onCopyCode={copyCode}
        onOpenVerification={openVerification}
        onCancel={cancelSignIn}
      />
    </div>
  );
}
