import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { FolderKanban, Plus, RefreshCw, Search, FolderOpen, Check, ListFilter, X } from 'lucide-react';
import { EmptyState } from './EmptyState';
import type { Project } from '../types';
import { hasNativeDialogs } from '../workspace';
import { conversationAgentLabel } from '../../shared/conversation-agent';

const PROJECT_SORTS = [
  { value: 'recent', label: '最近活动' },
  { value: 'sessions', label: '会话数量' },
  { value: 'name', label: '项目名称' },
] as const;
const PROJECT_FILTERS = [
  { value: 'all', label: '全部项目' },
  { value: 'managed', label: '工作项目' },
  { value: 'archive', label: '从本机历史发现' },
  { value: 'memory', label: '有项目记忆' },
] as const;

export interface ProjectListView {
  keyword: string;
  sort: typeof PROJECT_SORTS[number]['value'];
  filter: typeof PROJECT_FILTERS[number]['value'];
  agent: string;
}

export const DEFAULT_PROJECT_LIST_VIEW: ProjectListView = { keyword: '', sort: 'recent', filter: 'all', agent: '' };
const projectNameOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

interface ProjectPanelProps {
  projects: Project[];
  view: ProjectListView;
  onViewChange: (view: ProjectListView) => void;
  loading: boolean;
  error: string | null;
  selectedId: string | null;
  onSelect: (id: string) => void;
  /**
   * 添加项目。传 `cwd` 表示用户手输了路径；不传表示走原生目录对话框。
   * 两种入口都要有 —— 浏览器开发态 / 验证脚本里没有 `window.clab`，
   * 只留原生对话框的话，添加功能在那些环境下完全不可用（点一下毫无反应）。
   */
  onAdd: (cwd?: string) => void | Promise<void>;
  onRefresh: () => void;
  compact?: boolean;
}

/**
 * 项目列表栏（A117）。
 *
 * ## 它和「聊天」栏是什么关系
 *
 * 会话列表栏回答「我最近跟谁说过话」，按**时间**排；这一栏回答「我在哪些
 * 目录下干过活」，按**目录**分组。同一批会话，两种组织方式 —— 所以两栏
 * 宽度、底色、圆角完全一致（`--tc-sidebar-width` / chrome / column-radius），
 * 切换时视觉不跳。
 *
 * 顶部工具栏放搜索、筛选、刷新和添加项目。
 */
export function ProjectPanel({
  projects,
  view,
  onViewChange,
  loading,
  error,
  selectedId,
  onSelect,
  onAdd,
  onRefresh,
  compact = false,
}: ProjectPanelProps) {
  const { keyword, sort, filter, agent } = view;
  const filtered = filter !== 'all' || !!agent;
  const list = useRef<HTMLDivElement>(null);
  /**
   * 手输路径的内联表单。
   *
   * 有原生对话框时「+」直接开对话框；没有时（浏览器开发态、验证脚本）
   * 展开这个表单 —— 否则那颗按钮点下去什么都不会发生，是假控件。
   */
  const [adding, setAdding] = useState(false);
  const [draftPath, setDraftPath] = useState('');
  const native = hasNativeDialogs();

  const startAdd = () => {
    if (native) void onAdd();
    else { setAdding(true); setDraftPath(''); }
  };

  const submitAdd = () => {
    const p = draftPath.trim();
    if (!p) return;
    void onAdd(p);
    setAdding(false);
    setDraftPath('');
  };

  const visible = useMemo(() => {
    const k = keyword.trim().toLowerCase();
    const matching = projects.filter(project => {
      if (agent && !project.agents.includes(agent)) return false;
      if (filter === 'managed' && !project.managed) return false;
      if (filter === 'archive' && project.managed) return false;
      if (filter === 'memory' && !project.memory?.exists) return false;
      return !k || project.name.toLowerCase().includes(k) || project.path.toLowerCase().includes(k);
    });
    if (sort === 'sessions') matching.sort((a, b) => b.sessionCount - a.sessionCount);
    if (sort === 'name') matching.sort((a, b) => projectNameOrder.compare(a.name, b.name));
    // 项目接口已经按最近活动排序，其他排序的同值项也沿用该顺序。
    return matching;
  }, [projects, keyword, sort, filter, agent]);

  useEffect(() => {
    if (list.current) list.current.scrollTop = 0;
  }, [keyword, sort, filter, agent]);

  const visibleSessions = visible.reduce((n, p) => n + p.sessionCount, 0);

  return (
    <div
      className={`flex flex-col ${compact ? 'w-full' : 'shrink-0'}`}
      style={{
        backgroundColor: 'var(--tc-surface-chrome)',
        width: compact ? undefined : 'var(--tc-sidebar-width)',
        borderRadius: 'var(--tc-column-radius)',
      }}
      data-project-panel
    >
      <header className="relative flex shrink-0 items-center justify-end gap-1 px-3 py-2">
        {projects.length > 0 && (
          <div className="tc-sidebar-search flex h-9 min-w-0 flex-1 items-center gap-2 px-3">
            <Search size={14} className="shrink-0 text-[var(--td-text-color-placeholder)]" aria-hidden="true" />
            <input
              value={keyword}
              onChange={e => onViewChange({ ...view, keyword: e.target.value })}
              placeholder="搜索项目或路径"
              aria-label="搜索项目或路径"
              className="min-w-0 flex-1 bg-transparent text-body text-[var(--td-text-color-primary)] outline-none"
              data-project-search
            />
          </div>
        )}
        {projects.length > 0 && <ProjectListControls projects={projects} view={view} onChange={onViewChange} />}
        <button
          type="button"
          onClick={onRefresh}
          title="刷新项目列表"
          aria-label="刷新项目列表"
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors hover:bg-[var(--tc-hover-chrome)]"
          style={{ color: 'var(--td-text-color-secondary)' }}
          data-project-refresh
        >
          <RefreshCw size={15} className={loading ? 'animate-spin' : undefined} />
        </button>
        <button
          type="button"
          onClick={startAdd}
          title="添加项目（选一个目录）"
          aria-label="添加项目"
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors hover:bg-[var(--tc-hover-chrome)]"
          style={{ color: 'var(--td-text-color-secondary)' }}
          data-project-add
        >
          <Plus size={17} />
        </button>
      </header>

      {/* 手输路径的内联表单（无原生对话框时出现） */}
      {adding && (
        <div className="shrink-0 px-3 pb-2 pt-2" data-project-add-form>
          <div className="flex items-center gap-1.5">
            <input
              autoFocus
              value={draftPath}
              onChange={e => setDraftPath(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') submitAdd();
                if (e.key === 'Escape') { setAdding(false); setDraftPath(''); }
              }}
              placeholder={window.location.hostname.endsWith('.localhost') ? '远程目录或 Git 仓库地址' : '目录绝对路径'}
              className="min-w-0 flex-1 rounded-lg px-2.5 py-1.5 text-body outline-none"
              style={{
                color: 'var(--td-text-color-primary)',
                backgroundColor: 'var(--td-bg-color-component)',
                border: '1px solid var(--tc-edge-strong)',
              }}
              data-project-path-input
            />
            <button
              type="button"
              onClick={submitAdd}
              aria-label="确认添加"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md hover:bg-[var(--tc-hover-chrome)]"
              style={{ color: 'var(--td-brand-color)' }}
              data-project-add-confirm
            >
              <Check size={15} />
            </button>
            <button
              type="button"
              onClick={() => { setAdding(false); setDraftPath(''); }}
              aria-label="取消添加"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md hover:bg-[var(--tc-hover-chrome)]"
              style={{ color: 'var(--td-text-color-secondary)' }}
            >
              <X size={15} />
            </button>
          </div>
        </div>
      )}

      <div ref={list} className="min-h-0 flex-1 overflow-y-auto px-2 pb-3" data-project-list>
        {error ? (
          <p className="px-3 py-6 text-body" style={{ color: 'var(--td-error-color)' }}>{error}</p>
        ) : loading && projects.length === 0 ? (
          <p className="px-3 py-6 text-body" style={{ color: 'var(--td-text-color-placeholder)' }}>正在读取项目…</p>
        ) : projects.length === 0 ? (
          /* 空态：说清「项目是怎么来的」，否则用户会以为要先「新建项目」再聊天。
             实际是「取或建」—— 选一个目录就是建项目。
             S4-1 / 共性 3：改用统一 EmptyState 组件并在栏内垂直居中；
             S4-2：按钮与引导统一动词「选择目录」（原「输入目录路径」）。
             浏览器开发态没有原生对话框，点它会展开下方那条手输表单，
             表单自己的 placeholder 会交代要填什么。 */
          <div className="flex min-h-full items-center justify-center" data-project-empty>
            <EmptyState
              icon={FolderKanban}
              title="还没有项目"
              description="本机会话导入后，工作目录会出现在这里。也可以选一个目录添加工作项目。"
              action="选择目录"
              actionIcon={FolderOpen}
              onAction={startAdd}
            />
          </div>
        ) : visible.length === 0 ? (
          <div className="px-3 py-6" data-project-search-empty>
            <p className="text-body" style={{ color: 'var(--td-text-color-placeholder)' }}>
              {keyword.trim() ? `没有匹配「${keyword.trim()}」的项目` : '没有符合筛选条件的项目'}
            </p>
            <button
              type="button"
              onClick={() => onViewChange({ ...DEFAULT_PROJECT_LIST_VIEW, sort })}
              className="mt-1.5 inline-flex text-caption underline"
              style={{ color: 'var(--td-brand-color)' }}
              data-project-clear-search
            >
              {!filtered ? '清除搜索' : keyword.trim() ? '清除搜索与筛选' : '清除筛选'}
            </button>
          </div>
        ) : (
          visible.map(p => {
            const active = p.id === selectedId;
            return (
              <button
                key={p.id}
                type="button"
                onClick={() => onSelect(p.id)}
                aria-current={active ? 'page' : undefined}
                className={`tc-list-item mb-0.5 flex w-full items-center gap-2.5 px-2.5 py-2 text-left${active ? ' is-active' : ''}`}
                data-project-row={p.id}
              >
                <span aria-hidden="true" className="tc-project-icon flex size-[34px] shrink-0 items-center justify-center rounded-lg">
                  <FolderKanban size={16} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className="tc-sidebar-row-title truncate text-body font-medium">
                      {p.name}
                    </span>
                    {/* 有项目记忆才点这一颗 —— 它是「这个目录有自己的规矩」的
                        唯一视觉线索，比多一行字省地方。 */}
                    {p.memory?.exists && (
                      <span
                        title={`有项目记忆（${p.memory.coreTokens}/${p.memory.coreBudget} tokens）`}
                        className="h-1.5 w-1.5 shrink-0 rounded-full"
                        style={{ backgroundColor: 'var(--td-brand-color)' }}
                        data-project-memory-dot
                      />
                    )}
                  </span>
                  <span
                    className="mt-0.5 block truncate text-caption"
                    style={{ color: 'var(--td-text-color-secondary)' }}
                    title={p.path}
                  >
                    {p.path}
                  </span>
                </span>
                <span
                  className="shrink-0 self-start pt-0.5 text-caption tabular-nums"
                  style={{ color: 'var(--td-text-color-secondary)' }}
                  data-project-count
                >
                  {p.sessionCount}
                </span>
              </button>
            );
          })
        )}
      </div>

      {/* 页脚：一句话交代「这一栏和聊天栏是什么关系」，顺带给个总数 */}
      {projects.length > 0 && (
        <div
          className="shrink-0 px-4 py-2 text-caption"
          style={{
            color: 'var(--td-text-color-placeholder)',
            borderTop: '1px solid var(--tc-divider)',
          }}
        >
          {visible.length < projects.length ? `${visible.length} / ${projects.length}` : projects.length} 个项目 · {visibleSessions} 个会话
        </div>
      )}
    </div>
  );
}

function ProjectListControls({ projects, view, onChange }: {
  projects: Project[];
  view: ProjectListView;
  onChange: (view: ProjectListView) => void;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const customized = view.sort !== 'recent' || view.filter !== 'all' || !!view.agent;
  const agentOptions = useMemo(() => {
    const agents = new Set(projects.flatMap(project => project.agents));
    if (view.agent) agents.add(view.agent);
    return [...agents].map(value => ({ value, label: conversationAgentLabel(value) }))
      .sort((a, b) => projectNameOrder.compare(a.label, b.label));
  }, [projects, view.agent]);

  useEffect(() => {
    if (!open) return;
    const dismissOutside = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && !trigger.current?.contains(target) && !panel.current?.contains(target)) {
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', dismissOutside);
    document.addEventListener('focusin', dismissOutside);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside);
      document.removeEventListener('focusin', dismissOutside);
    };
  }, [open]);

  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };

  return (
    <>
      <button
        type="button"
        ref={trigger}
        title="排序与筛选项目"
        aria-label={customized ? '排序与筛选项目（已调整）' : '排序与筛选项目'}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
        onKeyDown={event => {
          if (open && event.key === 'Escape') {
            event.stopPropagation();
            close();
          }
        }}
        className={`grid size-8 shrink-0 place-items-center rounded-lg hover:bg-[var(--tc-hover-chrome)] ${open || customized
          ? 'bg-[var(--tc-fill-selected)] text-[var(--tc-sidebar-accent)]'
          : 'text-[var(--td-text-color-secondary)]'}`}
        data-project-list-controls
      >
        <ListFilter size={16} strokeWidth={1.6} aria-hidden="true" />
      </button>
      {open && (
        <div
          id={id}
          ref={panel}
          role="dialog"
          aria-label="排序与筛选项目"
          onKeyDown={event => {
            if (event.key !== 'Escape') return;
            event.stopPropagation();
            close();
          }}
          className="absolute right-3 top-full z-40 mt-1 max-h-[min(26rem,65vh)] w-64 max-w-[calc(100%_-_1.5rem)] overflow-y-auto overscroll-contain rounded-xl border border-[var(--tc-edge)] bg-[var(--tc-surface-raised)] p-1.5 shadow-popup"
        >
          {([
            { key: 'sort', label: '排序', options: PROJECT_SORTS },
            { key: 'filter', label: '筛选', options: PROJECT_FILTERS },
            { key: 'agent', label: 'Agent', options: agentOptions.length ? [{ value: '', label: '不限 Agent' }, ...agentOptions] : [] },
          ] as const).map(group => (
            group.options.length > 0 && <fieldset key={group.key} className="m-0 min-w-0 border-0 p-0 pb-2">
              <legend className="px-2 py-1 text-caption text-[var(--td-text-color-secondary)]">{group.label}</legend>
              <div className="flex flex-wrap gap-1 px-1">
                {group.options.map(option => {
                  const checked = option.value === view[group.key];
                  return (
                    <label key={option.value} title={option.label}
                      className={`flex min-h-8 min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-body [&:has(:focus-visible)]:outline [&:has(:focus-visible)]:outline-1 [&:has(:focus-visible)]:outline-[var(--td-brand-color)] ${checked
                        ? 'bg-[var(--tc-fill-selected)] text-[var(--tc-sidebar-accent)]'
                        : 'text-[var(--td-text-color-primary)] hover:bg-[var(--tc-fill-hover)]'}`}>
                      <input type="radio" name={`${id}-${group.key}`} className="sr-only"
                        checked={checked} autoFocus={group.key === 'sort' && checked}
                        onChange={() => onChange({ ...view, [group.key]: option.value })} />
                      <span className="truncate">{option.label}</span>
                      {checked && <Check size={14} aria-hidden="true" className="shrink-0" />}
                    </label>
                  );
                })}
              </div>
            </fieldset>
          ))}
          {customized && (
            <button type="button" onClick={() => {
              onChange({ ...DEFAULT_PROJECT_LIST_VIEW, keyword: view.keyword });
              close();
            }} className="mt-1 w-full rounded-md px-2 py-1.5 text-left text-caption text-[var(--td-text-color-secondary)] hover:bg-[var(--tc-fill-hover)]">
              恢复默认
            </button>
          )}
        </div>
      )}
    </>
  );
}
