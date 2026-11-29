import type { ResearchDecision } from './research-queue.js';

export const BOOK_STAGES = {
  gpt: '事实核查',
  zcode: '独立核查',
  imageSearch: '检索图源',
  polish: '语言润色',
  figure: '示意图重绘',
  review: '终审',
  layout: 'Markdown 排版',
} as const;

export type BookStage = keyof typeof BOOK_STAGES;
export const BOOK_ROLE_KEYS = {
  gpt: 'bookAudit', zcode: 'bookCheck', polish: 'bookPolish', figure: 'bookFigure',
  review: 'bookReview', imageSearch: 'bookImageSearch', layout: 'bookLayout',
} as const satisfies Record<BookStage, string>;
export type BookStageOwners = Record<Exclude<BookStage, 'imageSearch' | 'layout'>, string> &
  Partial<Record<'imageSearch' | 'layout', string>>;

export function bookStageOwners(members: readonly string[], directives: Readonly<Record<string, string>> = {}): BookStageOwners {
  const google = members.includes('antigravity') ? 'antigravity' : 'gemini';
  const owners: BookStageOwners = { gpt: 'codex', zcode: 'zcode', polish: google, figure: google, review: 'codex' };
  for (const stage of Object.keys(BOOK_ROLE_KEYS) as BookStage[]) {
    const agent = directives[BOOK_ROLE_KEYS[stage]];
    if (agent) owners[stage] = agent;
  }
  return owners;
}
export type BookArtifact = 'before' | 'after' | 'figure' | 'record' | 'adopted' | 'adopted-figure' | 'image-sources' | 'layout';

export interface BookInstruction {
  messageId: string;
  text: string;
  at: string;
}

export interface BookChanges {
  revision: string;
  sourceVersion: string;
  changes: Array<{ id: number; before: string; after: string }>;
  figure?: string;
  adopted?: { ids: number[]; figure: boolean };
}

export interface BookAttempt {
  kind: 'initial' | 'short';
  status: 'running' | 'done' | 'failed';
  elapsedMs?: number;
  tokens?: number;
  error?: string;
}

export interface BookChapter {
  id: string;
  title: string;
  hasDraft: boolean;
  status: 'idle' | 'running' | 'failed' | 'complete' | 'decision' | 'stale';
  stages: Partial<Record<BookStage, { status: BookAttempt['status']; elapsedMs?: number; tokens?: number; error?: string; attempts?: BookAttempt[] }>>;
  decision?: ResearchDecision;
  artifacts: BookArtifact[];
  sourceVersion?: string;
  instructions?: BookInstruction[];
  elapsedMs?: number;
  totalTokens?: number | null;
  owners?: BookStageOwners;
  missingMembers?: string[];
}

export interface ResearchBook {
  chapters: BookChapter[];
  missingMembers: string[];
}
