export const ORCHESTRATION_MODES = [
  'dispatch', 'leader', 'broadcast', 'supervisor', 'research', 'ai-cross', 'blind-review', 'review', 'relay', 'debate', 'mention',
] as const;

export type OrchestrationMode = typeof ORCHESTRATION_MODES[number];

export function isGroupReviewMode(mode: OrchestrationMode): mode is 'blind-review' | 'review' {
  return mode === 'blind-review' || mode === 'review';
}

export const GROUP_REVIEW_DIMENSIONS = ['review-facts', 'review-structure', 'review-language'] as const;
export type GroupReviewPhase = 'blind-review' | typeof GROUP_REVIEW_DIMENSIONS[number];

export function isGroupReviewPhase(phase: string): phase is GroupReviewPhase {
  return phase === 'blind-review' || GROUP_REVIEW_DIMENSIONS.some(dimension => dimension === phase);
}

export function isOrchestrationMode(value: unknown): value is OrchestrationMode {
  return ORCHESTRATION_MODES.some(mode => mode === value);
}
