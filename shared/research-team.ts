import type { BookTeamVersion } from './research-book-comparison.js';

export const RESEARCH_ROLES = [
  { id: 'plan', label: '规划问题' },
  { id: 'search', label: '检索与补查' },
  { id: 'review', label: '复核证据' },
  { id: 'report', label: '撰写报告' },
] as const;

export const RESEARCH_MODELS = { codex: 'GPT', gemini: 'Gemini' } as const;
export const TRIAL_VARIANTS = ['A', 'B'] as const;
export const RESEARCH_TASK_LIMIT = 10;

export type ResearchRole = typeof RESEARCH_ROLES[number]['id'];
export type ResearchAgent = keyof typeof RESEARCH_MODELS;
export type TrialVariant = typeof TRIAL_VARIANTS[number];
export type ResearchRoles = Record<ResearchRole, ResearchAgent>;
export type ResearchModels = Record<ResearchAgent, string>;

export interface ResearchTeamDraft {
  models: ResearchModels;
  variants: Record<TrialVariant, ResearchRoles>;
}

export interface ResearchTeamProfile {
  models: ResearchModels;
  roles: ResearchRoles;
  versionId?: number;
}

export interface ResearchTeamVersion {
  kind?: 'research';
  id: number;
  name: string;
  profile: ResearchTeamProfile;
  passed: number;
  tasks: number;
  elapsedMs?: number;
  tokens?: number;
  usageIncomplete: boolean;
}

export interface ResearchTrialCell {
  taskIndex: number;
  variant: TrialVariant;
  status: 'pending' | 'running' | 'complete' | 'partial' | 'failed' | 'stopped';
  report?: string;
  elapsedMs?: number;
  tokens?: number;
  missingUsage?: number;
  assessment?: 'pass' | 'fail';
  error?: string;
}

export interface ResearchBatch {
  id: string;
  createdAt: number;
  criteria: string;
  tasks: string[];
  config: ResearchTeamDraft;
  cells: ResearchTrialCell[];
  status: 'running' | 'complete' | 'stopped';
  learned?: { variant: TrialVariant; text: string };
  published?: Partial<Record<TrialVariant, number>>;
}

export interface ResearchTeamState {
  draft: ResearchTeamDraft | null;
  profile: ResearchTeamProfile | null;
  readiness: Record<ResearchAgent, boolean>;
  batches: Pick<ResearchBatch, 'id' | 'createdAt' | 'status'>[];
  versions: ResearchTeamVersion[];
  rollbackId: number | null;
  bookVersions: BookTeamVersion[];
  bookRollbackId: number | null;
}
