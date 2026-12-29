import React, { useEffect, useId, useRef, useState } from 'react';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import { CustomSkill, sanitizeCustomSkill } from '../../../lib/commands';
import { Section } from '../Section';
import { extractErrorMessage } from './storage-helpers';

export async function readStoredCustomSkills(): Promise<CustomSkill[] | null> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return null;
  const r = await chrome.storage.local.get(['customSkills']);
  return Array.isArray(r.customSkills) ? (r.customSkills as CustomSkill[]) : [];
}

export async function mutateStoredCustomSkills(
  updater: (latest: CustomSkill[]) => CustomSkill[],
): Promise<CustomSkill[] | null> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return null;
  const latest = (await readStoredCustomSkills()) ?? [];
  const next = updater(latest);
  await chrome.storage.local.set({ customSkills: next });
  return next;
}

function validateNewSkill(
  rawCmd: string,
  desc: string,
  systemPrompt: string,
  existing: CustomSkill[],
): { skill?: CustomSkill; error?: string } {
  const cmd = rawCmd.startsWith('/') ? rawCmd : '/' + rawCmd;
  const skill = sanitizeCustomSkill({ cmd, desc, systemPrompt });
  if (!skill) {
    return {
      error:
        'Trigger must be /lowercase-letters (2-24 chars), not a built-in, and the prompt must not be empty.',
    };
  }
  if (existing.some((sk) => sk.cmd === skill.cmd)) {
    return { error: `${skill.cmd} already exists — remove it first.` };
  }
  return { skill };
}

const CustomSkillList: React.FC<{
  skills: CustomSkill[];
  onRemove: (cmd: string) => void;
}> = ({ skills, onRemove }) => {
  if (skills.length === 0) return null;

  return (
    <div className="space-y-2">
      {skills.map((sk) => (
        <div
          key={sk.cmd}
          className="flex items-start gap-2 rounded-md border border-border bg-background p-2"
        >
          <div className="flex-1 min-w-0">
            <div className="text-xs font-bold font-mono text-primary">{sk.cmd}</div>
            <div className="text-[10px] text-muted-foreground font-mono truncate">{sk.desc}</div>
          </div>
          <button
            type="button"
            aria-label={`Remove ${sk.cmd}`}
            className="shrink-0 rounded text-[11px] font-medium text-muted-foreground hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => onRemove(sk.cmd)}
          >
            Remove
          </button>
        </div>
      ))}
    </div>
  );
};

const SkillInputRow: React.FC<{
  id: string;
  label: string;
  value: string;
  placeholder: string;
  onChange: (value: string) => void;
}> = ({ id, label, value, placeholder, onChange }) => (
  <div className="space-y-1.5">
    <label htmlFor={id} className="text-xs font-medium">
      {label}
    </label>
    <Input
      id={id}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      className="rounded-lg text-xs"
    />
  </div>
);

const AddSkillForm: React.FC<{
  existingSkills: CustomSkill[];
  onAdd: (skill: CustomSkill) => void;
}> = ({ existingSkills, onAdd }) => {
  const idPrefix = useId();
  const promptId = `${idPrefix}-prompt`;
  const [newCmd, setNewCmd] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newPrompt, setNewPrompt] = useState('');
  const [skillError, setSkillError] = useState('');

  const handleAdd = () => {
    const result = validateNewSkill(newCmd, newDesc, newPrompt, existingSkills);
    if (result.error || !result.skill) {
      setSkillError(result.error || '');
      return;
    }
    setSkillError('');
    onAdd(result.skill);
    setNewCmd('');
    setNewDesc('');
    setNewPrompt('');
  };

  return (
    <>
      <SkillInputRow id={`${idPrefix}-trigger`} label="Trigger" value={newCmd} placeholder="/competitors" onChange={setNewCmd} />
      <SkillInputRow id={`${idPrefix}-desc`} label="Description" value={newDesc} placeholder="Research the competitive landscape" onChange={setNewDesc} />
      <div className="space-y-1.5">
        <label htmlFor={promptId} className="text-xs font-medium">
          Prompt
        </label>
        <textarea
          id={promptId}
          value={newPrompt}
          onChange={(e) => setNewPrompt(e.target.value)}
          placeholder="You are a competitive analyst. For the topic, identify competitors..."
          rows={3}
          className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs font-mono placeholder:text-muted-foreground focus-visible:outline-none focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-ring"
        />
      </div>
      {skillError && <p className="text-[10px] text-destructive font-mono">{skillError}</p>}
      <Button variant="secondary" size="sm" onClick={handleAdd} className="rounded-lg font-medium text-xs">
        Add command
      </Button>
    </>
  );
};

function hasChromeLocalStorage(): boolean {
  return typeof chrome !== 'undefined' && Boolean(chrome.storage?.local);
}

function subscribeCustomSkillsChanges(onSkills: (skills: CustomSkill[]) => void): () => void {
  if (typeof chrome === 'undefined' || !chrome.storage?.onChanged) return () => {};
  const listener = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area !== 'local' || !('customSkills' in changes)) return;
    const next = changes.customSkills.newValue;
    onSkills(Array.isArray(next) ? (next as CustomSkill[]) : []);
  };
  chrome.storage.onChanged.addListener(listener);
  return () => chrome.storage.onChanged.removeListener(listener);
}

function useCustomSkills() {
  const [customSkills, setCustomSkills] = useState<CustomSkill[]>([]);
  const [persistError, setPersistError] = useState('');
  const mountedRef = useRef(true);
  const versionRef = useRef(0);
  const writeQueueRef = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    let alive = true;
    mountedRef.current = true;
    const startVersion = versionRef.current;

    const unsubscribe = subscribeCustomSkillsChanges((next) => {
      versionRef.current += 1;
      setCustomSkills(next);
    });

    readStoredCustomSkills()
      .then((loaded) => {
        if (alive && loaded !== null && versionRef.current === startVersion) {
          setCustomSkills(loaded);
        }
      })
      .catch(() => {});

    return () => {
      alive = false;
      mountedRef.current = false;
      unsubscribe();
    };
  }, []);

  const runQueuedMutation = async (updater: (latest: CustomSkill[]) => CustomSkill[]) => {
    try {
      const next = await mutateStoredCustomSkills(updater);
      if (!mountedRef.current || next === null) return;
      versionRef.current += 1;
      setCustomSkills(next);
    } catch (err: unknown) {
      if (mountedRef.current) {
        setPersistError(`Failed to save custom commands: ${extractErrorMessage(err, String(err))}`);
      }
    }
  };

  const applyMutation = (updater: (latest: CustomSkill[]) => CustomSkill[]) => {
    if (!hasChromeLocalStorage()) {
      setCustomSkills(updater);
      return;
    }
    versionRef.current += 1;
    setPersistError('');
    writeQueueRef.current = writeQueueRef.current.then(() => runQueuedMutation(updater));
  };

  return { customSkills, persistError, applyMutation };
}

export const CustomCommandsSection: React.FC = () => {
  const { customSkills, persistError, applyMutation } = useCustomSkills();

  return (
    <Section
      id="skills"
      title="Custom Commands"
      subtitle="Register custom slash prompts."
      defaultOpen={false}
    >
      <CustomSkillList
        skills={customSkills}
        onRemove={(cmd) => applyMutation((latest) => latest.filter((x) => x.cmd !== cmd))}
      />
      <AddSkillForm
        existingSkills={customSkills}
        onAdd={(skill) =>
          applyMutation((latest) => (latest.some((x) => x.cmd === skill.cmd) ? latest : [...latest, skill]))
        }
      />
      {persistError && (
        <p role="alert" className="text-[10px] text-destructive font-mono">
          {persistError}
        </p>
      )}
      <p className="text-[10px] text-muted-foreground font-mono leading-normal">
        Commands execute prompt directives over workspace library context.
      </p>
    </Section>
  );
};
