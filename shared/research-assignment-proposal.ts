export interface ResearchAssignmentProposal {
  id: string;
  changes: { label: string; before: string | null; after: string }[];
}

export type AssignmentDecision = 'accept' | 'dismiss';

export interface ResearchAssignmentBinding {
  key: string;
  label: string;
  scope: 'default' | 'once';
  agent: string;
  name: string;
}
