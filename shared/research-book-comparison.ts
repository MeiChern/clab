import type { BookStageOwners } from './research-book.js';

export interface BookTeamVersion {
  id: number;
  kind: 'book';
  name: string;
  owners: BookStageOwners;
  passed: number;
  tasks: number;
  elapsedMs: number;
  tokens?: number;
  usageIncomplete: boolean;
}

export interface BookCandidate {
  id: string;
  chapterId: string;
  title: string;
  inputHash: string;
  owners: BookStageOwners;
  elapsedMs: number;
  totalTokens: number | null;
  completedAt: string;
}

export interface BookRunPair { A: BookCandidate; B: BookCandidate }
export interface BookComparedArtifact { result: string; figureSvg?: string; imageSources?: string }
export type BookVerdict = 'pass' | 'fail';

export interface BookAssessment {
  a: string;
  b: string;
  A?: BookVerdict;
  B?: BookVerdict;
}
