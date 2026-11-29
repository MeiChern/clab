import { useEffect, useState } from 'react';
import { ChevronRight, Timer } from 'lucide-react';
import type { GroupTurnUsage as Usage, TurnUsageTotals } from '../../shared/turn-usage';
import { formatHandledDurationText } from '../../shared/trace';
import { api } from '../api';
import { useTranslation } from '../i18n';
import type { RegisteredAgent } from '../types';

const EMPTY: Usage[] = [];

export function useGroupTurnUsage(sessionId: string | null | undefined, messageCount: number, busy?: boolean) {
  const [result, setResult] = useState<{ sessionId: string; rounds: Usage[] }>();
  useEffect(() => {
    if (!sessionId || !messageCount) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refresh(id: string) {
      try {
        const response = await api.get('/api/sessions/' + encodeURIComponent(id) + '/turn-records/usage', {
          signal: controller.signal,
        });
        if (!response.ok) return;
        const { rounds } = await response.json() as { rounds?: Usage[] };
        if (controller.signal.aborted || !Array.isArray(rounds)) return;
        setResult({ sessionId: id, rounds });
        if (rounds.some(round => round.running)) timer = setTimeout(() => void refresh(id), 2000);
      } catch { /* Retry on the next message or when the round settles. */ }
    }
    // Loading transitions cover rounds whose final calls were internal and created no chat message.
    void refresh(sessionId);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [sessionId, messageCount, busy]);
  return result?.sessionId === sessionId ? result?.rounds ?? EMPTY : EMPTY;
}

export function GroupTurnUsage({ round, getAgent }: {
  round: Usage;
  getAgent?: (id: string) => RegisteredAgent | undefined;
}) {
  const { t, locale } = useTranslation();
  const number = new Intl.NumberFormat(locale);
  const elapsed = (ms: number) => formatHandledDurationText(ms, locale) ?? t('chat.turnUsage.zeroTime');
  const tokenLabel = (totals: TurnUsageTotals, incomplete: boolean) => {
    if (totals.tokens == null) {
      return t(incomplete && !totals.missingTokens ? 'chat.turnUsage.tokenPending' : 'chat.turnUsage.tokenMissing');
    }
    const count = number.format(totals.tokens);
    return t(incomplete || totals.missingTokens > 0 ? 'chat.turnUsage.tokenReported' : 'chat.turnUsage.tokenTotal', { count });
  };
  const timeLabel = round.running ? t('chat.turnUsage.running')
    : round.elapsedMs == null ? t('chat.turnUsage.unknownTime')
    : t(round.approximate ? 'chat.turnUsage.approxTime' : 'chat.turnUsage.totalTime', { time: elapsed(round.elapsedMs) });

  return (
    <details data-group-turn-usage={round.id} className="group -mt-3 min-w-0 w-fit max-w-full text-caption">
      <summary className="flex w-fit max-w-full cursor-pointer list-none items-center gap-2 rounded-md px-2 py-1.5 text-[var(--td-text-color-secondary)] hover:bg-[var(--tc-hover-chrome)]">
        <Timer size={14} className="shrink-0" aria-hidden="true" />
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span>{timeLabel}</span>
          <span aria-hidden="true">·</span>
          <span className="tabular-nums">{tokenLabel(round.totals, round.history || round.running)}</span>
          {round.totals.missingTokens > 0 && (
            <span className="rounded bg-[var(--td-bg-color-secondarycontainer)] px-1.5 tabular-nums">
              {t('chat.turnUsage.missingCalls', { count: number.format(round.totals.missingTokens) })}
            </span>
          )}
        </span>
        <ChevronRight size={13} className="shrink-0 group-open:rotate-90" aria-hidden="true" />
      </summary>
      <ul aria-label={t('chat.turnUsage.byAgent')}
        className="mt-1 divide-y divide-[var(--tc-edge)] rounded-lg border border-[var(--tc-edge)] bg-[var(--tc-surface-content)] px-2.5">
        {round.agents.map(agent => (
          <li key={agent.agentId} data-group-usage-agent={agent.agentId}
            className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-2 text-[var(--td-text-color-secondary)]">
            <strong className="mr-auto min-w-0 break-words font-medium text-[var(--td-text-color-primary)]">
              {getAgent?.(agent.agentId)?.name ?? agent.agentId}
            </strong>
            <span className="tabular-nums">
              {agent.durationMs == null
                ? t(agent.pending && !agent.missingDuration ? 'chat.turnUsage.agentRunning' : 'chat.turnUsage.agentUnknownTime')
                : t(agent.pending || agent.missingDuration ? 'chat.turnUsage.agentPartialTime' : 'chat.turnUsage.agentTime',
                  { time: elapsed(agent.durationMs) })}
            </span>
            <span className="tabular-nums">
              {tokenLabel(agent, agent.pending > 0 || round.history)}
              {agent.missingTokens > 0 && agent.tokens != null &&
                <> · {t('chat.turnUsage.missingCalls', { count: number.format(agent.missingTokens) })}</>}
            </span>
          </li>
        ))}
      </ul>
      {round.history && <p className="mt-1 px-2 text-[var(--td-text-color-secondary)]">{t('chat.turnUsage.legacy')}</p>}
    </details>
  );
}
