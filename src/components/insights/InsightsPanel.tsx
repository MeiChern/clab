/**
 * S6：评估面板。
 *
 * 数据来自 /api/metrics/overview（本地 SQL 聚合，零模型调用）：
 *   - 总览：任务成功率 / 升级率 / 重复解释率 / 证据覆盖率 / 检查点
 *   - 记忆：状态分布 / 审批通过率 / 冲突 / 过期率 / 注入成本
 *   - 协作：信封按意图分布 / 黑板会话 / 停滞会话
 *   - 成本：消息 token 总量 / 群会话均值 / 有用量数据的会话数
 */

import { useCallback, useEffect, useState } from 'react';
import { Brain, ChevronLeft, Coins, Gauge, Handshake, LayoutDashboard, RefreshCw } from 'lucide-react';
import { api } from '../../api';
import type { RegisteredAgent } from '../../types';
import { QuotaPanel } from './QuotaPanel';

interface Overview {
  generatedAt: string;
  sessions: { total: number; direct: number; group: number };
  tasks: {
    runsTotal: number;
    runsFinished: number;
    successRate: number;
    escalateSessions: number;
    escalateRate: number;
    avgTurnsPerGroup: number;
  };
  cost: { totalMessageTokens: number; avgTokensPerGroupSession: number; sessionsWithUsage: number };
  memory: {
    total: number;
    byStatus: Record<string, number>;
    evidenceCoverage: number;
    approvalRate: number;
    conflictOpen: number;
    conflictTotal: number;
    expiredRate: number;
    injectAvgTokens: Record<string, number>;
  };
  collaboration: {
    envelopes: number;
    byIntent: Record<string, number>;
    checkpoints: number;
    blackboardSessions: number;
    stalledSessions: number;
  };
  repetition: { userMessages: number; repeatedAcrossSessions: number; rate: number };
}

const CATEGORIES = [
  { key: 'overview', label: '总览', desc: '任务成功率 / 升级率 / 重复解释率', icon: LayoutDashboard },
  { key: 'quota', label: '额度', desc: 'Agent 订阅额度与模型 API 余额', icon: Gauge },
  { key: 'memory', label: '记忆', desc: '分布 / 证据覆盖 / 审批 / 注入成本', icon: Brain },
  { key: 'collaboration', label: '协作', desc: '信封意图分布 / 黑板 / 检查点', icon: Handshake },
  { key: 'cost', label: '成本', desc: 'token 总量与每任务均值', icon: Coins },
] as const;

export function validInsightsView(key: string | null) {
  return CATEGORIES.find(category => category.key === key)?.key ?? null;
}

function pct(x: number): string {
  return `${(x * 100).toFixed(1)}%`;
}

function fmtNum(n: number): string {
  if (!Number.isFinite(n)) return '—';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function useOverview() {
  const [data, setData] = useState<Overview | null>(null);
  const [loading, setLoading] = useState(false);
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await api.get('/api/metrics/overview');
      const j = await r.json();
      if (r.ok) setData(j as Overview);
    } catch {
      /* 指标失败不影响其它页面 */
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  return { data, loading, reload: load };
}

export interface InsightsListProps {
  selected: string | null;
  onSelect: (key: string) => void;
  compact?: boolean;
}

export function InsightsListPanel({ selected, onSelect, compact = false }: InsightsListProps) {
  const { data } = useOverview();
  const badge = (key: string): string => {
    if (!data) return '';
    switch (key) {
      case 'overview':
        return data.tasks.runsTotal ? pct(data.tasks.successRate) : '—';
      case 'memory':
        return String(data.memory.total);
      case 'collaboration':
        return fmtNum(data.collaboration.envelopes);
      case 'cost':
        return fmtNum(data.cost.totalMessageTokens);
      default:
        return '';
    }
  };

  return (
    <div
      className={`flex h-full min-h-0 flex-col ${compact ? 'w-full' : 'shrink-0'}`}
      style={{
        backgroundColor: 'var(--tc-surface-chrome)',
        borderRadius: 'var(--tc-column-radius)',
        width: compact ? undefined : 'var(--tc-sidebar-width)',
      }}
      data-insights-panel
    >
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3 pt-2">
        {CATEGORIES.map(({ key, label, desc, icon: Icon }) => (
          <button
            key={key}
            type="button"
            onClick={() => onSelect(key)}
            className="mb-1 w-full rounded-lg px-2 py-2 text-left transition-colors hover:bg-[var(--tc-hover-chrome)]"
            style={{ backgroundColor: selected === key ? 'var(--tc-fill-selected)' : 'transparent' }}
          >
            <div className="flex items-center gap-2">
              <Icon className="h-4 w-4 shrink-0" style={{ color: 'var(--td-text-color-secondary)' }} />
              <span className="min-w-0 flex-1 truncate text-sm" style={{ color: 'var(--td-text-color-primary)' }}>
                {label}
              </span>
              <span className="shrink-0 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                {badge(key)}
              </span>
            </div>
            <div className="mt-0.5 pl-6 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
              {desc}
            </div>
          </button>
        ))}
      </div>
    </div>
  );
}

export interface InsightsDetailProps {
  category: string | null;
  onBack?: () => void;
  agents: RegisteredAgent[];
}

export function InsightsDetail({ category, onBack, agents }: InsightsDetailProps) {
  const cat = category ?? 'overview';
  if (cat === 'quota') {
    return (
      <InsightsFrame category={cat} onBack={onBack}>
        <div className="min-h-0 flex-1 overflow-y-auto"><QuotaPanel agents={agents} /></div>
      </InsightsFrame>
    );
  }
  return <MetricsDetail category={cat} onBack={onBack} />;
}

function InsightsFrame({ category, onBack, subtitle, reload, loading, children }: {
  category: string;
  onBack?: () => void;
  subtitle?: string;
  reload?: () => void;
  loading?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div
      className="flex h-full min-h-0 flex-col overflow-hidden"
      style={{ backgroundColor: 'var(--tc-surface-content)', borderRadius: 'var(--tc-column-radius)' }}
      data-insights-detail
    >
      <div className="flex items-center gap-2 border-b px-4 py-3" style={{ borderColor: 'var(--tc-divider)' }}>
        {onBack && (
          <button type="button" onClick={onBack} aria-label="返回评估列表"
            className="flex h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-caption text-[var(--td-text-color-secondary)] hover:bg-[var(--tc-hover-chrome)]">
            <ChevronLeft size={16} aria-hidden="true" /> 返回
          </button>
        )}
        <div className="min-w-0 flex-1">
          <div className="text-body-lg font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
            {CATEGORIES.find(c => c.key === category)?.label ?? '评估'}
          </div>
          {subtitle && <div className="mt-0.5 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>{subtitle}</div>}
        </div>
        {reload && <button
          type="button"
          onClick={() => void reload()}
          className="flex h-8 w-8 items-center justify-center rounded-lg hover:bg-[var(--tc-hover-chrome)]"
          title="刷新"
        >
          <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} style={{ color: 'var(--td-text-color-secondary)' }} />
        </button>}
      </div>
      {children}
    </div>
  );
}

function MetricsDetail({ category: cat, onBack }: { category: string; onBack?: () => void }) {
  const { data, loading, reload } = useOverview();
  return (
    <InsightsFrame category={cat} onBack={onBack} reload={reload} loading={loading}
      subtitle={data ? `数据生成于 ${new Date(data.generatedAt).toLocaleString()}` : '载入中…'}>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {!data ? (
          <div className="py-8 text-center text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
            载入中…
          </div>
        ) : cat === 'overview' ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <Card title="任务成功率" value={data.tasks.runsTotal ? pct(data.tasks.successRate) : '—'} hint={`${data.tasks.runsFinished}/${data.tasks.runsTotal} runs`} />
            <Card title="升级率" value={data.sessions.group ? pct(data.tasks.escalateRate) : '—'} hint={`${data.tasks.escalateSessions} 个群会话有升级`} />
            <Card title="重复解释率" value={data.repetition.userMessages ? pct(data.repetition.rate) : '—'} hint={`${data.repetition.repeatedAcrossSessions}/${data.repetition.userMessages} 条用户消息跨会话重复`} />
            <Card title="记忆证据覆盖率" value={pct(data.memory.evidenceCoverage)} hint={`共 ${data.memory.total} 条记忆`} />
            <Card title="群聊平均回合" value={data.sessions.group ? data.tasks.avgTurnsPerGroup.toFixed(1) : '—'} hint={`${data.sessions.group} 个群会话`} />
            <Card title="Run 检查点" value={fmtNum(data.collaboration.checkpoints)} hint="时间旅行锚点总数" />
          </div>
        ) : cat === 'memory' ? (
          <div className="flex flex-col gap-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <Card title="记忆总数" value={String(data.memory.total)} hint={`active ${data.memory.byStatus['active'] ?? 0} / candidate ${data.memory.byStatus['candidate'] ?? 0}`} />
              <Card title="审批通过率" value={pct(data.memory.approvalRate)} hint="active / (active + rejected)" />
              <Card title="冲突未决" value={`${data.memory.conflictOpen}/${data.memory.conflictTotal}`} hint="open / 全部冲突" />
              <Card title="过期率" value={pct(data.memory.expiredRate)} hint="expired / 全部记忆" />
            </div>
            <Section title="注入成本（context_manifest 平均 tokens）">
              {Object.keys(data.memory.injectAvgTokens).length === 0 ? (
                <div className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>暂无记录</div>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {Object.entries(data.memory.injectAvgTokens).map(([intent, tk]) => (
                    <span key={intent} className="rounded-full px-2 py-0.5 text-caption" style={{ backgroundColor: 'var(--tc-surface-chrome)', color: 'var(--td-text-color-secondary)' }}>
                      {intent} · {tk} tk
                    </span>
                  ))}
                </div>
              )}
            </Section>
            <Section title="状态分布">
              <div className="flex flex-wrap gap-1.5">
                {Object.entries(data.memory.byStatus).map(([st, n]) => (
                  <span key={st} className="rounded-full px-2 py-0.5 text-caption" style={{ backgroundColor: 'var(--tc-surface-chrome)', color: 'var(--td-text-color-secondary)' }}>
                    {st} · {n}
                  </span>
                ))}
              </div>
            </Section>
          </div>
        ) : cat === 'collaboration' ? (
          <div className="flex flex-col gap-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <Card title="协议信封" value={fmtNum(data.collaboration.envelopes)} hint="全部会话累计" />
              <Card title="黑板会话" value={String(data.collaboration.blackboardSessions)} hint={`其中停滞 ${data.collaboration.stalledSessions} 个`} />
            </div>
            <Section title="信封意图分布">
              <div className="flex flex-wrap gap-1.5">
                {Object.entries(data.collaboration.byIntent).map(([intent, n]) => (
                  <span key={intent} className="rounded-full px-2 py-0.5 text-caption" style={{ backgroundColor: 'var(--tc-surface-chrome)', color: 'var(--td-text-color-secondary)' }}>
                    {intent} · {n}
                  </span>
                ))}
              </div>
            </Section>
          </div>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">
            <Card title="消息 token 总量" value={fmtNum(data.cost.totalMessageTokens)} hint="有 usage 的消息累计" />
            <Card title="群会话平均 token" value={fmtNum(data.cost.avgTokensPerGroupSession)} hint="每群会话" />
            <Card title="有用量数据的会话" value={String(data.cost.sessionsWithUsage)} hint="其余会话来自 CLI，未回报 usage" />
            <Card title="注入成本" value={`${Object.values(data.memory.injectAvgTokens).reduce((a, b) => a + b, 0)} tk`} hint="各 intent 平均之和" />
          </div>
        )}
      </div>
    </InsightsFrame>
  );
}

function Card({ title, value, hint }: { title: string; value: string; hint?: string }) {
  return (
    <div className="rounded-xl px-4 py-3" style={{ backgroundColor: 'var(--tc-surface-chrome)' }}>
      <div className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
        {title}
      </div>
      <div className="mt-1 text-page font-semibold" style={{ color: 'var(--td-text-color-primary)' }}>
        {value}
      </div>
      {hint && (
        <div className="mt-0.5 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
          {hint}
        </div>
      )}
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="mb-1.5 text-caption font-medium uppercase tracking-wide" style={{ color: 'var(--td-text-color-placeholder)' }}>
        {title}
      </div>
      {children}
    </div>
  );
}
