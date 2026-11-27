/**
 * 记忆治理台（Clab v1）。
 *
 * 左栏：治理入口（候选收件箱 / 冲突队列 / 已激活记忆）+ 本应用四层记忆 + 各项目 ChatMem 记忆。
 * 右栏：
 *   - 候选收件箱：逐条查看证据，批准 / 拒绝；
 *   - 冲突队列：两条断言二选一或都保留；
 *   - 已激活：只读清单（带证据）；
 *   - 本应用 MEMORY/USER/技能、ChatMem 项目记忆：只读阅读器。
 *
 * 设计原则（与后端一致）：对话是账本，记忆是断言；写入必须经审批，冲突绝不静默覆盖。
 */

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  AlertTriangle,
  Archive,
  Brain,
  Check,
  CheckCircle2,
  FolderGit2,
  Inbox,
  Play,
  Sparkles,
  User,
  X,
} from 'lucide-react';
import { api } from '../../api';

interface Stats {
  total: number;
  projects: Array<{ project_dir: string; count: number }>;
}

interface MemSummary {
  total: number;
  byStatus: Record<string, number>;
  byType: Record<string, number>;
  byScope: Record<string, number>;
  pendingEvidence: number;
  lastReflect: string | null;
}

interface MemRow {
  id: string;
  type: string;
  scope: string;
  scope_key: string | null;
  claim: string;
  confidence: number;
  status: string;
  recorded_at: number;
  author: string;
}

interface ConflictRow {
  id: string;
  memory_id_a: string;
  memory_id_b: string;
  status: string;
  a?: MemRow;
  b?: MemRow;
}

function baseName(p: string): string {
  const parts = p.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

const TYPE_LABEL: Record<string, string> = {
  fact: '事实',
  preference: '偏好',
  decision: '决策',
  gotcha: '注意',
  procedure: '流程',
  handoff: '交接',
};

const CORE_SCOPES = [
  { key: 'core', label: '全局记忆', desc: 'MEMORY.md · 跨项目稳定事实', icon: Brain },
  { key: 'user', label: '用户档案', desc: 'USER.md · 偏好与身份', icon: User },
  { key: 'skills', label: '技能', desc: 'skills/ · 可复用工作流', icon: Sparkles },
] as const;

const GOVERN_ITEMS = [
  { key: 'govern:candidate', label: '候选收件箱', desc: '反思器产出的待批断言', icon: Inbox, status: 'candidate' },
  { key: 'govern:conflicts', label: '冲突队列', desc: '新旧断言互相矛盾', icon: AlertTriangle, status: 'conflicted' },
  { key: 'govern:active', label: '已激活记忆', desc: '正在被注入使用的断言', icon: CheckCircle2, status: 'active' },
] as const;

export interface MemoryListProps {
  selectedKey: string | null;
  onSelect: (key: string) => void;
  compact?: boolean;
}

export function MemoryListPanel({ selectedKey, onSelect, compact = false }: MemoryListProps) {
  const [projects, setProjects] = useState<Array<{ project_dir: string; count: number }>>([]);
  const [summary, setSummary] = useState<MemSummary | null>(null);

  const load = useCallback(async () => {
    try {
      const [r1, r2] = await Promise.all([api.get('/api/library/stats'), api.get('/api/memstore/summary')]);
      const j1 = await r1.json();
      const j2 = await r2.json();
      if (r1.ok) setProjects((j1.projects as Array<{ project_dir: string; count: number }>) ?? []);
      if (r2.ok) setSummary(j2 as MemSummary);
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    void load();
    const onRefresh = () => void load();
    window.addEventListener('clab:memstore-refreshed', onRefresh);
    return () => window.removeEventListener('clab:memstore-refreshed', onRefresh);
  }, [load]);

  const countOf = (status: string): number => summary?.byStatus?.[status] ?? 0;

  return (
    <div
      className={`flex h-full min-h-0 flex-col ${compact ? 'w-full' : 'shrink-0'}`}
      style={{
        backgroundColor: 'var(--tc-surface-chrome)',
        borderRadius: 'var(--tc-column-radius)',
        width: compact ? undefined : 'var(--tc-sidebar-width)',
      }}
      data-memory-panel
    >
      <div className="flex items-center gap-2 px-3 pt-3">
        <Brain className="h-4 w-4" style={{ color: 'var(--td-text-color-secondary)' }} />
        <span className="text-body-lg font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
          记忆
        </span>
        {summary?.lastReflect && (
          <span className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
            已反思
          </span>
        )}
      </div>

      <div className="mt-2 min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        <div className="px-2 pb-1 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
          治理
        </div>
        {GOVERN_ITEMS.map(({ key, label, desc, icon: Icon, status }) => {
          const n = countOf(status);
          return (
            <button
              key={key}
              type="button"
              onClick={() => onSelect(key)}
              className="mb-1 w-full rounded-lg px-2 py-2 text-left transition-colors hover:bg-[var(--tc-hover-chrome)]"
              style={{ backgroundColor: selectedKey === key ? 'var(--tc-fill-selected)' : 'transparent' }}
            >
              <div className="flex items-center gap-2">
                <Icon className="h-4 w-4 shrink-0" style={{ color: 'var(--td-text-color-secondary)' }} />
                <span className="min-w-0 flex-1 truncate text-sm" style={{ color: 'var(--td-text-color-primary)' }}>
                  {label}
                </span>
                {n > 0 && (
                  <span
                    className="shrink-0 rounded-full px-1.5 text-[10px]"
                    style={{ backgroundColor: 'var(--tc-surface-content)', color: 'var(--td-text-color-secondary)' }}
                  >
                    {n}
                  </span>
                )}
              </div>
              <div className="mt-0.5 pl-6 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                {desc}
              </div>
            </button>
          );
        })}

        <div className="mt-3 px-2 pb-1 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
          本应用记忆
        </div>
        {CORE_SCOPES.map(({ key, label, desc, icon: Icon }) => (
          <button
            key={key}
            type="button"
            onClick={() => onSelect(key)}
            className="mb-1 w-full rounded-lg px-2 py-2 text-left transition-colors hover:bg-[var(--tc-hover-chrome)]"
            style={{ backgroundColor: selectedKey === key ? 'var(--tc-fill-selected)' : 'transparent' }}
          >
            <div className="flex items-center gap-2">
              <Icon className="h-4 w-4" style={{ color: 'var(--td-text-color-secondary)' }} />
              <span className="text-sm" style={{ color: 'var(--td-text-color-primary)' }}>
                {label}
              </span>
            </div>
            <div className="mt-0.5 pl-6 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
              {desc}
            </div>
          </button>
        ))}

        <div className="mt-3 px-2 pb-1 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
          项目长期记忆（ChatMem）
        </div>
        {projects.length === 0 ? (
          <div className="px-2 py-2 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
            暂无项目 —— 先去会话库导入历史
          </div>
        ) : (
          projects.map(p => {
            const key = `proj:${p.project_dir}`;
            return (
              <button
                key={key}
                type="button"
                onClick={() => onSelect(key)}
                className="mb-1 w-full rounded-lg px-2 py-2 text-left transition-colors hover:bg-[var(--tc-hover-chrome)]"
                style={{ backgroundColor: selectedKey === key ? 'var(--tc-fill-selected)' : 'transparent' }}
              >
                <div className="flex items-center gap-2">
                  <FolderGit2 className="h-4 w-4 shrink-0" style={{ color: 'var(--td-text-color-secondary)' }} />
                  <span className="min-w-0 flex-1 truncate text-sm" style={{ color: 'var(--td-text-color-primary)' }}>
                    {baseName(p.project_dir)}
                  </span>
                  <span className="shrink-0 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                    {p.count}
                  </span>
                </div>
                <div className="mt-0.5 truncate pl-6 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                  {p.project_dir}
                </div>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}

// ───────────────────────────── 详情 ─────────────────────────────

interface OwnMemory {
  core?: string;
  user?: string;
  skills?: Array<{ name: string; title?: string; tokens?: number }>;
  stats?: unknown;
}

interface ChatmemPayload {
  repo_summary?: string;
  approved_memories?: Array<{ title?: string; text?: string; memory?: string }>;
  priority_gotchas?: Array<string | { text?: string; title?: string }>;
  recent_handoff?: { summary?: string; created_at?: string } | null;
  relevant_history?: Array<{ title?: string; summary?: string; snippet?: string; updated_at?: string; source_agent?: string }>;
  pending_candidates?: unknown[];
  repo_diagnostics?: { conversation_counts_by_agent?: Array<{ source_agent: string; conversation_count: number }> };
}

export interface MemoryDetailProps {
  selection: string | null;
  onBack?: () => void;
}

export function MemoryDetail({ selection, onBack }: MemoryDetailProps) {
  const [own, setOwn] = useState<OwnMemory | null>(null);
  const [chatmem, setChatmem] = useState<{ available: boolean; payload: ChatmemPayload | null } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isProject = !!selection && selection.startsWith('proj:');
  const projectPath = isProject ? selection!.slice('proj:'.length) : '';
  const govern = !!selection && selection.startsWith('govern:');
  const governKind = govern ? selection!.slice('govern:'.length) : '';

  useEffect(() => {
    if (!selection || govern) {
      setOwn(null);
      setChatmem(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    (async () => {
      try {
        if (isProject) {
          const r = await api.get(`/api/memory/chatmem?cwd=${encodeURIComponent(projectPath)}&q=${encodeURIComponent('项目记忆')}`);
          const j = await r.json();
          if (!r.ok) throw new Error(j?.error || `读取失败（${r.status}）`);
          if (!cancelled) setChatmem({ available: !!j.available, payload: j.payload ?? null });
        } else {
          const r = await api.get('/api/memory');
          const j = await r.json();
          if (!r.ok) throw new Error(j?.error || `读取失败（${r.status}）`);
          if (!cancelled) setOwn(j as OwnMemory);
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selection, isProject, projectPath, govern]);

  if (!selection) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <div className="flex flex-col items-center gap-2 text-center">
          <Brain className="h-10 w-10" style={{ color: 'var(--td-text-color-placeholder)' }} />
          <p className="text-body-lg" style={{ color: 'var(--td-text-color-secondary)' }}>
            记忆治理台
          </p>
          <p className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
            候选待批准 · 冲突待裁决 · 每条断言可回溯证据
          </p>
        </div>
      </div>
    );
  }

  const governMeta = GOVERN_ITEMS.find(g => governKind === g.status);
  const title = govern
    ? governMeta?.label ?? '治理'
    : isProject
      ? `项目记忆 · ${baseName(projectPath)}`
      : CORE_SCOPES.find(s => s.key === selection)?.label ?? '记忆';

  return (
    <div
      className="flex h-full min-h-0 flex-col overflow-hidden"
      style={{ backgroundColor: 'var(--tc-surface-content)', borderRadius: 'var(--tc-column-radius)' }}
      data-memory-detail
    >
      <div className="flex items-center gap-2 border-b px-4 py-3" style={{ borderColor: 'var(--tc-divider)' }}>
        {onBack && (
          <button type="button" onClick={onBack} className="text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
            ← 返回
          </button>
        )}
        <div className="min-w-0 flex-1">
          <div className="truncate text-body-lg font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
            {title}
          </div>
          {isProject && (
            <div className="mt-0.5 truncate text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
              {projectPath}
            </div>
          )}
        </div>
        {govern && (
          <>
            <ConsolidateButton />
            <ReflectButton />
          </>
        )}
      </div>

      {error && (
        <div className="px-4 py-2 text-caption" style={{ color: 'var(--td-color-error)' }}>
          {error}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {govern ? (
          governKind === 'conflicts' ? (
            <ConflictList />
          ) : (
            <MemoryList status={governKind} />
          )
        ) : loading ? (
          <div className="py-8 text-center text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
            载入中…
          </div>
        ) : isProject ? (
          chatmem?.available ? (
            <ChatmemView payload={chatmem.payload} />
          ) : (
            <div className="py-8 text-center text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
              这个项目还没有 ChatMem 记忆 —— 先让任意 Agent 在会话库里跑一轮,或检查 ChatMem 是否在运行
            </div>
          )
        ) : (
          <OwnView selection={selection} own={own} />
        )}
      </div>
    </div>
  );
}

function ReflectButton() {
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  return (
    <div className="flex items-center gap-2">
      {result && (
        <span className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
          {result}
        </span>
      )}
      <button
        type="button"
        disabled={running}
        onClick={async () => {
          setRunning(true);
          setResult(null);
          try {
            const r = await api.post('/api/memstore/reflect');
            const j = await r.json();
            if (r.ok) {
              const s = j.summary ?? {};
              setResult(`新候选 ${s.candidates ?? 0} · 冲突 ${s.conflicts ?? 0} · ${s.elapsedMs ?? 0}ms`);
              window.dispatchEvent(new CustomEvent('clab:memstore-refreshed'));
            } else {
              setResult(j?.error || '反思失败');
            }
          } catch (e) {
            setResult(e instanceof Error ? e.message : '反思失败');
          } finally {
            setRunning(false);
          }
        }}
        className="flex items-center gap-1 rounded-lg px-2.5 py-1 text-caption"
        style={{ backgroundColor: 'var(--tc-surface-chrome)', color: 'var(--td-text-color-primary)' }}
      >
        <Play className={`h-3 w-3 ${running ? 'animate-pulse' : ''}`} />
        {running ? '反思中…' : '运行反思'}
      </button>
    </div>
  );
}

function ConsolidateButton() {
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  return (
    <div className="flex items-center gap-2">
      {result && (
        <span className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
          {result}
        </span>
      )}
      <button
        type="button"
        disabled={running}
        onClick={async () => {
          setRunning(true);
          setResult(null);
          try {
            const r = await api.post('/api/memstore/consolidate');
            const j = await r.json();
            if (r.ok) {
              const s = j.summary ?? {};
              setResult(`过期交接 ${s.expiredHandoffs ?? 0} · 清理候选 ${s.dedupedCandidates ?? 0}`);
              window.dispatchEvent(new CustomEvent('clab:memstore-refreshed'));
            } else {
              setResult(j?.error || '整理失败');
            }
          } catch (e) {
            setResult(e instanceof Error ? e.message : '整理失败');
          } finally {
            setRunning(false);
          }
        }}
        className="flex items-center gap-1 rounded-lg px-2.5 py-1 text-caption"
        style={{ backgroundColor: 'var(--tc-surface-chrome)', color: 'var(--td-text-color-primary)' }}
        title="过期交接失效 + 同文候选清理（夜间也会自动跑）"
      >
        <Archive className="h-3 w-3" />
        {running ? '整理中…' : '整理'}
      </button>
    </div>
  );
}

function MemoryList({ status }: { status: string }) {
  const [rows, setRows] = useState<MemRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [evidence, setEvidence] = useState<
    Array<{
      conv_key: string;
      msg_seq: number | null;
      quote: string;
      paper_id?: string | null;
      span_id?: string | null;
      source_kind?: string | null;
      paper_title?: string | null;
    }>
  >([]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await api.get(`/api/memstore?status=${encodeURIComponent(status)}&limit=200`);
      const j = await r.json();
      if (r.ok) setRows((j.memories as MemRow[]) ?? []);
    } catch {
      /* ignore */
    } finally {
      setLoading(false);
    }
  }, [status]);

  useEffect(() => {
    void load();
    const onRefresh = () => void load();
    window.addEventListener('clab:memstore-refreshed', onRefresh);
    return () => window.removeEventListener('clab:memstore-refreshed', onRefresh);
  }, [load]);

  const act = async (id: string, action: 'approve' | 'reject' | 'invalidate') => {
    await api.post(`/api/memstore/${encodeURIComponent(id)}/${action}`, {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ by: 'user' }),
    });
    void load();
    window.dispatchEvent(new CustomEvent('clab:memstore-refreshed'));
  };

  const showEvidence = async (id: string) => {
    if (expanded === id) {
      setExpanded(null);
      return;
    }
    setExpanded(id);
    setEvidence([]);
    try {
      const r = await api.get(`/api/memstore/${encodeURIComponent(id)}/evidence`);
      const j = await r.json();
      if (r.ok) setEvidence(j.evidence ?? []);
    } catch {
      /* ignore */
    }
  };

  if (loading) {
    return <div className="py-8 text-center text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>载入中…</div>;
  }
  if (rows.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 py-10 text-center">
        <p className="text-body-lg" style={{ color: 'var(--td-text-color-secondary)' }}>
          {status === 'candidate' ? '候选收件箱是空的' : status === 'active' ? '还没有已激活的记忆' : '没有记录'}
        </p>
        <p className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
          点右上角「运行反思」，从会话账本提炼候选断言
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      {rows.map(m => (
        <div key={m.id} className="rounded-lg px-3 py-2" style={{ backgroundColor: 'var(--tc-surface-chrome)' }}>
          <div className="flex items-center gap-1.5">
            <span
              className="rounded px-1.5 py-0.5 text-[10px]"
              style={{ backgroundColor: 'var(--tc-surface-content)', color: 'var(--td-text-color-secondary)' }}
            >
              {TYPE_LABEL[m.type] ?? m.type}
            </span>
            <span className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
              {m.scope}
              {m.scope_key ? ` · ${baseName(m.scope_key) || m.scope_key}` : ''} · 置信 {m.confidence.toFixed(2)}
            </span>
            <span className="ml-auto text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
              {new Date(m.recorded_at).toLocaleDateString()}
            </span>
          </div>
          <div className="mt-1 text-sm leading-relaxed" style={{ color: 'var(--td-text-color-primary)' }}>
            {m.claim}
          </div>
          <div className="mt-1.5 flex items-center gap-2">
            {status === 'candidate' && (
              <>
                <button
                  type="button"
                  onClick={() => void act(m.id, 'approve')}
                  className="flex items-center gap-1 rounded px-2 py-0.5 text-caption"
                  style={{ backgroundColor: 'var(--td-brand-color)', color: '#fff' }}
                >
                  <Check className="h-3 w-3" /> 批准
                </button>
                <button
                  type="button"
                  onClick={() => void act(m.id, 'reject')}
                  className="flex items-center gap-1 rounded px-2 py-0.5 text-caption"
                  style={{ backgroundColor: 'var(--tc-surface-content)', color: 'var(--td-text-color-secondary)' }}
                >
                  <X className="h-3 w-3" /> 拒绝
                </button>
              </>
            )}
            {status === 'active' && (
              <button
                type="button"
                onClick={() => void act(m.id, 'invalidate')}
                className="flex items-center gap-1 rounded px-2 py-0.5 text-caption"
                style={{ backgroundColor: 'var(--tc-surface-content)', color: 'var(--td-text-color-secondary)' }}
                title="这条断言不再成立（保留历史，valid_to=now）"
              >
                <X className="h-3 w-3" /> 失效
              </button>
            )}
            <button
              type="button"
              onClick={() => void showEvidence(m.id)}
              className="text-caption"
              style={{ color: 'var(--td-text-color-secondary)' }}
            >
              {expanded === m.id ? '收起证据' : '查看证据'}
            </button>
          </div>
          {expanded === m.id && (
            <div className="mt-1.5 flex flex-col gap-1">
              {evidence.length === 0 ? (
                <span className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>（无证据）</span>
              ) : (
                evidence.map((e, i) => (
                  <div
                    key={i}
                    className="rounded px-2 py-1 text-caption"
                    style={{ backgroundColor: 'var(--tc-surface-content)', color: 'var(--td-text-color-secondary)' }}
                  >
                    <span style={{ color: 'var(--td-text-color-placeholder)' }}>
                      {e.paper_title
                        ? `论文《${e.paper_title}》`
                        : e.source_kind === 'paper'
                          ? `论文 ${e.paper_id ?? ''}`
                          : e.conv_key}
                      {e.msg_seq != null ? ` #${e.msg_seq}` : ''}：
                    </span>
                    {e.quote}
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

function ConflictList() {
  const [rows, setRows] = useState<ConflictRow[]>([]);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await api.get('/api/memstore/conflicts');
      const j = await r.json();
      if (r.ok) setRows((j.conflicts as ConflictRow[]) ?? []);
    } catch {
      /* ignore */
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const resolve = async (id: string, keep: 'a' | 'b' | 'both') => {
    await api.post(`/api/memstore/conflicts/${encodeURIComponent(id)}/resolve`, {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keep }),
    });
    void load();
    window.dispatchEvent(new CustomEvent('clab:memstore-refreshed'));
  };

  if (loading) {
    return <div className="py-8 text-center text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>载入中…</div>;
  }
  if (rows.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 py-10 text-center">
        <CheckCircle2 className="h-8 w-8" style={{ color: 'var(--td-text-color-placeholder)' }} />
        <p className="text-body-lg" style={{ color: 'var(--td-text-color-secondary)' }}>
          没有待裁决的冲突
        </p>
        <p className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
          新断言与旧记忆矛盾时会出现在这里
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      {rows.map(c => (
        <div key={c.id} className="rounded-lg p-3" style={{ backgroundColor: 'var(--tc-surface-chrome)' }}>
          <div className="mb-2 flex items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5" style={{ color: 'var(--td-color-warning, #e6a23c)' }} />
            <span className="text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
              两条断言互相矛盾 —— 选择保留哪一条
            </span>
          </div>
          <div className="flex flex-col gap-2">
            <button
              type="button"
              onClick={() => void resolve(c.id, 'a')}
              className="rounded-lg px-3 py-2 text-left transition-colors hover:bg-[var(--tc-hover-chrome)]"
              style={{ backgroundColor: 'var(--tc-surface-content)' }}
            >
              <div className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>A（较早）</div>
              <div className="text-sm" style={{ color: 'var(--td-text-color-primary)' }}>{c.a?.claim ?? '（缺失）'}</div>
            </button>
            <button
              type="button"
              onClick={() => void resolve(c.id, 'b')}
              className="rounded-lg px-3 py-2 text-left transition-colors hover:bg-[var(--tc-hover-chrome)]"
              style={{ backgroundColor: 'var(--tc-surface-content)' }}
            >
              <div className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>B（较新）</div>
              <div className="text-sm" style={{ color: 'var(--td-text-color-primary)' }}>{c.b?.claim ?? '（缺失）'}</div>
            </button>
          </div>
          <div className="mt-2">
            <button
              type="button"
              onClick={() => void resolve(c.id, 'both')}
              className="text-caption"
              style={{ color: 'var(--td-text-color-secondary)' }}
            >
              两者都成立（作用域不同）→ 都保留
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}

function ChatmemView({ payload }: { payload: ChatmemPayload | null }) {
  if (!payload) {
    return <div className="py-6 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>（空）</div>;
  }
  const memories = (payload.approved_memories ?? []).map(m => m.title || m.text || m.memory || '').filter(Boolean);
  const gotchas = (payload.priority_gotchas ?? [])
    .map(g => (typeof g === 'string' ? g : g.text || g.title || ''))
    .filter(Boolean);
  const history = payload.relevant_history ?? [];
  const counts = payload.repo_diagnostics?.conversation_counts_by_agent ?? [];
  return (
    <div className="flex flex-col gap-4">
      {counts.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {counts.map(c => (
            <span
              key={c.source_agent}
              className="rounded-full px-2 py-0.5 text-caption"
              style={{ backgroundColor: 'var(--tc-surface-chrome)', color: 'var(--td-text-color-secondary)' }}
            >
              {c.source_agent} · {c.conversation_count}
            </span>
          ))}
        </div>
      )}
      {memories.length > 0 && (
        <Section title="已确认记忆">
          <ul className="list-disc pl-5">
            {memories.map((m, i) => (
              <li key={i} className="text-sm leading-relaxed" style={{ color: 'var(--td-text-color-primary)' }}>
                {m}
              </li>
            ))}
          </ul>
        </Section>
      )}
      {gotchas.length > 0 && (
        <Section title="注意事项">
          <ul className="list-disc pl-5">
            {gotchas.map((g, i) => (
              <li key={i} className="text-sm leading-relaxed" style={{ color: 'var(--td-text-color-primary)' }}>
                {g}
              </li>
            ))}
          </ul>
        </Section>
      )}
      {payload.recent_handoff?.summary && (
        <Section title="最近交接">
          <pre className="whitespace-pre-wrap break-words text-sm leading-relaxed" style={{ color: 'var(--td-text-color-primary)' }}>
            {payload.recent_handoff.summary}
          </pre>
        </Section>
      )}
      <Section title={`相关历史会话（${history.length}）`}>
        {history.length === 0 ? (
          <div className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
            暂无
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {history.map((h, i) => (
              <div key={i} className="rounded-lg px-3 py-2" style={{ backgroundColor: 'var(--tc-surface-chrome)' }}>
                <div className="flex items-center gap-2 text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
                  <span>{h.source_agent ?? 'agent'}</span>
                  {h.updated_at && <span>{String(h.updated_at).slice(0, 10)}</span>}
                </div>
                <div className="mt-0.5 text-sm font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
                  {h.title || '（无标题）'}
                </div>
                {(h.summary || h.snippet) && (
                  <div className="mt-0.5 text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
                    {h.summary || h.snippet}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </Section>
    </div>
  );
}

function OwnView({ selection, own }: { selection: string; own: OwnMemory | null }) {
  if (!own) return null;
  if (selection === 'skills') {
    const skills = own.skills ?? [];
    if (skills.length === 0) {
      return <div className="py-6 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>还没有技能</div>;
    }
    return (
      <div className="flex flex-col gap-2">
        {skills.map(s => (
          <div key={s.name} className="rounded-lg px-3 py-2" style={{ backgroundColor: 'var(--tc-surface-chrome)' }}>
            <div className="flex items-center justify-between">
              <span className="text-sm font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
                {s.title || s.name}
              </span>
              {s.tokens ? (
                <span className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                  ~{s.tokens} tokens
                </span>
              ) : null}
            </div>
            <div className="mt-0.5 text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
              {s.name}
            </div>
          </div>
        ))}
      </div>
    );
  }
  const text = selection === 'core' ? own.core : own.user;
  return (
    <pre className="whitespace-pre-wrap break-words text-sm leading-relaxed" style={{ color: 'var(--td-text-color-primary)' }}>
      {text && text.trim() ? text : '（空）'}
    </pre>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <div className="mb-1.5 text-caption font-medium uppercase tracking-wide" style={{ color: 'var(--td-text-color-placeholder)' }}>
        {title}
      </div>
      {children}
    </div>
  );
}
