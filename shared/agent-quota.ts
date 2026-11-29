export interface QuotaWindow {
  remainingPercent: number;
  durationMinutes: number | null;
  resetsAt: string | null;
  label?: string;
  boundary?: 'expires';
}

export interface QuotaPool {
  id: string;
  name: string | null;
  windows: QuotaWindow[];
  credits: string | null;
  balance?: { amount: number; currency: 'CNY' | 'USD' };
}

export type QuotaUnavailable =
  | 'needs-login'
  | 'api-key'
  | 'missing-cli'
  | 'no-data'
  | 'no-plan'
  | 'needs-workspace-trust'
  | 'outdated-cli'
  | 'credential-locked'
  | 'external-provider'
  | 'access-denied'
  | 'read-failed';

export type QuotaReading =
  | { state: 'available'; pools: QuotaPool[] }
  | { state: QuotaUnavailable; detail?: string };

export interface AgentQuotaGroup {
  id: string;
  agentIds: string[];
  accountLabel: string;
  source?: string;
  checkedAt: string;
  reading: QuotaReading;
}

export const QUOTA_AGENT_IDS = [
  'codex', 'claude', 'workbuddy', 'qoder', 'qoder-cn', 'zcode', 'antigravity', 'opencode',
] as const;
