export type ResearchSourceMode = 'auto' | 'academic';

export type AgentLabel = 'WEB' | 'ACADEMIC' | 'NEWS' | 'MCP';

export type SourceTier = 'high' | 'standard';

export type LlmChatFn = (sys: string, user: string) => Promise<string>;

export type SynthesisStreamFn = (sys: string, user: string) => Promise<string>;

export interface SourceRecord {
  url: string;
  title: string;
  label: AgentLabel;
  docId: string;
  tier: SourceTier;
  citations?: number;
}

export interface AgentOutcome {
  label: AgentLabel;
  sources: SourceRecord[];
  docIds: string[];
}

export interface ParsedPage {
  title: string;
  markdown: string;
  wordCount: number;
}

export interface AcademicPaper {
  title: string;
  abstract: string;
  year: string;
  authors: string;
  url: string;
  venue?: string;
  doi?: string;
  citations?: number;
  influentialCitations?: number;
}

export interface EvalDimensions {
  coverage: number;
  evidence: number;
  depthPerSection: number;
  epistemicHonesty: number;
  structure: number;
}

export interface EvaluationResult {
  verdict: 'PASS' | 'NEEDS_REVISION' | 'FAIL';
  score: number;
  dimensions?: EvalDimensions;
  strengths: string[];
  weaknesses: string[];
  flaggedSections: string[];
  recommendation: string;
}

/**
 * Wall-clock budget for the GATHER loop. Stopping gather at 35 min leaves room
 * to synthesize, evaluate and save a report before the 60 min run watchdog.
 */
export const GATHER_WALL_BUDGET_MS = 35 * 60 * 1000;

/**
 * Wall-clock budget for the SECTIONED SYNTHESIS loop, measured from its own
 * start. Hitting this budget ships finished sections rather than losing all work.
 */
export const SYNTH_WALL_BUDGET_MS = 18 * 60 * 1000;

export const AGENT_LABEL_NAMES: Record<AgentLabel, string> = {
  WEB: 'Web',
  ACADEMIC: 'Academic',
  NEWS: 'News',
  MCP: 'MCP',
};
