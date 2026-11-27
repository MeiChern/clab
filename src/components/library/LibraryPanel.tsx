/**
 * 会话中心（Clab v1）。
 *
 * 左栏：搜索 + 来源过滤 + 会话列表；右栏：选中会话的全文阅读。
 *
 * 数据来自两处：
 *   • 本应用 chat.db —— **实时**会话，可重命名/置顶/删除/导出/回到聊天；
 *   • library.db —— ZCode / ChatMem 导入的历史，以及旧数据目录留下的“本应用·旧”副本。
 * 列表把两者合并成一份，并去掉 library 里与实时会话重复的 own 镜像。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  Download,
  ExternalLink,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Pin,
  RefreshCw,
  Search,
  Settings2,
  Trash2,
  Wrench,
} from 'lucide-react';
import { api } from '../../api';
import { AnswerMarkdown } from '../AnswerMarkdown';
import { AgentAvatar } from '../AgentAvatar';
import { UserAvatar } from '../UserAvatar';
import { useUserProfile } from '../../userProfile';
import { exportSessionToMarkdown } from '../../utils/exportSession';
import { RagSettingsDialog } from './RagSettingsDialog';

interface ConversationRow {
  conv_key: string;
  source: string;
  source_id: string;
  title: string | null;
  project_dir: string | null;
  agent: string | null;
  message_count: number;
  created_at: number | null;
  updated_at: number | null;
}

/** `/api/sessions` 的原始行（只挑列表/操作需要的字段） */
interface AppSessionRow {
  id: string;
  title: string;
  model: string;
  agent_id: string | null;
  kind: string;
  agent_ids: string | null;
  cwd: string | null;
  pinned: number | boolean;
  created_at: string;
  updated_at: string;
  messageCount?: number;
}

/** 列表里的统一行：本应用实时会话 + 外部历史 + 旧副本 */
interface UnifiedRow {
  key: string;
  source: 'app' | 'zcode' | 'chatmem' | 'own';
  title: string | null;
  project_dir: string | null;
  agent: string | null;
  message_count: number;
  updated_at: number | null;
  pinned: boolean;
  kind: 'direct' | 'group';
  /** true = 来自 chat.db，可管理；false = 导入副本，只读 */
  live: boolean;
}

interface Stats {
  total: number;
  bySource: Array<{ source: string; count: number }>;
  projects: Array<{ project_dir: string; count: number }>;
  papers?: number;
  spans?: number;
  lastImport: { startedAt?: string; elapsedMs?: number } | null;
}

type Hit = {
  conv_key: string;
  title: string | null;
  source: string;
  project_dir: string | null;
  agent: string | null;
  updated_at: number | null;
  snippet: string;
};

interface PaperHit {
  paper_id: string;
  title: string | null;
  doi: string | null;
  year: number | null;
  span_count: number;
  reference_count?: number;
  citation_count?: number;
  source_kind?: string | null;
  snippet: string;
}

interface EvidenceHitRow {
  span_id: string;
  paper_id: string;
  paper_title: string | null;
  year: number | null;
  doi: string | null;
  section: string | null;
  section_kind: string | null;
  anchor: string | null;
  text: string;
  snippet: string;
  score: number;
  vector_similarity: number | null;
  lexical_rank: number | null;
  vector_rank: number | null;
  rerank_score: number | null;
  reasons: string[];
  citations?: EvidenceCitationRow[];
}

interface EvidenceCitationRef {
  ref_key: string;
  raw: string;
  year: number | null;
  doi: string | null;
  match_status: 'confirmed' | 'ambiguous' | 'unmatched';
  matched_paper_id: string | null;
}

interface EvidenceCitationRow {
  citation_id: string;
  marker: string;
  char_start: number | null;
  char_end: number | null;
  block_id: string | null;
  references: EvidenceCitationRef[];
}

interface EvidenceSearchPayload {
  query: string;
  revision: number;
  route:
    | 'semantic'
    | 'multi'
    | 'exact-doi'
    | 'exact-title'
    | 'exact-span'
    | 'legal-citation';
  retrieval: 'bm25' | 'hybrid';
  candidates: number;
  vectorCandidates: number;
  vectorProvider: string;
  vectorSource: 'local-ngram' | 'remote' | 'snapshot';
  rerank: 'feature' | 'cross-encoder';
  rerankModel: string | null;
  subqueries: string[];
  vectorsBackfilled: number;
  backfillMs: number;
  latencyMs: number;
  exactPaper: {
    paper_id: string;
    title: string | null;
    year: number | null;
    doi: string | null;
    span_count: number;
  } | null;
  warning: string | null;
  hits: EvidenceHitRow[];
}

const EVIDENCE_ROUTE_LABEL: Record<EvidenceSearchPayload['route'], string> = {
  semantic: '语义检索',
  multi: '多子查询',
  'exact-doi': '精确 DOI',
  'exact-title': '精确标题',
  'exact-span': '精确句子',
  'legal-citation': '法规条号',
};

interface KnowledgeGatewayHit {
  source: 'paper' | 'session' | 'memory';
  id: string;
  title: string | null;
  text: string;
  snippet: string;
  citation: string;
  score: number | null;
  metadata: Record<string, unknown>;
}

interface KnowledgeGatewayResult {
  query: string;
  scope: string;
  revision: number;
  generatedAt: string;
  timings: { paperMs: number; sessionMs: number; memoryMs: number; totalMs: number };
  counts: { paper: number; session: number; memory: number; total: number };
  warnings: string[];
  hits: KnowledgeGatewayHit[];
}

interface RevisionMetaView {
  revision: number;
  createdAt: string;
  papers: number;
  spans: number;
  bytes: number;
  current: boolean;
}

const GATEWAY_SOURCE_LABEL: Record<KnowledgeGatewayHit['source'], string> = {
  paper: '论文',
  session: '会话',
  memory: '记忆',
};

const SOURCE_LABEL: Record<string, string> = {
  app: '本应用',
  own: '本应用·旧',
  zcode: 'ZCode',
  chatmem: 'ChatMem',
};

/** 注册表还没加载完时的兜底名字（只用于历史视图的头像与作者名） */
const AGENT_NAME_FALLBACK: Record<string, string> = {
  zcode: 'ZCode',
  workbuddy: 'WorkBuddy',
  opencode: 'OpenCode',
  qwen: 'Qwen Code',
  doubao: '豆包',
  antigravity: 'Antigravity',
  'deepseek-harness': 'DeepSeek Harness',
  claude: 'Claude Code',
  codex: 'Codex',
  gemini: 'Gemini CLI',
  cursor: 'Cursor',
  qoder: 'Qoder',
};

interface AgentMeta {
  name: string;
  icon?: string;
  color?: string;
  logoUrl?: string;
}

interface LibraryMessageSeg {
  kind: 'text' | 'reasoning' | 'tool' | 'error';
  text?: string;
  name?: string;
  input?: unknown;
  output?: string;
  status?: string;
  title?: string;
}

/** `/api/sessions/:id` 返回的 blocks（已解析成数组）→ 历史视图段落 */
function segmentsFromBlocks(raw: unknown): LibraryMessageSeg[] | null {
  if (!Array.isArray(raw)) return null;
  const segs: LibraryMessageSeg[] = [];
  for (const item of raw as Array<Record<string, unknown>>) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'text' && typeof item.text === 'string') {
      segs.push({ kind: 'text', text: item.text });
    } else if (item.type === 'thinking' && typeof item.text === 'string') {
      segs.push({ kind: 'reasoning', text: item.text });
    } else if (item.type === 'tool') {
      segs.push({
        kind: 'tool',
        name: typeof item.name === 'string' ? item.name : 'tool',
        input: item.input,
        output: typeof item.output === 'string' ? item.output.slice(0, 4000) : undefined,
        status: typeof item.status === 'string' ? item.status : undefined,
      });
    } else if (item.type === 'error' && typeof item.message === 'string') {
      segs.push({ kind: 'error', text: item.message });
    }
  }
  return segs.length ? segs : null;
}

function fmtMsgTime(ts: number | null | undefined): string {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  return sameDay
    ? d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });
}

/** 导航条预览：把 markdown 压成一行可读文本（ZCode 预览卡也不展示原始语法） */
function previewText(s: string, max: number): string {
  return s
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*|__/g, '')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s*\|?[\s:|-]{3,}\|?\s*$/gm, ' ')
    .replace(/\|/g, ' ')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function toolInputSummary(seg: LibraryMessageSeg): string {
  const input = seg.input as Record<string, unknown> | undefined;
  if (input && typeof input === 'object') {
    const cmd = input.command;
    if (typeof cmd === 'string' && cmd.trim()) return cmd;
    const fp = input.file_path ?? input.path ?? input.filePath;
    if (typeof fp === 'string' && fp.trim()) return fp;
  }
  if (seg.title) return seg.title;
  try {
    const s = JSON.stringify(input ?? '');
    return s && s !== '""' ? s : '';
  } catch {
    return '';
  }
}

const TOOL_STATUS_LABEL: Record<string, string> = {
  pending: '等待',
  running: '运行中',
  completed: '完成',
  failed: '失败',
  error: '失败',
  cancelled: '已取消',
  interrupted: '结果未回传',
};

function fmtTime(msVal: number | null): string {
  if (!msVal) return '';
  const d = new Date(msVal);
  const now = Date.now();
  const diff = now - msVal;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  const y = d.getFullYear();
  const m = `${d.getMonth() + 1}`.padStart(2, '0');
  const day = `${d.getDate()}`.padStart(2, '0');
  return y === new Date().getFullYear() ? `${m}-${day}` : `${y}-${m}-${day}`;
}

function baseName(p: string | null): string {
  if (!p) return '';
  const parts = p.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

function SourceChip({ source }: { source: UnifiedRow['source'] }) {
  const label =
    source === 'app' ? '本应用' : source === 'own' ? '本应用·旧' : SOURCE_LABEL[source] ?? source;
  return (
    <span
      className="shrink-0 rounded px-1.5 py-0.5 text-[10px]"
      style={{
        backgroundColor: 'var(--tc-surface-content)',
        color: 'var(--td-text-color-secondary)',
      }}
    >
      {label}
    </span>
  );
}

function MenuItem({
  icon: Icon,
  label,
  onClick,
  danger = false,
}: {
  icon: typeof Pin;
  label: string;
  onClick: () => void;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-caption transition-colors hover:bg-[var(--tc-hover-chrome)]"
      style={{ color: danger ? 'var(--td-color-error)' : 'var(--td-text-color-primary)' }}
    >
      <Icon className="h-3.5 w-3.5 shrink-0" />
      <span className="truncate">{label}</span>
    </button>
  );
}

function SessionRow({
  row,
  selected,
  menuOpen,
  busy,
  onSelect,
  onToggleMenu,
  onOpenChat,
  onRename,
  onDelete,
  onTogglePin,
  onExport,
}: {
  row: UnifiedRow;
  selected: boolean;
  menuOpen: boolean;
  busy: boolean;
  onSelect: () => void;
  onToggleMenu: () => void;
  onOpenChat?: () => void;
  onRename: () => void;
  onDelete: () => void;
  onTogglePin: () => void;
  onExport: () => void;
}) {
  return (
    <div className="group relative mb-1">
      <button
        type="button"
        onClick={onSelect}
        className="w-full rounded-lg px-2 py-2 text-left transition-colors hover:bg-[var(--tc-hover-chrome)]"
        style={{ backgroundColor: selected ? 'var(--tc-fill-selected)' : 'transparent' }}
      >
        <div className="flex items-center gap-1.5 pr-6">
          <SourceChip source={row.source} />
          {row.kind === 'group' && (
            <span
              className="shrink-0 rounded px-1 py-0.5 text-[10px]"
              style={{ color: 'var(--td-text-color-placeholder)', border: '1px solid var(--tc-divider)' }}
            >
              群
            </span>
          )}
          <span
            className="min-w-0 flex-1 truncate text-sm"
            style={{ color: 'var(--td-text-color-primary)' }}
          >
            {row.title || '（无标题）'}
          </span>
          <span
            className="shrink-0 text-caption"
            style={{ color: 'var(--td-text-color-placeholder)' }}
          >
            {fmtTime(row.updated_at)}
          </span>
        </div>
        <div
          className="mt-0.5 flex items-center gap-2 text-caption"
          style={{ color: 'var(--td-text-color-secondary)' }}
        >
          {row.agent && <span className="truncate">{AGENT_NAME_FALLBACK[row.agent] ?? row.agent}</span>}
          <span className="truncate">{baseName(row.project_dir) || '未关联项目'}</span>
          <span style={{ color: 'var(--td-text-color-placeholder)' }}>{row.message_count} 条消息</span>
          {row.pinned && (
            <Pin className="h-3 w-3 shrink-0" style={{ color: 'var(--td-text-color-placeholder)' }} />
          )}
        </div>
      </button>

      {row.live && (
        <button
          type="button"
          onClick={e => {
            e.stopPropagation();
            onToggleMenu();
          }}
          disabled={busy}
          title="会话操作"
          aria-label="会话操作"
          className={`absolute right-1 top-1.5 flex h-6 w-6 items-center justify-center rounded-md transition-opacity hover:bg-[var(--tc-hover-chrome)] ${
            menuOpen ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
          }`}
        >
          <MoreHorizontal
            className="h-4 w-4"
            style={{ color: 'var(--td-text-color-secondary)' }}
          />
        </button>
      )}

      {menuOpen && row.live && (
        <div
          className="absolute right-1 top-8 z-30 w-40 rounded-lg border p-1 shadow-xl"
          style={{
            backgroundColor: 'var(--td-bg-color-container)',
            borderColor: 'var(--tc-divider)',
            backdropFilter: 'blur(16px)',
          }}
        >
          <MenuItem
            icon={ExternalLink}
            label="在聊天中打开"
            onClick={() => {
              onOpenChat?.();
            }}
          />
          <MenuItem icon={Pencil} label="重命名" onClick={onRename} />
          <MenuItem
            icon={Pin}
            label={row.pinned ? '取消置顶' : '置顶'}
            onClick={onTogglePin}
          />
          <MenuItem icon={Download} label="导出 Markdown" onClick={onExport} />
          <div className="my-1 h-px" style={{ backgroundColor: 'var(--tc-divider)' }} />
          <MenuItem icon={Trash2} label="删除会话" onClick={onDelete} danger />
        </div>
      )}
    </div>
  );
}

export interface LibraryListProps {
  selectedKey: string | null;
  onSelect: (key: string) => void;
  onOpenChat?: (sessionId: string) => void;
  /** 当前聊天会话 id，查询模式用它对会话知识库做 scope 收口 */
  activeSessionId?: string | null;
  compact?: boolean;
}

export function LibraryListPanel({
  selectedKey,
  onSelect,
  onOpenChat,
  activeSessionId,
  compact = false,
}: LibraryListProps) {
  const [stats, setStats] = useState<Stats | null>(null);
  const [convs, setConvs] = useState<ConversationRow[]>([]);
  const [q, setQ] = useState('');
  const [source, setSource] = useState<string>('');
  const [project, setProject] = useState<string>('');
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [papers, setPapers] = useState<PaperHit[] | null>(null);
  const [evidence, setEvidence] = useState<EvidenceSearchPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** 本应用实时会话（chat.db）——与 library 的 own 镜像合并去重 */
  const [appSessions, setAppSessions] = useState<AppSessionRow[]>([]);
  /** library 里的 own 副本：用来准确计算「实时 + 旧副本」的并集大小 */
  const [ownConvs, setOwnConvs] = useState<ConversationRow[]>([]);
  const [menuKey, setMenuKey] = useState<string | null>(null);
  const [ragOpen, setRagOpen] = useState(false);
  /** 管理台 / 检索台：Agent 只读检索与人的管理动作分开 */
  const [mode, setMode] = useState<'manage' | 'query'>('manage');
  const [knowledge, setKnowledge] = useState<KnowledgeGatewayResult | null>(null);
  const [revisions, setRevisions] = useState<RevisionMetaView[]>([]);
  const [revision, setRevision] = useState<number | null>(null);
  const [querySessionId, setQuerySessionId] = useState<string | null>(activeSessionId ?? null);
  const [renameTarget, setRenameTarget] = useState<UnifiedRow | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<UnifiedRow | null>(null);
  const [actionBusy, setActionBusy] = useState<string | null>(null);

  const loadAppSessions = useCallback(async () => {
    try {
      const r = await api.get('/api/sessions');
      const j = await r.json();
      if (r.ok) setAppSessions(Array.isArray(j.sessions) ? (j.sessions as AppSessionRow[]) : []);
    } catch {
      /* 实时列表失败时仍可看导入历史 */
    }
  }, []);

  const loadOwnConvs = useCallback(async () => {
    try {
      const r = await api.get('/api/library/conversations?source=own&limit=200');
      const j = await r.json();
      if (r.ok) setOwnConvs((j.conversations as ConversationRow[]) ?? []);
    } catch {
      /* 计数失败不影响列表 */
    }
  }, []);

  const loadStats = useCallback(async () => {
    try {
      const r = await api.get('/api/library/stats');
      const j = await r.json();
      if (r.ok) setStats(j as Stats);
    } catch {
      /* 统计失败不影响列表 */
    }
  }, []);

  const loadList = useCallback(
    async (override?: { q?: string; source?: string; project?: string }) => {
      const qq = override?.q ?? q;
      const ss = override?.source ?? source;
      const pp = override?.project ?? project;
      setLoading(true);
      setError(null);
      try {
        if (mode === 'query') {
          if (!qq.trim()) {
            setKnowledge(null);
            setConvs([]);
            setHits(null);
            setPapers(null);
            setEvidence(null);
          } else {
            const r = await api.post('/api/knowledge/query', {
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                query: qq.trim(),
                sessionId: querySessionId ?? undefined,
                scope: 'all',
                limit: 8,
                revision: revision ?? undefined,
              }),
            });
            const j = await r.json();
            if (!r.ok) throw new Error(j?.error || `知识查询失败（${r.status}）`);
            setKnowledge(j as KnowledgeGatewayResult);
            setConvs([]);
            setHits(null);
            setPapers(null);
            setEvidence(null);
          }
          return;
        }
        if (ss === 'app') {
          // 本应用实时会话来自 /api/sessions，不需要读 library
          setConvs([]);
          setHits(null);
          setPapers(null);
          setEvidence(null);
        } else if (ss === 'papers') {
          const params = new URLSearchParams();
          if (qq.trim()) params.set('q', qq.trim());
          params.set('limit', '100');
          const r = await api.get(`/api/library/papers?${params.toString()}`);
          const j = await r.json();
          if (!r.ok) throw new Error(j?.error || `读取论文失败（${r.status}）`);
          setPapers((j.papers as PaperHit[]) ?? []);
          setHits(null);
          setConvs([]);
          setEvidence(null);
        } else if (ss === 'evidence') {
          if (!qq.trim()) {
            setEvidence(null);
            setPapers(null);
            setHits(null);
            setConvs([]);
          } else {
            const r = await api.post('/api/library/evidence/search', {
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ q: qq.trim(), limit: 20 }),
            });
            const j = await r.json();
            if (!r.ok) throw new Error(j?.error || `证据检索失败（${r.status}）`);
            setEvidence(j as EvidenceSearchPayload);
            setPapers(null);
            setHits(null);
            setConvs([]);
          }
        } else if (qq.trim()) {
          const r = await api.get(`/api/library/search?q=${encodeURIComponent(qq.trim())}&limit=50`);
          const j = await r.json();
          if (!r.ok) throw new Error(j?.error || `搜索失败（${r.status}）`);
          setHits((j.hits as Hit[]) ?? []);
          setConvs([]);
          setPapers(null);
          setEvidence(null);
        } else {
          const params = new URLSearchParams();
          if (ss) params.set('source', ss);
          if (pp) params.set('project', pp);
          params.set('limit', '100');
          const r = await api.get(`/api/library/conversations?${params.toString()}`);
          const j = await r.json();
          if (!r.ok) throw new Error(j?.error || `读取会话失败（${r.status}）`);
          setConvs((j.conversations as ConversationRow[]) ?? []);
          setHits(null);
          setPapers(null);
          setEvidence(null);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [q, source, project, mode, revision, querySessionId]
  );

  useEffect(() => {
    void loadStats();
    void loadAppSessions();
    void loadOwnConvs();
    void loadList();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (mode !== 'query') return;
    let cancelled = false;
    (async () => {
      try {
        const r = await api.get('/api/knowledge/revisions');
        const j = await r.json();
        if (!cancelled && r.ok) setRevisions((j.revisions as RevisionMetaView[]) ?? []);
      } catch {
        /* 快照列表失败不阻塞查询 */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [mode]);

  useEffect(() => {
    if (activeSessionId) setQuerySessionId(activeSessionId);
  }, [activeSessionId]);

  // 搜索输入做 300ms 防抖
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      void loadList();
    }, 300);
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, source, project, mode, revision, querySessionId]);

  const handleSync = useCallback(async () => {
    setSyncing(true);
    setError(null);
    try {
      const r = await api.post('/api/library/sync');
      const j = await r.json();
      if (!r.ok) throw new Error(j?.error || `导入失败（${r.status}）`);
      await loadStats();
      await loadAppSessions();
      await loadOwnConvs();
      await loadList();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSyncing(false);
    }
  }, [loadStats, loadList]);

  const patchAppSession = useCallback(
    async (sessionId: string, body: Record<string, unknown>) => {
      const r = await api.patch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new Error(j?.error || `更新失败（${r.status}）`);
      await loadAppSessions();
    },
    [loadAppSessions]
  );

  const handleTogglePin = async (row: UnifiedRow) => {
    if (!row.live) return;
    setActionBusy(row.key);
    setMenuKey(null);
    try {
      await patchAppSession(row.key.slice(4), { pinned: !row.pinned });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(null);
    }
  };

  const submitRename = async () => {
    if (!renameTarget) return;
    const title = renameValue.trim();
    if (!title) return;
    setActionBusy(renameTarget.key);
    try {
      await patchAppSession(renameTarget.key.slice(4), { title });
      window.dispatchEvent(
        new CustomEvent('clab:session-renamed', {
          detail: { sessionId: renameTarget.key.slice(4), title },
        })
      );
      setRenameTarget(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(null);
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    setActionBusy(deleteTarget.key);
    try {
      const r = await api.delete(`/api/sessions/${encodeURIComponent(deleteTarget.key.slice(4))}`);
      if (!r.ok) {
        const j = await r.json().catch(() => null);
        throw new Error(j?.error || `删除失败（${r.status}）`);
      }
      await loadAppSessions();
      if (selectedKey === deleteTarget.key) onSelect('');
      setDeleteTarget(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(null);
    }
  };

  const handleExport = async (row: UnifiedRow) => {
    setMenuKey(null);
    try {
      await exportSessionToMarkdown(row.key.slice(4), id => AGENT_NAME_FALLBACK[id] ?? id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };


  const total = stats?.total ?? 0;
  const sources = stats?.bySource ?? [];
  const projects = stats?.projects ?? [];

  const liveIds = useMemo(() => new Set(appSessions.map(s => s.id)), [appSessions]);
  /** library 里与实时会话重复的 own 镜像：不再展示，避免「同一条会话出现两遍」 */
  const visibleConvs = useMemo(
    () => convs.filter(c => !(c.source === 'own' && liveIds.has(c.source_id))),
    [convs, liveIds]
  );
  const visibleHits = useMemo(
    () =>
      (hits ?? []).filter(h => {
        if (h.source !== 'own') return true;
        const id = h.conv_key.startsWith('own:') ? h.conv_key.slice(4) : '';
        return !liveIds.has(id);
      }),
    [hits, liveIds]
  );

  const appRows = useMemo<UnifiedRow[]>(
    () =>
      appSessions.map(s => ({
        key: `app:${s.id}`,
        source: 'app',
        title: s.title,
        project_dir: s.cwd,
        agent: s.agent_id,
        message_count: s.messageCount ?? 0,
        updated_at: Date.parse(s.updated_at) || null,
        pinned: s.pinned === 1 || s.pinned === true,
        kind: s.kind === 'group' ? 'group' : 'direct',
        live: true,
      })),
    [appSessions]
  );
  const convRows = useMemo<UnifiedRow[]>(
    () =>
      visibleConvs.map(c => ({
        key: c.conv_key,
        source:
          c.source === 'own' ? 'own' : c.source === 'chatmem' ? 'chatmem' : 'zcode',
        title: c.title,
        project_dir: c.project_dir,
        agent: c.agent,
        message_count: c.message_count,
        updated_at: c.updated_at,
        pinned: false,
        kind: 'direct',
        live: false,
      })),
    [visibleConvs]
  );
  const rows = useMemo(() => {
    const showApp = source === '' || source === 'app';
    const needle = q.trim().toLowerCase();
    const filteredApp = appRows.filter(r => {
      if (project && r.project_dir !== project) return false;
      if (source === 'app' && needle) {
        return (
          (r.title ?? '').toLowerCase().includes(needle) ||
          (r.project_dir ?? '').toLowerCase().includes(needle)
        );
      }
      return true;
    });
    const merged = [...(showApp ? filteredApp : []), ...convRows];
    return merged.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return (b.updated_at ?? 0) - (a.updated_at ?? 0);
    });
  }, [appRows, convRows, source, project, q]);

  /** 项目下拉：library 的项目 + 本应用会话的 cwd，避免「本应用的项目选不到」 */
  const projectOptions = useMemo(() => {
    const map = new Map<string, number>();
    for (const p of projects) map.set(p.project_dir, p.count);
    for (const s of appSessions) {
      if (!s.cwd) continue;
      map.set(s.cwd, (map.get(s.cwd) ?? 0) + 1);
    }
    return [...map.entries()]
      .map(([project_dir, count]) => ({ project_dir, count }))
      .sort((a, b) => b.count - a.count);
  }, [projects, appSessions]);

  const externalTotal = sources
    .filter(s => s.source !== 'own')
    .reduce((sum, s) => sum + s.count, 0);
  /** 只读旧副本：own 里没有对应实时会话的那部分 */
  const legacyOwnCount = useMemo(
    () => ownConvs.filter(c => !liveIds.has(c.source_id)).length,
    [ownConvs, liveIds]
  );
  const mergedTotal = appSessions.length + legacyOwnCount + externalTotal;
  const appMatches = useMemo(() => {
    const needle = q.trim().toLowerCase();
    if (!needle) return [];
    return appRows.filter(
      r =>
        (r.title ?? '').toLowerCase().includes(needle) ||
        (r.project_dir ?? '').toLowerCase().includes(needle)
    );
  }, [appRows, q]);

  /** 来源 chips：本应用实时 + 外部导入；own 镜像已去重，不再单列 */
  const sourceChips = useMemo(() => {
    const chips: Array<{ key: string; label: string; count: number }> = [
      { key: '', label: '全部', count: mergedTotal },
      { key: 'app', label: '本应用', count: appSessions.length },
    ];
    if (legacyOwnCount > 0) {
      chips.push({ key: 'own', label: '本应用·旧', count: legacyOwnCount });
    }
    for (const s of sources) {
      if (s.source === 'own') continue;
      chips.push({
        key: s.source,
        label: SOURCE_LABEL[s.source] ?? s.source,
        count: s.count,
      });
    }
    if ((stats?.papers ?? 0) > 0) {
      chips.push({ key: 'papers', label: '论文', count: stats?.papers ?? 0 });
    }
    if ((stats?.spans ?? 0) > 0) {
      chips.push({ key: 'evidence', label: '证据', count: stats?.spans ?? 0 });
    }
    return chips;
  }, [appSessions.length, legacyOwnCount, mergedTotal, sources, stats?.papers, stats?.spans]);


  return (
    <div
      className={`flex h-full min-h-0 flex-col ${compact ? 'w-full' : 'shrink-0'}`}
      style={{
        backgroundColor: 'var(--tc-surface-chrome)',
        borderRadius: 'var(--tc-column-radius)',
        width: compact ? undefined : 'var(--tc-sidebar-width)',
      }}
      data-library-panel
    >
      <div className="flex items-center justify-between gap-2 px-3 pt-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="tc-eyebrow">CLAB / SESSION CENTER</span>
          <div className="flex min-w-0 items-center gap-2">
            <BookOpen className="h-4 w-4 shrink-0" style={{ color: 'var(--td-text-color-secondary)' }} />
            <span
              className="shrink-0 whitespace-nowrap text-body-lg font-medium"
              style={{ color: 'var(--td-text-color-primary)' }}
            >
              会话中心
            </span>
            <span
              className="min-w-0 truncate text-caption"
              style={{ color: 'var(--td-text-color-placeholder)' }}
              title={mergedTotal > 0 ? `${mergedTotal} 个会话 · ${appSessions.length} 可管理` : undefined}
            >
              {mergedTotal > 0 ? `${mergedTotal} 个会话 · ${appSessions.length} 可管理` : ''}
            </span>
          </div>
        </div>
        {mode === 'manage' && (
          <>
            <button
              type="button"
              onClick={() => setRagOpen(true)}
              title="神经检索模型设置（embedding / cross-encoder）"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg hover:bg-[var(--tc-hover-chrome)]"
            >
              <Settings2 className="h-4 w-4" style={{ color: 'var(--td-text-color-secondary)' }} />
            </button>
            <button
              type="button"
              onClick={() => void handleSync()}
              disabled={syncing}
              title="从 ZCode / ChatMem / 本应用重新导入历史"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg hover:bg-[var(--tc-hover-chrome)] disabled:opacity-50"
            >
              <RefreshCw className={`h-4 w-4 ${syncing ? 'animate-spin' : ''}`} style={{ color: 'var(--td-text-color-secondary)' }} />
            </button>
          </>
        )}
      </div>

      <div className="flex gap-1 px-3 pt-2" data-library-mode>
        {(['manage', 'query'] as const).map(key => (
          <button
            key={key}
            type="button"
            onClick={() => setMode(key)}
            className="rounded-full px-2.5 py-1 text-caption"
            style={{
              backgroundColor: mode === key ? 'var(--tc-fill-selected)' : 'transparent',
              color: mode === key ? 'var(--td-text-color-primary)' : 'var(--td-text-color-secondary)',
              border: `1px solid ${mode === key ? 'transparent' : 'var(--tc-divider)'}`,
            }}
          >
            {key === 'manage' ? '管理' : '检索'}
          </button>
        ))}
      </div>

      {mode === 'query' && appSessions.length > 0 && (
        <div className="px-3 pt-2">
          <select
            value={querySessionId ?? ''}
            onChange={e => setQuerySessionId(e.target.value || null)}
            className="h-8 w-full rounded-lg px-2 text-caption outline-none"
            style={{
              backgroundColor: 'var(--tc-surface-content)',
              color: 'var(--td-text-color-secondary)',
              border: '1px solid var(--tc-divider)',
            }}
            title="会话历史来源：选择一个聊天会话，按它的工作区检索知识库"
          >
            <option value="">会话来源：不检索</option>
            {appSessions.slice(0, 20).map(s => (
              <option key={s.id} value={s.id}>
                {(s.title || s.id).slice(0, 80)}
              </option>
            ))}
          </select>
        </div>
      )}

      <div className="px-3 pt-2">
        <div
          className="flex items-center gap-2 rounded-lg px-2"
          style={{ backgroundColor: 'var(--tc-surface-content)' }}
        >
          <Search className="h-4 w-4 shrink-0" style={{ color: 'var(--td-text-color-placeholder)' }} />
          <input
            value={q}
            onChange={e => setQ(e.target.value)}
            placeholder={
              mode === 'query'
                ? '问知识库：论文 / 会话 / 记忆…'
                : source === 'evidence'
                  ? '问一个问题，检索句子级证据…'
                  : source === 'papers'
                    ? '搜索论文标题…'
                    : '搜索所有历史对话…'
            }
            className="h-9 w-full bg-transparent text-sm outline-none"
            style={{ color: 'var(--td-text-color-primary)' }}
          />
        </div>
      </div>

      {mode === 'manage' && (
        <>
          <div className="flex flex-wrap gap-1.5 px-3 pt-2">
        {sourceChips.slice(0, 7).map(chip => {
          const active = source === chip.key;
          return (
            <button
              key={chip.key || 'all'}
              type="button"
              onClick={() => {
                setSource(chip.key);
                setProject('');
              }}
              className="rounded-full px-2.5 py-1 text-caption"
              style={{
                backgroundColor: active ? 'var(--tc-fill-selected)' : 'transparent',
                color: active ? 'var(--td-text-color-primary)' : 'var(--td-text-color-secondary)',
                border: `1px solid ${active ? 'transparent' : 'var(--tc-divider)'}`,
              }}
            >
              {chip.label}
              {chip.key !== '' && (
                <span style={{ color: 'var(--td-text-color-placeholder)' }}> {chip.count}</span>
              )}
            </button>
          );
        })}
      </div>

      {projectOptions.length > 1 && (
        <div className="px-3 pt-2">
          <select
            value={project}
            onChange={e => setProject(e.target.value)}
            className="h-8 w-full rounded-lg px-2 text-caption outline-none"
            style={{
              backgroundColor: 'var(--tc-surface-content)',
              color: 'var(--td-text-color-secondary)',
              border: '1px solid var(--tc-divider)',
            }}
          >
            <option value="">所有项目</option>
            {projectOptions.map(p => (
              <option key={p.project_dir} value={p.project_dir}>
                {baseName(p.project_dir)}（{p.count}）
              </option>
            ))}
          </select>
        </div>
      )}
        </>
      )}

      {error && (
        <div className="px-3 pt-2 text-caption" style={{ color: 'var(--td-color-error)' }}>
          {error}
        </div>
      )}

      <div className="mt-2 min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {mode === 'query' ? (
          !q.trim() ? (
            <div className="flex flex-col items-center gap-2 px-4 py-10 text-center">
              <p className="text-body-lg" style={{ color: 'var(--td-text-color-secondary)' }}>
                问知识库
              </p>
              <p className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                一次检索论文证据、会话历史与已激活记忆；结果带出处与 revision
              </p>
            </div>
          ) : knowledge === null ? (
            <div className="px-2 py-6 text-center text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
              检索中…
            </div>
          ) : (
            <>
              <div className="flex items-center gap-2 px-2 pb-1 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                <span>
                  r{knowledge.revision} · 论文 {knowledge.counts.paper} · 会话{' '}
                  {knowledge.counts.session} · 记忆 {knowledge.counts.memory} ·{' '}
                  {knowledge.timings.totalMs}ms
                </span>
                {revisions.length > 1 && (
                  <select
                    value={revision ?? ''}
                    onChange={e => setRevision(e.target.value ? Number(e.target.value) : null)}
                    className="ml-auto h-6 rounded-md px-1 text-caption outline-none"
                    style={{
                      backgroundColor: 'var(--tc-surface-content)',
                      color: 'var(--td-text-color-secondary)',
                      border: '1px solid var(--tc-divider)',
                    }}
                    title="论文库 revision；历史 revision 使用快照（仅词法）"
                  >
                    <option value="">当前 r{knowledge.revision}</option>
                    {revisions
                      .filter(r => !r.current)
                      .map(r => (
                        <option key={r.revision} value={r.revision}>
                          历史 r{r.revision}（{r.papers} 篇）
                        </option>
                      ))}
                  </select>
                )}
              </div>
              {knowledge.warnings.map((w, i) => (
                <div key={i} className="px-2 pb-1 text-caption" style={{ color: 'var(--tc-status-warn)' }}>
                  {w}
                </div>
              ))}
              {knowledge.hits.length === 0 ? (
                <div className="px-2 py-6 text-center text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                  没有命中
                </div>
              ) : (
                knowledge.hits.map(hit => {
                  const paperId =
                    typeof hit.metadata.paper_id === 'string' ? hit.metadata.paper_id : '';
                  const sessionId =
                    typeof hit.metadata.session_id === 'string' ? hit.metadata.session_id : '';
                  const clickable =
                    (hit.source === 'paper' && !!paperId) ||
                    (hit.source === 'session' && !!sessionId && !!onOpenChat);
                  const content = (
                    <>
                      <div className="flex items-center gap-1.5">
                        <span
                          className="shrink-0 rounded px-1.5 py-0.5 text-[10px]"
                          style={{
                            backgroundColor: 'var(--tc-surface-content)',
                            color:
                              hit.source === 'paper'
                                ? 'var(--td-brand-color)'
                                : hit.source === 'session'
                                  ? 'var(--td-text-color-secondary)'
                                  : 'var(--tc-status-ok)',
                          }}
                        >
                          {GATEWAY_SOURCE_LABEL[hit.source]}
                        </span>
                        <span
                          className="min-w-0 flex-1 truncate text-sm"
                          style={{ color: 'var(--td-text-color-primary)' }}
                        >
                          {hit.title || hit.citation}
                        </span>
                        {hit.score !== null && (
                          <span className="shrink-0 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                            {hit.score.toFixed(2)}
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 truncate text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                        {hit.citation}
                      </div>
                      <div className="mt-1 line-clamp-3 text-caption leading-relaxed" style={{ color: 'var(--td-text-color-primary)' }}>
                        {hit.snippet}
                      </div>
                      {Array.isArray(hit.metadata.citations) && hit.metadata.citations.length > 0 && (
                        <div className="mt-1 text-[10px]" style={{ color: 'var(--td-text-color-placeholder)' }}>
                          引文 {hit.metadata.citations.length} 处 · 可回链文末条目
                        </div>
                      )}
                    </>
                  );
                  return clickable ? (
                    <button
                      key={`${hit.source}:${hit.id}`}
                      type="button"
                      data-knowledge-hit={`${hit.source}:${hit.id}`}
                      onClick={() => {
                        if (hit.source === 'paper') onSelect(`paper:${paperId}`);
                        else if (hit.source === 'session' && onOpenChat) onOpenChat(sessionId);
                      }}
                      className="mb-1 w-full rounded-lg px-2 py-2 text-left transition-colors hover:bg-[var(--tc-hover-chrome)]"
                    >
                      {content}
                    </button>
                  ) : (
                    <div
                      key={`${hit.source}:${hit.id}`}
                      className="mb-1 w-full rounded-lg px-2 py-2"
                      data-knowledge-hit={`${hit.source}:${hit.id}`}
                    >
                      {content}
                    </div>
                  );
                })
              )}
            </>
          )
        ) : mergedTotal === 0 &&
          (stats?.papers ?? 0) === 0 &&
          (stats?.spans ?? 0) === 0 &&
          !loading ? (
          <div className="flex flex-col items-center gap-3 px-4 py-10 text-center">
            <MessageSquare className="h-8 w-8" style={{ color: 'var(--td-text-color-placeholder)' }} />
            <p className="text-body-lg" style={{ color: 'var(--td-text-color-primary)' }}>
              还没有任何会话
            </p>
            <p className="text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
              点右上角刷新按钮，把 ZCode / ChatMem / 本应用的会话导入进来
            </p>
            <button
              type="button"
              onClick={() => void handleSync()}
              disabled={syncing}
              className="mt-1 rounded-lg px-3 py-1.5 text-sm"
              style={{ backgroundColor: 'var(--td-brand-color)', color: '#fff' }}
            >
              {syncing ? '导入中…' : '导入历史会话'}
            </button>
          </div>
        ) : source === 'papers' ? (
          papers === null ? (
            <div className="px-2 py-6 text-center text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
              载入中…
            </div>
          ) : papers.length === 0 ? (
            <div className="flex flex-col items-center gap-2 px-4 py-10 text-center">
              <p className="text-body-lg" style={{ color: 'var(--td-text-color-secondary)' }}>
                没有论文
              </p>
              <p className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                安装 ScanSci 并建立证据库后，点右上角刷新导入
              </p>
            </div>
          ) : (
            papers.map(p => (
              <button
                key={p.paper_id}
                type="button"
                onClick={() => onSelect(`paper:${p.paper_id}`)}
                className="mb-1 w-full rounded-lg px-2 py-2 text-left transition-colors hover:bg-[var(--tc-hover-chrome)]"
                style={{
                  backgroundColor:
                    selectedKey === `paper:${p.paper_id}` ? 'var(--tc-fill-selected)' : 'transparent',
                }}
              >
                <div className="truncate text-sm" style={{ color: 'var(--td-text-color-primary)' }}>
                  {p.title || '（无标题）'}
                </div>
                <div className="mt-0.5 flex items-center gap-2 text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
                  {p.year ? <span>{p.year}</span> : null}
                  <span style={{ color: 'var(--td-text-color-placeholder)' }}>{p.span_count} 条证据</span>
                  {(p.reference_count ?? 0) > 0 ? (
                    <span style={{ color: 'var(--td-text-color-placeholder)' }}>{p.reference_count} 条参考文献</span>
                  ) : null}
                  {(p.citation_count ?? 0) > 0 ? (
                    <span style={{ color: 'var(--td-text-color-placeholder)' }}>{p.citation_count} 处引文</span>
                  ) : null}
                </div>
                {p.snippet && p.snippet.trim() && p.snippet.trim() !== (p.title || '') && (
                  <div className="mt-0.5 truncate text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                    {p.snippet}
                  </div>
                )}
              </button>
            ))
          )
        ) : source === 'evidence' ? (
          !q.trim() ? (
            <div className="flex flex-col items-center gap-2 px-4 py-10 text-center">
              <p className="text-body-lg" style={{ color: 'var(--td-text-color-secondary)' }}>
                问一个问题，检索句子级证据
              </p>
              <p className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                BM25 + 本地向量混合召回；支持 DOI / 论文标题 / 句子 ID 精确查找
              </p>
            </div>
          ) : evidence === null ? (
            <div className="px-2 py-6 text-center text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
              检索中…
            </div>
          ) : (
            <>
              <div
                className="px-2 pb-1 text-caption"
                style={{ color: 'var(--td-text-color-placeholder)' }}
                data-evidence-meta
              >
                {EVIDENCE_ROUTE_LABEL[evidence.route]} · r{evidence.revision} ·{' '}
                {evidence.retrieval === 'hybrid' ? '混合召回' : 'BM25'} · 词法{' '}
                {evidence.candidates} ·{' '}
                {evidence.vectorSource === 'remote'
                  ? '神经向量'
                  : evidence.vectorSource === 'snapshot'
                    ? '历史快照'
                    : 'n-gram'}{' '}
                {evidence.vectorCandidates}
                {evidence.rerank === 'cross-encoder' ? ' · cross-encoder' : ''} ·{' '}
                {evidence.latencyMs}ms
              </div>
              {evidence.vectorsBackfilled > 0 && (
                <div className="px-2 pb-1 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                  首次检索补齐向量 {evidence.vectorsBackfilled} 条（{evidence.backfillMs}ms）
                </div>
              )}
              {evidence.exactPaper && (
                <div className="px-2 pb-1 text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
                  精确命中论文：{evidence.exactPaper.title || evidence.exactPaper.paper_id}
                </div>
              )}
              {evidence.warning && (
                <div className="px-2 pb-1 text-caption" style={{ color: 'var(--tc-status-warn)' }}>
                  {evidence.warning}
                </div>
              )}
              {evidence.hits.length === 0 ? (
                <div className="px-2 py-6 text-center text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                  没有找到证据句子
                </div>
              ) : (
                evidence.hits.map(h => (
                  <button
                    key={h.span_id}
                    type="button"
                    data-evidence-hit={h.span_id}
                    onClick={() => onSelect(`paper:${h.paper_id}`)}
                    className="mb-1 w-full rounded-lg px-2 py-2 text-left transition-colors hover:bg-[var(--tc-hover-chrome)]"
                  >
                    <div className="flex items-start gap-1.5">
                      <span
                        className="shrink-0 rounded px-1.5 py-0.5 text-[10px]"
                        style={{
                          backgroundColor: 'var(--td-brand-color-light)',
                          color: 'var(--td-brand-color)',
                        }}
                      >
                        证据
                      </span>
                      <span
                        className="min-w-0 flex-1 truncate text-sm"
                        style={{ color: 'var(--td-text-color-primary)' }}
                      >
                        {h.paper_title || h.paper_id}
                      </span>
                      <span
                        className="shrink-0 text-caption"
                        style={{ color: 'var(--td-text-color-placeholder)' }}
                      >
                        {h.year ?? ''}
                      </span>
                    </div>
                    <div
                      className="mt-0.5 flex items-center gap-2 text-caption"
                      style={{ color: 'var(--td-text-color-secondary)' }}
                    >
                      {h.section && <span className="truncate">{h.section}</span>}
                      {h.anchor && <span className="truncate">{h.anchor}</span>}
                      <span className="ml-auto shrink-0" style={{ color: 'var(--td-text-color-placeholder)' }}>
                        {h.score.toFixed(2)}
                      </span>
                    </div>
                    <div
                      className="mt-1 line-clamp-3 text-caption leading-relaxed"
                      style={{ color: 'var(--td-text-color-primary)' }}
                    >
                      {h.snippet}
                    </div>
                    {(h.reasons.length > 0 || h.vector_similarity !== null) && (
                      <div className="mt-0.5 text-[10px]" style={{ color: 'var(--td-text-color-placeholder)' }}>
                        {h.reasons.join(' · ')}
                        {h.vector_similarity !== null ? ` · 向量 ${h.vector_similarity.toFixed(2)}` : ''}
                      </div>
                    )}
                    {h.citations && h.citations.length > 0 && (
                      <div className="mt-1 flex flex-wrap gap-1">
                        {h.citations.slice(0, 4).map(c => (
                          <span
                            key={c.citation_id}
                            className="rounded px-1 py-0.5 text-[10px]"
                            style={{
                              backgroundColor: 'var(--tc-surface-chrome)',
                              color: 'var(--td-text-color-secondary)',
                            }}
                            title={c.references.map(r => r.raw).join('\n')}
                          >
                            引用 {c.marker}
                            {c.references.some(r => r.matched_paper_id) ? ' · 本地全文' : ''}
                          </span>
                        ))}
                        {h.citations.length > 4 && (
                          <span className="text-[10px]" style={{ color: 'var(--td-text-color-placeholder)' }}>
                            +{h.citations.length - 4}
                          </span>
                        )}
                      </div>
                    )}
                  </button>
                ))
              )}
            </>
          )
        ) : hits ? (
          <>
            {(source === '' || source === 'app') && appMatches.length > 0 && (
              <>
                <div
                  className="px-2 pb-1 pt-1 text-caption"
                  style={{ color: 'var(--td-text-color-placeholder)' }}
                >
                  本应用会话
                </div>
                {appMatches.map(row => (
                  <SessionRow
                    key={row.key}
                    row={row}
                    selected={selectedKey === row.key}
                    menuOpen={menuKey === row.key}
                    busy={actionBusy === row.key}
                    onSelect={() => onSelect(row.key)}
                    onToggleMenu={() => setMenuKey(prev => (prev === row.key ? null : row.key))}
                    onOpenChat={
                      onOpenChat
                        ? () => {
                            setMenuKey(null);
                            onOpenChat(row.key.slice(4));
                          }
                        : undefined
                    }
                    onRename={() => {
                      setMenuKey(null);
                      setRenameTarget(row);
                      setRenameValue(row.title ?? '');
                    }}
                    onDelete={() => {
                      setMenuKey(null);
                      setDeleteTarget(row);
                    }}
                    onTogglePin={() => void handleTogglePin(row)}
                    onExport={() => void handleExport(row)}
                  />
                ))}
              </>
            )}
            <div
              className="px-2 pb-1 pt-1 text-caption"
              style={{ color: 'var(--td-text-color-placeholder)' }}
            >
              {visibleHits.length ? `历史库找到 ${visibleHits.length} 条结果` : ''}
            </div>
            {visibleHits.map(h => (
              <button
                key={h.conv_key}
                type="button"
                onClick={() => onSelect(h.conv_key)}
                className="mb-1 w-full rounded-lg px-2 py-2 text-left transition-colors hover:bg-[var(--tc-hover-chrome)]"
                style={{
                  backgroundColor:
                    selectedKey === h.conv_key ? 'var(--tc-fill-selected)' : 'transparent',
                }}
              >
                <div className="flex items-center gap-1.5">
                  <span
                    className="rounded px-1.5 py-0.5 text-[10px]"
                    style={{ backgroundColor: 'var(--tc-surface-content)', color: 'var(--td-text-color-secondary)' }}
                  >
                    {SOURCE_LABEL[h.source] ?? h.source}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-sm" style={{ color: 'var(--td-text-color-primary)' }}>
                    {h.title || '（无标题）'}
                  </span>
                </div>
                <div className="mt-1 truncate text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
                  {h.snippet}
                </div>
              </button>
            ))}
            {visibleHits.length === 0 &&
              !((source === '' || source === 'app') && appMatches.length > 0) && (
              <div className="px-2 py-6 text-center text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                没有匹配的会话
              </div>
            )}
          </>
        ) : rows.length === 0 ? (
          <div className="px-2 py-6 text-center text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
            没有匹配的会话
          </div>
        ) : (
          rows.map(row => (
            <SessionRow
              key={row.key}
              row={row}
              selected={selectedKey === row.key}
              menuOpen={menuKey === row.key}
              busy={actionBusy === row.key}
              onSelect={() => onSelect(row.key)}
              onToggleMenu={() => setMenuKey(prev => (prev === row.key ? null : row.key))}
              onOpenChat={
                onOpenChat
                  ? () => {
                      setMenuKey(null);
                      onOpenChat(row.key.slice(4));
                    }
                  : undefined
              }
              onRename={() => {
                setMenuKey(null);
                setRenameTarget(row);
                setRenameValue(row.title ?? '');
              }}
              onDelete={() => {
                setMenuKey(null);
                setDeleteTarget(row);
              }}
              onTogglePin={() => void handleTogglePin(row)}
              onExport={() => void handleExport(row)}
            />
          ))
        )}
      </div>

      {renameTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center"
          style={{ backgroundColor: 'rgba(0,0,0,0.32)' }}
          onClick={() => setRenameTarget(null)}
        >
          <div
            className="w-80 rounded-xl border p-4 shadow-2xl"
            style={{
              backgroundColor: 'var(--td-bg-color-container)',
              borderColor: 'var(--tc-divider)',
              backdropFilter: 'blur(16px)',
            }}
            onClick={e => e.stopPropagation()}
          >
            <div className="text-sm font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
              重命名会话
            </div>
            <input
              autoFocus
              value={renameValue}
              onChange={e => setRenameValue(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') void submitRename();
                if (e.key === 'Escape') setRenameTarget(null);
              }}
              className="mt-3 h-9 w-full rounded-lg px-2.5 text-sm outline-none"
              style={{
                backgroundColor: 'var(--tc-surface-content)',
                color: 'var(--td-text-color-primary)',
                border: '1px solid var(--tc-divider)',
              }}
            />
            <div className="mt-3 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setRenameTarget(null)}
                className="rounded-lg px-3 py-1.5 text-caption"
                style={{ color: 'var(--td-text-color-secondary)' }}
              >
                取消
              </button>
              <button
                type="button"
                disabled={!renameValue.trim() || actionBusy === renameTarget.key}
                onClick={() => void submitRename()}
                className="rounded-lg px-3 py-1.5 text-caption disabled:opacity-50"
                style={{ backgroundColor: 'var(--td-brand-color)', color: '#fff' }}
              >
                保存
              </button>
            </div>
          </div>
        </div>
      )}

      {deleteTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center"
          style={{ backgroundColor: 'rgba(0,0,0,0.32)' }}
          onClick={() => setDeleteTarget(null)}
        >
          <div
            className="w-80 rounded-xl border p-4 shadow-2xl"
            style={{
              backgroundColor: 'var(--td-bg-color-container)',
              borderColor: 'var(--tc-divider)',
              backdropFilter: 'blur(16px)',
            }}
            onClick={e => e.stopPropagation()}
          >
            <div className="text-sm font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
              删除会话
            </div>
            <p className="mt-2 text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
              确定删除「{deleteTarget.title || '（无标题）'}」吗？该会话的全部消息会一并删除，无法恢复。
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDeleteTarget(null)}
                className="rounded-lg px-3 py-1.5 text-caption"
                style={{ color: 'var(--td-text-color-secondary)' }}
              >
                取消
              </button>
              <button
                type="button"
                disabled={actionBusy === deleteTarget.key}
                onClick={() => void confirmDelete()}
                className="rounded-lg px-3 py-1.5 text-caption disabled:opacity-50"
                style={{ backgroundColor: 'var(--td-color-error)', color: '#fff' }}
              >
                删除
              </button>
            </div>
          </div>
        </div>
      )}

      <RagSettingsDialog open={ragOpen} onClose={() => setRagOpen(false)} />
    </div>
  );
}

// ───────────────────────────── 详情 ─────────────────────────────

interface DetailConv extends ConversationRow {}
interface DetailMsg {
  seq: number;
  role: string;
  author: string | null;
  content: string;
  ts: number | null;
  segments?: LibraryMessageSeg[] | null;
}

/**
 * 一条助手回合里的「过程」：思考 + 工具调用。
 * 默认折叠 —— 历史视图首先回答「我问了什么、它最后说了什么」。
 */
function ProcessDetails({ segments }: { segments: LibraryMessageSeg[] }) {
  const [open, setOpen] = useState(false);
  const proc = segments.filter(s => s.kind === 'reasoning' || s.kind === 'tool');
  if (proc.length === 0) return null;
  const reasoningCount = proc.filter(s => s.kind === 'reasoning').length;
  const toolCount = proc.filter(s => s.kind === 'tool').length;

  return (
    <div className="mb-2">
      <button
        type="button"
        onClick={() => setOpen(v => !v)}
        className="flex items-center gap-1.5 rounded-md px-1.5 py-0.5 text-caption transition-colors hover:bg-[var(--tc-hover-chrome)]"
        style={{ color: 'var(--td-text-color-secondary)' }}
      >
        {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        <span>过程</span>
        {reasoningCount > 0 && <span style={{ color: 'var(--td-text-color-placeholder)' }}>思考 {reasoningCount}</span>}
        {toolCount > 0 && <span style={{ color: 'var(--td-text-color-placeholder)' }}>工具 {toolCount}</span>}
      </button>
      {open && (
        <div
          className="mt-1.5 flex flex-col gap-1.5 border-l pl-2.5"
          style={{ borderColor: 'var(--tc-divider)' }}
        >
          {proc.map((s, i) =>
            s.kind === 'reasoning' ? (
              <div
                key={`r${i}`}
                className="max-h-72 overflow-y-auto whitespace-pre-wrap break-words text-caption leading-relaxed"
                style={{ color: 'var(--td-text-color-secondary)' }}
              >
                {s.text}
              </div>
            ) : (
              <div
                key={`t${i}`}
                className="rounded-lg px-2 py-1.5"
                style={{ backgroundColor: 'var(--tc-surface-content)' }}
              >
                <div className="flex min-w-0 items-center gap-1.5 text-caption">
                  <Wrench className="h-3 w-3 shrink-0" style={{ color: 'var(--td-text-color-placeholder)' }} />
                  <span className="truncate font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
                    {s.name}
                  </span>
                  {s.status && (
                    <span className="shrink-0" style={{ color: 'var(--td-text-color-placeholder)' }}>
                      {TOOL_STATUS_LABEL[s.status] ?? s.status}
                    </span>
                  )}
                </div>
                {toolInputSummary(s) && (
                  <div
                    className="mt-0.5 truncate font-mono text-[11px]"
                    style={{ color: 'var(--td-text-color-secondary)' }}
                    title={toolInputSummary(s)}
                  >
                    {toolInputSummary(s)}
                  </div>
                )}
                {s.output && (
                  <details className="mt-1">
                    <summary
                      className="cursor-pointer select-none text-[11px]"
                      style={{ color: 'var(--td-text-color-placeholder)' }}
                    >
                      输出
                    </summary>
                    <pre
                      className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded p-1.5 text-[11px]"
                      style={{
                        backgroundColor: 'var(--tc-surface-chrome)',
                        color: 'var(--td-text-color-secondary)',
                      }}
                    >
                      {s.output}
                    </pre>
                  </details>
                )}
              </div>
            )
          )}
        </div>
      )}
    </div>
  );
}

function LibraryMessageRow({
  m,
  conv,
  agentMeta,
  profile,
}: {
  m: DetailMsg;
  conv: DetailConv | null;
  agentMeta: Record<string, AgentMeta>;
  profile: { nickname: string; avatar: string; avatarImage: string };
}) {
  const isUser = m.role === 'user';
  const segments = m.segments ?? [];
  const textFromSegments = segments
    .filter(s => s.kind === 'text')
    .map(s => s.text ?? '')
    .join('\n\n')
    .trim();
  const text = textFromSegments || m.content;
  const errors = segments.filter(s => s.kind === 'error');
  const hasProcess = segments.some(s => s.kind === 'reasoning' || s.kind === 'tool');
  const agentId = m.author || conv?.agent || 'assistant';
  const agentName =
    agentMeta[agentId]?.name || AGENT_NAME_FALLBACK[agentId] || agentId;
  const meta = agentMeta[agentId];

  if (m.role === 'system') {
    return (
      <div className="px-3 text-center text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
        {m.content}
      </div>
    );
  }

  return (
    <div className={`flex items-start gap-2.5 ${isUser ? 'flex-row-reverse' : ''}`}>
      {isUser ? (
        <UserAvatar
          nickname={profile.nickname}
          avatar={profile.avatar}
          image={profile.avatarImage}
          size={30}
          className="mt-0.5"
        />
      ) : (
        <AgentAvatar
          id={agentId}
          name={agentName}
          icon={meta?.icon}
          src={meta?.logoUrl}
          color={meta?.color}
          size={30}
          showStatus={false}
        />
      )}
      <div className={`flex min-w-0 max-w-[86%] flex-col ${isUser ? 'items-end' : 'items-start'}`}>
        <div className={`mb-1 flex items-center gap-2 text-caption ${isUser ? 'flex-row-reverse' : ''}`}>
          <span style={{ color: 'var(--td-text-color-secondary)' }}>
            {isUser ? profile.nickname || '我' : agentName}
          </span>
          {m.ts ? (
            <span style={{ color: 'var(--td-text-color-placeholder)' }}>{fmtMsgTime(m.ts)}</span>
          ) : null}
        </div>
        <div
          className="min-w-0 max-w-full rounded-2xl px-3.5 py-2.5"
          style={{
            backgroundColor: isUser ? 'var(--tc-fill-selected)' : 'var(--tc-surface-chrome)',
            border: isUser ? undefined : '1px solid var(--tc-divider)',
          }}
        >
          {!isUser && hasProcess && <ProcessDetails segments={segments} />}
          {text ? (
            <AnswerMarkdown
              text={text}
              streaming={false}
              cwd={conv?.project_dir ?? undefined}
              at={m.ts ? new Date(m.ts).toISOString() : undefined}
            />
          ) : !isUser && hasProcess ? (
            <div className="text-caption italic" style={{ color: 'var(--td-text-color-placeholder)' }}>
              本轮没有正文（只有工具调用）
            </div>
          ) : null}
          {errors.map((e, i) => (
            <div key={`e${i}`} className="mt-1 whitespace-pre-wrap text-caption" style={{ color: 'var(--td-color-error)' }}>
              {e.text}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export interface LibraryDetailProps {
  convKey: string | null;
  onBack?: () => void;
  /** app: 会话的「回到聊天」动作 */
  onOpenChat?: (sessionId: string) => void;
  /** paper: 从文末条目跳到本地全文 */
  onOpenPaper?: (paperId: string) => void;
}

export function LibraryDetail({ convKey, onBack, onOpenChat, onOpenPaper }: LibraryDetailProps) {
  const [conv, setConv] = useState<DetailConv | null>(null);
  const [messages, setMessages] = useState<DetailMsg[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isPaper = !!convKey && convKey.startsWith('paper:');
  const isApp = !!convKey && convKey.startsWith('app:');
  const profile = useUserProfile();
  const [agentMeta, setAgentMeta] = useState<Record<string, AgentMeta>>({});

  // ── 轮次导航条（conversation minimap / turn navigator）────────────────
  // 每个真实用户提问是一轮；侧边条上的刻度按轮次均分，点击跳转，
  // 悬停预览「问题 + 该轮回答的第一段」。
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const rowRefs = useRef(new Map<number, HTMLDivElement>());
  const rafRef = useRef(0);
  const [activeTurn, setActiveTurn] = useState(0);
  const [hoverTurn, setHoverTurn] = useState<number | null>(null);

  const turnAnchors = useMemo(() => {
    const out: Array<{ seq: number; question: string; answer: string }> = [];
    for (let i = 0; i < messages.length; i += 1) {
      const m = messages[i]!;
      if (m.role !== 'user') continue;
      let answer = '';
      for (let j = i + 1; j < messages.length; j += 1) {
        const next = messages[j]!;
        if (next.role === 'user') break;
        if (next.role === 'assistant' && next.content.trim()) {
          answer = next.content;
          break;
        }
      }
      out.push({ seq: m.seq, question: m.content, answer });
    }
    return out;
  }, [messages]);

  const updateActiveTurn = useCallback(() => {
    const el = scrollerRef.current;
    if (!el || turnAnchors.length === 0) return;
    const threshold = el.getBoundingClientRect().top + 48;
    let idx = 0;
    for (let i = 0; i < turnAnchors.length; i += 1) {
      const node = rowRefs.current.get(turnAnchors[i]!.seq);
      if (!node) continue;
      if (node.getBoundingClientRect().top <= threshold) idx = i;
      else break;
    }
    setActiveTurn(idx);
  }, [turnAnchors]);

  const handleScroll = useCallback(() => {
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      updateActiveTurn();
    });
  }, [updateActiveTurn]);

  useEffect(() => {
    updateActiveTurn();
  }, [updateActiveTurn]);

  const jumpToTurn = (seq: number) => {
    const el = scrollerRef.current;
    const node = rowRefs.current.get(seq);
    if (!el || !node) return;
    const delta = node.getBoundingClientRect().top - el.getBoundingClientRect().top;
    el.scrollTo({ top: Math.max(0, el.scrollTop + delta - 12), behavior: 'smooth' });
  };

  // 头像/名称：注册表里有就用注册表（自定义 Agent 也能显示对），否则走兜底表
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const r = await api.get('/api/agents');
        const j = await r.json();
        if (cancelled || !r.ok) return;
        const map: Record<string, AgentMeta> = {};
        for (const a of (j.agents as Array<Record<string, unknown>>) ?? []) {
          if (typeof a.id !== 'string') continue;
          map[a.id] = {
            name: typeof a.name === 'string' ? a.name : a.id,
            icon: typeof a.icon === 'string' ? a.icon : undefined,
            color: typeof a.color === 'string' ? a.color : undefined,
            logoUrl: typeof a.logoUrl === 'string' ? a.logoUrl : undefined,
          };
        }
        setAgentMeta(map);
      } catch {
        /* 注册表不可用时用兜底名 */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!convKey || isPaper) {
      setConv(null);
      setMessages([]);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    (async () => {
      try {
        if (isApp) {
          const sessionId = convKey.slice(4);
          const r = await api.get(`/api/sessions/${encodeURIComponent(sessionId)}`);
          const j = await r.json();
          if (!r.ok) throw new Error(j?.error || `读取会话失败（${r.status}）`);
          if (cancelled) return;
          const s = (j.session ?? {}) as Record<string, unknown>;
          const rows: Array<Record<string, unknown>> = Array.isArray(j.messages)
            ? j.messages
            : [];
          setConv({
            conv_key: convKey,
            source: 'app',
            source_id: sessionId,
            title: typeof s.title === 'string' ? s.title : null,
            project_dir: typeof s.cwd === 'string' ? s.cwd : null,
            agent: typeof s.agent_id === 'string' ? s.agent_id : null,
            message_count: rows.length,
            created_at: Date.parse(String(s.created_at)) || null,
            updated_at: Date.parse(String(s.updated_at)) || null,
          });
          setMessages(
            rows.map((m, i) => ({
              seq: i,
              role: m.role === 'assistant' ? 'assistant' : m.role === 'user' ? 'user' : 'system',
              author: typeof m.author_agent_id === 'string' ? m.author_agent_id : null,
              content: typeof m.content === 'string' ? m.content : '',
              ts: Date.parse(String(m.created_at)) || null,
              segments: segmentsFromBlocks(m.blocks),
            }))
          );
          return;
        }
        const r = await api.get(`/api/library/conversations/${encodeURIComponent(convKey)}`);
        const j = await r.json();
        if (!r.ok) throw new Error(j?.error || `读取失败（${r.status}）`);
        if (cancelled) return;
        setConv(j.conversation as DetailConv);
        setMessages((j.messages as DetailMsg[]) ?? []);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [convKey, isPaper, isApp]);

  // 会话中心里重命名实时会话后，已打开的详情头部同步更新
  useEffect(() => {
    if (!conv || conv.source !== 'app') return;
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<{ sessionId?: string; title?: string }>).detail;
      if (!detail || detail.sessionId !== conv.source_id || typeof detail.title !== 'string') return;
      setConv(prev => (prev ? { ...prev, title: detail.title! } : prev));
    };
    window.addEventListener('clab:session-renamed', handler);
    return () => window.removeEventListener('clab:session-renamed', handler);
  }, [conv]);

  if (isPaper) {
    return (
      <PaperDetailView
        paperId={convKey!.slice('paper:'.length)}
        onBack={onBack}
        onOpenPaper={onOpenPaper}
      />
    );
  }

  if (!convKey) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <div className="flex flex-col items-center gap-2 text-center">
          <BookOpen className="h-10 w-10" style={{ color: 'var(--td-text-color-placeholder)' }} />
          <p className="text-body-lg" style={{ color: 'var(--td-text-color-secondary)' }}>
            从左侧选一个会话开始阅读
          </p>
          <p className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
            本应用会话可重命名 / 置顶 / 删除；外部历史只读
          </p>
        </div>
      </div>
    );
  }

  return (
    <div
      className="flex h-full min-h-0 flex-col overflow-hidden"
      style={{ backgroundColor: 'var(--tc-surface-content)', borderRadius: 'var(--tc-column-radius)' }}
      data-library-detail
    >
      <div className="flex items-center gap-2 border-b px-4 py-3" style={{ borderColor: 'var(--tc-divider)' }}>
        {onBack && (
          <button type="button" onClick={onBack} className="text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
            ← 返回
          </button>
        )}
        <div className="min-w-0 flex-1">
          <div className="truncate text-body-lg font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
            {conv?.title || '（无标题）'}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
            <span>{SOURCE_LABEL[conv?.source ?? ''] ?? conv?.source ?? ''}</span>
            {conv?.project_dir && <span className="truncate">{conv.project_dir}</span>}
            <span>{conv?.message_count ?? messages.length} 条消息</span>
            {conv?.updated_at ? <span>{new Date(conv.updated_at).toLocaleString()}</span> : null}
          </div>
        </div>
        {isApp && onOpenChat && conv && (
          <button
            type="button"
            onClick={() => onOpenChat(conv.source_id)}
            className="flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-caption transition-colors hover:bg-[var(--tc-hover-chrome)]"
            style={{
              backgroundColor: 'var(--tc-surface-chrome)',
              color: 'var(--td-text-color-secondary)',
            }}
          >
            <ExternalLink className="h-3.5 w-3.5" />
            在聊天中打开
          </button>
        )}
      </div>

      {error && (
        <div className="px-4 py-2 text-caption" style={{ color: 'var(--td-color-error)' }}>
          {error}
        </div>
      )}

      <div className="relative min-h-0 flex-1">
        <div
          ref={scrollerRef}
          onScroll={handleScroll}
          className="h-full min-h-0 overflow-y-auto overflow-x-hidden py-4 pl-12 pr-4"
        >
          {loading ? (
            <div className="py-8 text-center text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
              载入中…
            </div>
          ) : messages.length === 0 ? (
            <div className="py-8 text-center text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
              没有可显示的消息
            </div>
          ) : (
            <div className="mx-auto flex w-full max-w-[900px] flex-col gap-4">
              {messages.map(m => (
                <div
                  key={m.seq}
                  ref={el => {
                    if (el) rowRefs.current.set(m.seq, el);
                    else rowRefs.current.delete(m.seq);
                  }}
                >
                  <LibraryMessageRow
                    m={m}
                    conv={conv}
                    agentMeta={agentMeta}
                    profile={profile}
                  />
                </div>
              ))}
            </div>
          )}
        </div>

        {turnAnchors.length > 1 && (
          <div
            className="pointer-events-none absolute inset-y-0 left-0 z-10 w-10"
            data-turn-rail
            role="navigation"
            aria-label="问答轮次导航"
          >
            {turnAnchors.map((t, i) => {
              const pct = ((i + 0.5) / turnAnchors.length) * 100;
              const active = i === activeTurn;
              const hovered = i === hoverTurn;
              return (
                <button
                  key={t.seq}
                  type="button"
                  aria-label={`跳到第 ${i + 1} 轮问答`}
                  onMouseEnter={() => setHoverTurn(i)}
                  onMouseLeave={() => setHoverTurn(prev => (prev === i ? null : prev))}
                  onClick={() => jumpToTurn(t.seq)}
                  className="pointer-events-auto absolute left-0 flex h-3 w-10 -translate-y-1/2 items-center"
                  style={{ top: `${pct}%` }}
                >
                  <span
                    className="block rounded-full transition-all duration-150"
                    style={{
                      marginLeft: 6,
                      width: hovered ? 30 : active ? 16 : 10,
                      height: hovered ? 3 : 2,
                      backgroundColor: hovered
                        ? 'var(--td-text-color-primary)'
                        : active
                          ? 'var(--td-text-color-secondary)'
                          : 'var(--td-text-color-placeholder)',
                      opacity: hovered ? 1 : active ? 0.75 : 0.45,
                    }}
                  />
                </button>
              );
            })}

            {hoverTurn !== null && turnAnchors[hoverTurn] && (
              <div
                className="pointer-events-none absolute z-20 w-72 rounded-xl border p-3 shadow-xl"
                style={{
                  left: 40,
                  top: `${Math.min(96, Math.max(4, ((hoverTurn + 0.5) / turnAnchors.length) * 100))}%`,
                  transform: `translateY(${
                    ((hoverTurn + 0.5) / turnAnchors.length) * 100 < 12
                      ? '0%'
                      : ((hoverTurn + 0.5) / turnAnchors.length) * 100 > 88
                        ? '-100%'
                        : '-50%'
                  })`,
                  backgroundColor: 'var(--td-bg-color-container)',
                  borderColor: 'var(--tc-divider)',
                  backdropFilter: 'blur(16px)',
                }}
              >
                <div
                  className="line-clamp-2 text-sm font-medium leading-relaxed"
                  style={{ color: 'var(--td-text-color-primary)' }}
                >
                  {previewText(turnAnchors[hoverTurn]!.question, 160) || '（空提问）'}
                </div>
                {turnAnchors[hoverTurn]!.answer && (
                  <div
                    className="mt-1.5 line-clamp-3 text-caption leading-relaxed"
                    style={{ color: 'var(--td-text-color-secondary)' }}
                  >
                    {previewText(turnAnchors[hoverTurn]!.answer, 220)}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}


// ───────────────────────────── 论文详情（ScanSci 证据） ─────────────────────────────

interface PaperRow {
  paper_id: string;
  title: string | null;
  doi: string | null;
  year: number | null;
  source_path: string | null;
  summary: string | null;
  span_count: number;
}

interface PaperSpan {
  span_id: string;
  section: string | null;
  anchor: string | null;
  text: string;
  sentence_index: number | null;
  block_id?: string | null;
  block_type?: string | null;
}

interface PaperReference {
  paper_id: string;
  ref_key: string;
  ordinal: number;
  raw: string;
  year: number | null;
  doi: string | null;
  url: string | null;
  match_status: 'confirmed' | 'ambiguous' | 'unmatched';
  matched_paper_id: string | null;
}

interface PaperCitation {
  citation_id: string;
  paper_id: string;
  span_id: string;
  block_id: string | null;
  marker: string;
  char_start: number | null;
  char_end: number | null;
  ref_keys_json: string;
}

function PaperDetailView({
  paperId,
  onBack,
  onOpenPaper,
}: {
  paperId: string;
  onBack?: () => void;
  onOpenPaper?: (paperId: string) => void;
}) {
  const [paper, setPaper] = useState<PaperRow | null>(null);
  const [spans, setSpans] = useState<PaperSpan[]>([]);
  const [references, setReferences] = useState<PaperReference[]>([]);
  const [citations, setCitations] = useState<PaperCitation[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [concepts, setConcepts] = useState<Array<{ node_id: string; label: string | null; doc_count: number | null }>>([]);
  const [conceptPapers, setConceptPapers] = useState<{ label: string; papers: Array<{ paper_id: string; title: string | null; year: number | null }> } | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    (async () => {
      try {
        const r = await api.get(`/api/library/papers/${encodeURIComponent(paperId)}`);
        const j = await r.json();
        if (!r.ok) throw new Error(j?.error || `读取失败（${r.status}）`);
        if (!cancelled) {
          setPaper(j.paper as PaperRow);
          setSpans((j.spans as PaperSpan[]) ?? []);
          setReferences((j.references as PaperReference[]) ?? []);
          setCitations((j.citations as PaperCitation[]) ?? []);
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    (async () => {
      try {
        const r = await api.get(`/api/library/kg/paper/${encodeURIComponent(paperId)}`);
        const j = await r.json();
        if (!r.ok) return;
        const list = ((j.concepts as Array<{ node_id: string; label: string | null; doc_count: number | null }>) ?? [])
          .filter(c => c.label && !/^第\s*\d+\s*页/.test(c.label));
        if (!cancelled) setConcepts(list);
      } catch {
        /* 图谱缺省不影响详情 */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [paperId]);

  const loadConceptPapers = async (nodeId: string, label: string) => {
    try {
      const r = await api.get(`/api/library/kg/concept/${encodeURIComponent(nodeId)}/papers?limit=10`);
      const j = await r.json();
      if (r.ok) {
        setConceptPapers({ label, papers: (j.papers as Array<{ paper_id: string; title: string | null; year: number | null }>) ?? [] });
      }
    } catch {
      /* ignore */
    }
  };

  const referencesByKey = useMemo(() => {
    const map = new Map<string, PaperReference>();
    for (const r of references) map.set(r.ref_key, r);
    return map;
  }, [references]);

  const citationsBySpan = useMemo(() => {
    const map = new Map<string, Array<{ citation: PaperCitation; refs: PaperReference[] }>>();
    for (const c of citations) {
      let keys: string[] = [];
      try {
        const parsed = JSON.parse(c.ref_keys_json);
        if (Array.isArray(parsed)) keys = parsed.filter((k): k is string => typeof k === 'string');
      } catch {
        keys = [];
      }
      const list = map.get(c.span_id) ?? [];
      list.push({
        citation: c,
        refs: keys.map(k => referencesByKey.get(k)).filter((r): r is PaperReference => !!r),
      });
      map.set(c.span_id, list);
    }
    return map;
  }, [citations, referencesByKey]);

  const jumpToReference = (refKey: string) => {
    document.getElementById(`paper-ref-${refKey}`)?.scrollIntoView({
      behavior: 'smooth',
      block: 'center',
    });
  };

  return (
    <div
      className="flex h-full min-h-0 flex-col overflow-hidden"
      style={{ backgroundColor: 'var(--tc-surface-content)', borderRadius: 'var(--tc-column-radius)' }}
      data-paper-detail
    >
      <div className="flex items-center gap-2 border-b px-4 py-3" style={{ borderColor: 'var(--tc-divider)' }}>
        {onBack && (
          <button type="button" onClick={onBack} className="text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
            ← 返回
          </button>
        )}
        <div className="min-w-0 flex-1">
          <div className="truncate text-body-lg font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
            {paper?.title || '（论文）'}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
            {paper?.year ? <span>{paper.year}</span> : null}
            {paper?.doi ? <span className="truncate">DOI: {paper.doi}</span> : null}
            <span>{paper?.span_count ?? spans.length} 条证据句子</span>
            {references.length > 0 && <span>{references.length} 条参考文献</span>}
            {citations.length > 0 && <span>{citations.length} 处正文引文</span>}
          </div>
        </div>
      </div>

      {error && (
        <div className="px-4 py-2 text-caption" style={{ color: 'var(--td-color-error)' }}>
          {error}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {loading ? (
          <div className="py-8 text-center text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
            载入中…
          </div>
        ) : (
          <>
            {paper?.summary && (
              <div className="mb-3 rounded-lg px-3 py-2 text-caption" style={{ backgroundColor: 'var(--tc-surface-chrome)', color: 'var(--td-text-color-secondary)' }}>
                {paper.summary}
              </div>
            )}
            {concepts.length > 0 && (
              <div className="mb-3">
                <div className="mb-1 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                  相关概念（知识图谱）
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {concepts.slice(0, 10).map(c => (
                    <button
                      key={c.node_id}
                      type="button"
                      onClick={() => void loadConceptPapers(c.node_id, c.label || '')}
                      className="rounded-full px-2 py-0.5 text-caption"
                      style={{ backgroundColor: 'var(--tc-surface-chrome)', color: 'var(--td-text-color-secondary)' }}
                    >
                      {c.label}
                      {c.doc_count ? ` · ${c.doc_count}` : ''}
                    </button>
                  ))}
                </div>
                {conceptPapers && (
                  <div className="mt-2 rounded-lg px-3 py-2" style={{ backgroundColor: 'var(--tc-surface-chrome)' }}>
                    <div className="mb-1 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                      「{conceptPapers.label}」相关论文：
                    </div>
                    {conceptPapers.papers.length === 0 ? (
                      <div className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                        暂无
                      </div>
                    ) : (
                      <ul className="flex flex-col gap-0.5">
                        {conceptPapers.papers.map(p => (
                          <li key={p.paper_id} className="text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
                            · {p.title || p.paper_id}
                            {p.year ? `（${p.year}）` : ''}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </div>
            )}
            <div className="mb-2 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
              证据句子属于论文库，用于检索与引用，不会写入记忆。
            </div>
            {spans.map(sp => (
              <div key={sp.span_id} className="mb-3">
                <div className="mb-1 flex items-center gap-2 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                  {sp.section ? <span>{sp.section}</span> : null}
                  {sp.anchor ? <span className="truncate">{sp.anchor}</span> : null}
                </div>
                <div className="text-sm leading-relaxed" style={{ color: 'var(--td-text-color-primary)' }}>
                  {sp.text}
                </div>
                {citationsBySpan.get(sp.span_id)?.map(({ citation, refs }) => (
                  <div key={citation.citation_id} className="mt-1 flex flex-wrap items-center gap-1">
                    <span className="text-[10px]" style={{ color: 'var(--td-text-color-placeholder)' }}>
                      引用 {citation.marker}
                    </span>
                    {refs.slice(0, 3).map(r => (
                      <button
                        key={r.ref_key}
                        type="button"
                        onClick={() => jumpToReference(r.ref_key)}
                        className="max-w-[260px] truncate rounded px-1.5 py-0.5 text-[10px] transition-colors hover:bg-[var(--tc-hover-chrome)]"
                        style={{
                          backgroundColor: 'var(--tc-surface-chrome)',
                          color: r.matched_paper_id
                            ? 'var(--td-brand-color)'
                            : 'var(--td-text-color-secondary)',
                        }}
                        title={r.raw}
                      >
                        [{r.ref_key}] {r.raw}
                      </button>
                    ))}
                  </div>
                ))}
              </div>
            ))}
            {references.length > 0 && (
              <section
                className="mt-6 border-t pt-4"
                style={{ borderColor: 'var(--tc-divider)' }}
                data-paper-references
              >
                <span className="tc-eyebrow mb-2 block">REFERENCES / 文末条目</span>
                <div className="flex flex-col gap-2">
                  {references.map(r => (
                    <div
                      key={r.ref_key}
                      id={`paper-ref-${r.ref_key}`}
                      className="rounded-lg border p-2"
                      style={{
                        borderColor: 'var(--tc-divider)',
                        backgroundColor: 'var(--tc-surface-chrome)',
                      }}
                    >
                      <div className="flex items-start gap-2">
                        <span
                          className="shrink-0 text-caption tabular-nums"
                          style={{ color: 'var(--td-text-color-placeholder)' }}
                        >
                          [{r.ordinal}]
                        </span>
                        <div className="min-w-0 flex-1">
                          <div
                            className="text-caption leading-relaxed"
                            style={{ color: 'var(--td-text-color-secondary)' }}
                          >
                            {r.raw}
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px]">
                            {r.year ? (
                              <span style={{ color: 'var(--td-text-color-placeholder)' }}>{r.year}</span>
                            ) : null}
                            {r.doi ? (
                              <span className="truncate" style={{ color: 'var(--td-text-color-placeholder)' }}>
                                DOI: {r.doi}
                              </span>
                            ) : null}
                            {r.matched_paper_id && onOpenPaper ? (
                              <button
                                type="button"
                                onClick={() => onOpenPaper(r.matched_paper_id!)}
                                className="rounded px-1.5 py-0.5 transition-colors hover:bg-[var(--tc-hover-chrome)]"
                                style={{
                                  color: 'var(--td-brand-color)',
                                  backgroundColor: 'var(--td-brand-color-light)',
                                }}
                              >
                                打开本地全文
                              </button>
                            ) : (
                              <span style={{ color: 'var(--td-text-color-placeholder)' }}>
                                {r.match_status === 'ambiguous' ? '可能匹配本地论文' : '无本地全文'}
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </>
        )}
      </div>
    </div>
  );
}
