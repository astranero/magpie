import React, { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { CustomSkill, sanitizeCustomSkill } from '../../../lib/commands';
import { Section } from '../Section';
import { readChromeSettings, saveChromeSetting } from './storage-helpers';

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
            className="shrink-0 text-[11px] font-medium text-muted-foreground hover:text-destructive"
            onClick={() => onRemove(sk.cmd)}
          >
            Remove
          </button>
        </div>
      ))}
    </div>
  );
};

const AddSkillForm: React.FC<{
  existingSkills: CustomSkill[];
  onAdd: (skill: CustomSkill) => void;
}> = ({ existingSkills, onAdd }) => {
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
      <div className="space-y-1.5">
        <label className="text-xs font-medium">Trigger</label>
        <Input
          value={newCmd}
          onChange={(e) => setNewCmd(e.target.value)}
          placeholder="/competitors"
          className="rounded-lg text-xs"
        />
      </div>
      <div className="space-y-1.5">
        <label className="text-xs font-medium">Description</label>
        <Input
          value={newDesc}
          onChange={(e) => setNewDesc(e.target.value)}
          placeholder="Research the competitive landscape"
          className="rounded-lg text-xs"
        />
      </div>
      <div className="space-y-1.5">
        <label className="text-xs font-medium">Prompt</label>
        <textarea
          value={newPrompt}
          onChange={(e) => setNewPrompt(e.target.value)}
          placeholder="You are a competitive analyst. For the topic, identify competitors..."
          rows={3}
          className="w-full rounded-lg border-input bg-background px-3 py-2 text-xs font-mono placeholder:text-muted-foreground focus:outline-none focus:border-primary"
        />
      </div>
      {skillError && <p className="text-[10px] text-destructive font-mono">{skillError}</p>}
      <Button variant="secondary" size="sm" onClick={handleAdd} className="rounded-lg font-medium text-xs">
        Add command
      </Button>
    </>
  );
};

export const CustomCommandsSection: React.FC = () => {
  const [customSkills, setCustomSkills] = useState<CustomSkill[]>([]);

  useEffect(() => {
    readChromeSettings(['customSkills'], (r) => {
      if (Array.isArray(r.customSkills)) setCustomSkills(r.customSkills as CustomSkill[]);
    });
  }, []);

  const persistSkills = (list: CustomSkill[]) => {
    setCustomSkills(list);
    saveChromeSetting({ customSkills: list });
  };

  return (
    <Section
      id="skills"
      title="Custom Commands"
      subtitle="Register custom slash prompts."
      defaultOpen={false}
    >
      <CustomSkillList
        skills={customSkills}
        onRemove={(cmd) => persistSkills(customSkills.filter((x) => x.cmd !== cmd))}
      />
      <AddSkillForm
        existingSkills={customSkills}
        onAdd={(skill) => persistSkills([...customSkills, skill])}
      />
      <p className="text-[10px] text-muted-foreground font-mono leading-normal">
        Commands execute prompt directives over workspace library context.
      </p>
    </Section>
  );
};
