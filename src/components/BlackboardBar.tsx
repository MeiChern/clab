/**
 * S2：群聊任务黑板条（工作记忆的 UI 视图）。
 *
 * 位置：消息区顶部、常驻（shrink-0），折叠时一行摘要，展开显示
 * 目标 / 已定决策 / 未决问题 / 成员近况。
 *
 * 为什么不是右侧栏：成员栏已经占了 236px，再开一栏会把消息区挤扁；
 * 黑板是「当前任务状态」，应该是**一眼可见的横条**，而不是需要点开的抽屉。
 * 轮询 5s 刷新：黑板由服务端每轮编排后更新，前端不需要额外的 SSE 协议。
 */

import { useCallback, useEffect, useState } from 'react';
import { Archive, ChevronDown, ChevronRight, ClipboardList, RefreshCw } from 'lucide-react';
import { api } from '../api';

interface GroupState {
  version: number;
  plan: string | null;
  decisions: string[];
  open_questions: string[];
  notes: string[];
  progress: Array<{ agentId: string; status: 'pending' | 'running' | 'done' | 'failed'; summary: string; updatedAt: string }>;
  stall_count: number;
  updated_by: string;
  created_at: string;
  archived_at: string | null;
}

export function BlackboardBar({ sessionId }: { sessionId: string }) {
  const [state, setState] = useState<GroupState | null>(null);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [archiveMsg, setArchiveMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await api.get(`/api/blackboard?sessionId=${encodeURIComponent(sessionId)}`);
      const j = await r.json();
      if (r.ok) setState((j.state as GroupState | null) ?? null);
    } catch {
      /* 黑板读失败不影响消息区 */
    } finally {
      setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 5000);
    return () => clearInterval(t);
  }, [load]);

  if (!state) return null;

  const doneCount = state.progress.filter(p => p.status === 'done').length;
  const summary = [
    `任务黑板 v${state.version}`,
    state.plan ? `目标：${state.plan}` : '',
    state.progress.length ? `进度 ${doneCount}/${state.progress.length}` : '',
    state.decisions.length ? `决策 ${state.decisions.length}` : '',
    state.open_questions.length ? `未决 ${state.open_questions.length}` : '',
    state.stall_count >= 1 ? `⚠ 停滞 ${state.stall_count} 轮` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div
      className="tc-glass sticky top-0 z-10 shrink-0 border-b px-3 py-1.5"
      style={{ borderColor: 'var(--tc-divider)', borderRadius: 'var(--tc-column-radius)' }}
      data-blackboard-bar
    >
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => setOpen(v => !v)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          title={open ? '收起任务黑板' : '展开任务黑板'}
        >
          {open ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--td-text-color-secondary)' }} />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--td-text-color-secondary)' }} />
          )}
          <ClipboardList className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--td-text-color-secondary)' }} />
          <span
            className="truncate text-caption"
            style={{ color: 'var(--td-text-color-secondary)' }}
          >
            {summary}
          </span>
        </button>
        {state.archived_at ? (
          <span className="shrink-0 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
            已归档到记忆
          </span>
        ) : (
          <button
            type="button"
            disabled={archiving}
            onClick={async () => {
              setArchiving(true);
              setArchiveMsg(null);
              try {
                const r = await api.post('/api/blackboard/archive', {
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ sessionId }),
                });
                const j = await r.json();
                if (r.ok) {
                  setArchiveMsg(
                    j.alreadyArchived
                      ? '此前已归档'
                      : `已归档 ${j.created ?? 0} 条到记忆候选（待审批）`
                  );
                  await load();
                } else {
                  setArchiveMsg(j?.error || '归档失败');
                }
              } catch (e) {
                setArchiveMsg(e instanceof Error ? e.message : '归档失败');
              } finally {
                setArchiving(false);
              }
            }}
            className="flex shrink-0 items-center gap-1 rounded px-2 py-0.5 text-caption hover:bg-[var(--tc-hover-chrome)]"
            style={{ color: 'var(--td-text-color-secondary)' }}
            title="把黑板里的决策/未决问题转成记忆候选（需在记忆治理台审批）"
          >
            <Archive className="h-3 w-3" />
            {archiving ? '归档中…' : '归档到记忆'}
          </button>
        )}
        {archiveMsg && (
          <span className="shrink-0 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
            {archiveMsg}
          </span>
        )}
        <button
          type="button"
          onClick={() => void load()}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded hover:bg-[var(--tc-hover-chrome)]"
          title="刷新黑板"
        >
          <RefreshCw
            className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`}
            style={{ color: 'var(--td-text-color-placeholder)' }}
          />
        </button>
      </div>

      {open && (
        <div className="mt-2 grid gap-2 pb-1 text-caption md:grid-cols-2 lg:grid-cols-4">
          <Section
            title="成员进度"
            items={state.progress.map(p =>
              `${p.agentId} · ${p.status === 'done' ? '完成' : p.status === 'failed' ? '失败' : p.status}${p.summary ? ` — ${p.summary}` : ''}`
            )}
            empty="（暂无）"
          />
          <Section title="已定决策" items={state.decisions} empty="（暂无）" />
          <Section title="未决问题" items={state.open_questions} empty="（暂无）" />
          <Section title="成员近况" items={state.notes} empty="（暂无）" />
        </div>
      )}
    </div>
  );
}

function Section({ title, items, empty }: { title: string; items: string[]; empty: string }) {
  return (
    <div>
      <div style={{ color: 'var(--td-text-color-placeholder)' }}>{title}</div>
      {items.length === 0 ? (
        <div style={{ color: 'var(--td-text-color-placeholder)' }}>{empty}</div>
      ) : (
        <ul className="mt-0.5 flex flex-col gap-0.5">
          {items.slice(-4).map((t, i) => (
            <li key={i} style={{ color: 'var(--td-text-color-secondary)' }}>
              · {t}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
