export interface TurnUsageEntry {
  status: string;
  started?: number | null;
  ended?: number | null;
  durationMs?: number | null;
  tokens?: number | null;
}

export interface TurnUsageTotals {
  calls: number;
  pending: number;
  missingTokens: number;
  missingDuration: number;
  tokens: number | null;
  durationMs: number | null;
}

export interface GroupTurnUsage {
  id: string;
  promptId?: string;
  messageIds: string[];
  elapsedMs: number | null;
  approximate: boolean;
  history: boolean;
  running: boolean;
  totals: TurnUsageTotals;
  agents: Array<TurnUsageTotals & { agentId: string }>;
}

export function usageValue(value?: number | null): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

export function turnUsageDuration(entry: TurnUsageEntry): number | null {
  return entry.started != null && entry.ended != null
    ? usageValue(entry.ended - entry.started) ?? usageValue(entry.durationMs)
    : usageValue(entry.durationMs);
}

export function sumTurnUsage(entries: readonly TurnUsageEntry[]): TurnUsageTotals {
  let tokens: number | null = null;
  let durationMs: number | null = null;
  let pending = 0;
  let missingTokens = 0;
  let missingDuration = 0;
  let calls = 0;
  for (const entry of entries) {
    if (entry.status === 'skipped') continue;
    calls++;
    const reported = usageValue(entry.tokens);
    const elapsed = turnUsageDuration(entry);
    if (reported !== null) tokens = (tokens ?? 0) + reported;
    if (elapsed !== null) durationMs = (durationMs ?? 0) + elapsed;
    if (entry.status === 'running') pending++;
    else {
      if (reported === null) missingTokens++;
      if (elapsed === null) missingDuration++;
    }
  }
  return { calls, pending, missingTokens, missingDuration, tokens, durationMs };
}
