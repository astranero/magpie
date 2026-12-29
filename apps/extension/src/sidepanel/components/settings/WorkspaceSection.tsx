import React, { useEffect, useState } from 'react';
import { Section } from '../Section';
import { ToggleSwitchRow } from './ToggleRow';

function formatWorkspaceSubtitle(workspaceName: string): string {
  const shortName =
    workspaceName.length > 48 ? workspaceName.slice(0, 45) + '…' : workspaceName;
  return `Persistent context for "${shortName}" — added to every prompt.`;
}

export const WorkspaceRulesSection: React.FC<{
  workspaceName: string;
  workspaceRules: string;
  saveWorkspaceRules: (rules: string) => void | Promise<void>;
}> = ({ workspaceName, workspaceRules, saveWorkspaceRules }) => {
  // Local draft of the workspace instructions; persisted on blur.
  const [rulesDraft, setRulesDraft] = useState(workspaceRules);
  useEffect(() => {
    setRulesDraft(workspaceRules);
  }, [workspaceRules]);

  const handleBlur = () => {
    if (rulesDraft !== workspaceRules) saveWorkspaceRules(rulesDraft);
  };

  return (
    <Section
      id="workspace-rules"
      title="Workspace Instructions"
      subtitle={formatWorkspaceSubtitle(workspaceName)}
      defaultOpen={false}
    >
      <textarea
        aria-label="Workspace instructions"
        value={rulesDraft}
        onChange={(e) => setRulesDraft(e.target.value)}
        onBlur={handleBlur}
        placeholder="Tell Vesper your baseline rules (e.g. stack, formatting preferences, coding rules)."
        rows={4}
        className="w-full rounded-lg border border-border bg-background px-3 py-2 text-xs leading-relaxed resize-y focus:outline-none focus:ring-2 focus:ring-ring"
      />
      <p className="text-[10px] text-muted-foreground leading-normal">
        Applies only to this workspace. Saved automatically.
      </p>
    </Section>
  );
};

export const CaptureSection: React.FC<{
  autoLinkCaptures: boolean;
  setAutoLinkCaptures: (val: boolean) => void;
}> = ({ autoLinkCaptures, setAutoLinkCaptures }) => (
  <Section
    id="capture"
    title="Capture"
    subtitle="Configure page clipping settings."
    defaultOpen={false}
  >
    <ToggleSwitchRow
      label="Auto-add to active workspace"
      description="Link new captures to the active workspace automatically."
      checked={autoLinkCaptures}
      title="Toggle auto-add captures"
      onToggle={() => setAutoLinkCaptures(!autoLinkCaptures)}
    />
  </Section>
);
