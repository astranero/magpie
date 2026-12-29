// ─────────────────────────────────────────────
// /create-skill — distill workspace research into a reusable slash command
// ─────────────────────────────────────────────

import { saveDocument, listDocuments, getChatHistory, linkDocumentToProject } from '../../lib/db';
import { buildFrontmatter } from '../../lib/frontmatter';
import { searchSessionChunks } from '../../lib/vector-store';
import { builtinCommandNames } from '../../lib/commands';
import { chatWithCustom } from '../llm-client';

const SKILL_CMD_SHAPE = /^\/[a-z0-9-]{2,24}$/;
const MAX_SKILL_CMD_LEN = 25; // '/' + 24 chars matching SKILL_CMD_SHAPE

const SKILL_GENERATOR_SYSTEM_PROMPT =
  `You are building a reusable "skill" — a custom slash command for a research assistant. A skill is a system prompt that captures domain knowledge distilled from the user's research, so future chats can apply that knowledge instantly.\n\n` +
  `Given the workspace research below, produce STRICT JSON:\n` +
  `{\n` +
  `  "cmd": "/<short-kebab-name>",\n` +
  `  "desc": "<one-line description of what the skill does>",\n` +
  `  "systemPrompt": "<the skill itself — see requirements>"\n` +
  `}\n\n` +
  `systemPrompt requirements:\n` +
  `- Start with a role/persona sentence grounded in this domain.\n` +
  `- Include a "Key knowledge:" section with the most important facts, terminology, numbers, and findings from the research (bullet list, specific — not generic).\n` +
  `- Include a "When answering:" section with 3-5 behavioral rules (structure, what to check, common pitfalls in this domain).\n` +
  `- 150-400 words. Self-contained: it will run in future chats WITHOUT the research documents attached.\n` +
  `- cmd: 2-24 chars, lowercase letters/digits/hyphens only, memorable.\n\n` +
  `Return ONLY the JSON.`;

async function resolveSkillInstruction(rawInstruction: string, chatId: string): Promise<string> {
  if (rawInstruction || !chatId) return rawInstruction;
  const history = await getChatHistory(chatId).catch(() => []);
  const lastUser = [...history].reverse().find((m: any) => m.role === 'user' && !m.text.startsWith('/'));
  return lastUser ? lastUser.text.trim() : '';
}

async function gatherSkillWorkspaceContext(projectId: string, instruction: string): Promise<{ titles: string; evidence: string }> {
  const allDocs = await listDocuments(projectId);
  const enabledDocs = allDocs.filter(d => d.enabled !== false);
  if (enabledDocs.length === 0) {
    throw new Error('This workspace has no sources yet — capture pages or run /research first, then create a skill from the findings.');
  }
  const docIds = enabledDocs.map(d => d.id);
  const query = instruction || enabledDocs.slice(0, 5).map(d => d.title).join('; ');
  const chunks = await searchSessionChunks(projectId, query, 20, docIds).catch(() => [] as any[]);
  const evidence = chunks.map((c: any) => c.text).join('\n\n').slice(0, 12_000);
  const titles = enabledDocs.slice(0, 15).map(d => `- ${d.title}`).join('\n');
  return { titles, evidence };
}

function parseGeneratedSkill(rawResponse: string): { cmd: string; desc: string; systemPrompt: string } {
  const start = rawResponse.indexOf('{');
  const end = rawResponse.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('Skill generation failed — the model returned no JSON');
  const json = JSON.parse(rawResponse.slice(start, end + 1));

  let cmd = String(json.cmd || '').trim().toLowerCase();
  if (!cmd.startsWith('/')) cmd = '/' + cmd;
  cmd = cmd.replace(/[^a-z0-9/-]/g, '-').replace(/-{2,}/g, '-');
  const desc = String(json.desc || '').trim().slice(0, 100) || 'Custom skill';
  const systemPrompt = String(json.systemPrompt || '').trim();

  if (!SKILL_CMD_SHAPE.test(cmd) || systemPrompt.length < 50) {
    throw new Error('Skill generation failed — malformed command or empty prompt');
  }
  return { cmd, desc, systemPrompt };
}

async function registerCustomSkill(parsed: { cmd: string; desc: string; systemPrompt: string }): Promise<string> {
  const s = await chrome.storage.local.get(['customSkills']);
  const skills: Array<{ cmd: string; desc: string; systemPrompt: string }> =
    Array.isArray(s.customSkills) ? s.customSkills : [];
  const taken = new Set(skills.map(sk => sk.cmd));
  const builtins = builtinCommandNames();

  let finalCmd = parsed.cmd;
  let n = 2;
  while (taken.has(finalCmd) || builtins.has(finalCmd)) {
    const suffix = `-${n++}`;
    const stem = parsed.cmd.slice(0, MAX_SKILL_CMD_LEN - suffix.length).replace(/-+$/, '');
    finalCmd = `${stem}${suffix}`;
  }
  skills.push({ cmd: finalCmd, desc: parsed.desc, systemPrompt: parsed.systemPrompt });
  await chrome.storage.local.set({ customSkills: skills });
  return finalCmd;
}

async function saveSkillDocument(projectId: string, finalCmd: string, desc: string, systemPrompt: string): Promise<void> {
  const skillBody = `${desc}\n\n## Command\n\n\`${finalCmd} <your question>\`\n\n## System Prompt\n\n${systemPrompt}\n`;
  const wordCount = skillBody.split(/\s+/).filter(Boolean).length;
  const content = buildFrontmatter({
    title: `Skill: ${finalCmd}`,
    type: 'skill',
    wordCount,
    tags: ['skill']
  }) + skillBody;

  try {
    const { id } = await saveDocument({
      title: `Skill: ${finalCmd}`,
      url: '',
      content,
      capturedAt: new Date().toISOString(),
      favicon: '',
      wordCount,
      syncedToDrive: false,
      enabled: false
    }, []);
    await linkDocumentToProject(projectId, id);
  } catch (e) {
    console.warn('Skill doc save failed (skill itself is registered):', e);
  }
}

export async function handleCreateSkill(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  const projectId = request.projectId as string;
  if (!projectId) throw new Error('projectId is required');

  const instruction = await resolveSkillInstruction((request.instruction as string) || '', (request.chatId as string) || '');
  const { titles, evidence } = await gatherSkillWorkspaceContext(projectId, instruction);

  const user = `${instruction ? `USER'S SKILL REQUEST: ${instruction}\n\n` : ''}WORKSPACE DOCUMENTS:\n${titles}\n\nRESEARCH EXCERPTS:\n${evidence || '(no indexed excerpts — use document titles)'}`;
  const res = await chatWithCustom(SKILL_GENERATOR_SYSTEM_PROMPT, [], user);
  const parsed = parseGeneratedSkill(res);
  const finalCmd = await registerCustomSkill(parsed);
  await saveSkillDocument(projectId, finalCmd, parsed.desc, parsed.systemPrompt);

  return { cmd: finalCmd, desc: parsed.desc, systemPrompt: parsed.systemPrompt };
}
