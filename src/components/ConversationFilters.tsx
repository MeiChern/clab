import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { Check, ListFilter, Search, X } from 'lucide-react';
import { conversationAgentLabel, conversationProjectKey, UNASSIGNED_CONVERSATION_PROJECT } from '../../shared/conversation-agent';

export interface ConversationScope {
  agent: string;
  project: string;
}

type Dimension = keyof ConversationScope;
type Option = { value: string; name: string; path?: string };

function projectName(path: string) {
  return path === UNASSIGNED_CONVERSATION_PROJECT
    ? '未指定项目'
    : path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;
}

export function conversationProjectOptions(projects: Array<string | null | undefined>) {
  const options = new Map<string, string>();
  for (const path of projects) if (path) options.set(conversationProjectKey(path), path);
  return [...options.values()];
}

export function ConversationFilterChips({ scope, onChange }: {
  scope: ConversationScope;
  onChange: (scope: ConversationScope) => void;
}) {
  const chips: Array<{ key: Dimension; label: string; value: string }> = [];
  if (scope.agent) chips.push({ key: 'agent', label: conversationAgentLabel(scope.agent), value: scope.agent });
  if (scope.project) chips.push({ key: 'project', label: projectName(scope.project), value: scope.project });
  if (chips.length === 0) return null;
  return (
    <div className="flex shrink-0 flex-wrap gap-1.5 px-3 py-1" data-conversation-filter-chips>
      {chips.map(({ key, label, value }) => (
        <button type="button" key={key} onClick={() => onChange({ ...scope, [key]: '' })}
          aria-label={`清除筛选 ${label}`}
          title={key === 'project' && value !== UNASSIGNED_CONVERSATION_PROJECT ? value : label}
          className="flex max-w-full items-center gap-1 rounded-md bg-[var(--tc-sidebar-accent-fill)] py-0.5 pl-1.5 pr-1 text-caption text-[var(--tc-sidebar-accent)] hover:brightness-95">
          <span className="min-w-0 truncate">{label}</span>
          <X size={12} aria-hidden="true" className="shrink-0" />
        </button>
      ))}
    </div>
  );
}

export function ConversationFilters({ scope, agents, projects, onChange }: {
  scope: ConversationScope;
  agents: string[];
  projects: string[];
  onChange: (scope: ConversationScope) => void;
}) {
  const [open, setOpen] = useState(false);
  const [dimension, setDimension] = useState<Dimension>('agent');
  const [query, setQuery] = useState('');
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  const active = Boolean(scope.agent || scope.project);

  useEffect(() => {
    if (!open) return;
    const dismissOutside = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && !trigger.current?.contains(target) && !panel.current?.contains(target)) setOpen(false);
    };
    const dismissOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener('pointerdown', dismissOutside);
    document.addEventListener('focusin', dismissOutside);
    document.addEventListener('keydown', dismissOnEscape);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside);
      document.removeEventListener('focusin', dismissOutside);
      document.removeEventListener('keydown', dismissOnEscape);
    };
  }, [open]);

  const apply = (next: ConversationScope) => {
    onChange(next);
    setOpen(false);
    trigger.current?.focus();
  };

  const options: Option[] = [];
  if (open && dimension === 'agent') {
    options.push({ value: '', name: '不限 Agent' });
    for (const agent of new Set([...agents, scope.agent].filter(Boolean))) {
      options.push({ value: agent, name: conversationAgentLabel(agent) });
    }
  } else if (open) {
    options.push({ value: '', name: '不限项目' }, { value: UNASSIGNED_CONVERSATION_PROJECT, name: '未指定项目' });
    const paths = conversationProjectOptions([...projects, scope.project === UNASSIGNED_CONVERSATION_PROJECT ? '' : scope.project]);
    const names = new Map<string, number>();
    for (const path of paths) {
      const name = projectName(path);
      names.set(name, (names.get(name) ?? 0) + 1);
    }
    for (const path of paths) {
      const name = projectName(path);
      options.push({ value: path, name, path: names.get(name)! > 1 ? path : undefined });
    }
  }

  const needle = query.trim().toLowerCase();
  const visible = dimension === 'project' && needle
    ? options.filter(option => option.value && (option.name.toLowerCase().includes(needle) || option.value.toLowerCase().includes(needle)))
    : options;

  const moveOptionFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const buttons = Array.from(event.currentTarget.querySelectorAll('button'));
    const index = buttons.findIndex(button => button === event.target);
    if (index < 0) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
      : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next]?.focus();
  };

  return (
    <>
      <button type="button" ref={trigger} aria-label="筛选会话" title="按 Agent 或项目筛选"
        aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined}
        onClick={() => {
          if (!open) {
            setDimension(scope.project && !scope.agent ? 'project' : 'agent');
            setQuery('');
          }
          setOpen(!open);
        }}
        className={`grid size-7 shrink-0 place-items-center rounded-md hover:bg-[var(--tc-fill-hover)]${active || open
          ? ' bg-[var(--tc-sidebar-accent-fill)] text-[var(--tc-sidebar-accent)]'
          : ' text-[var(--td-text-color-secondary)]'}`}
        data-conversation-filter-toggle>
        <ListFilter size={15} strokeWidth={1.6} aria-hidden="true" />
      </button>
      {open && (
        <div id={id} ref={panel} role="dialog" aria-label="筛选会话" data-conversation-filters
          className="absolute inset-x-3 top-full z-40 mt-1.5 flex max-h-[min(22rem,52vh)] flex-col overflow-hidden rounded-xl border border-[var(--tc-edge)] bg-[var(--tc-surface-raised)] p-1.5 shadow-popup">
          <div className="flex shrink-0 items-center gap-1.5 px-1 pb-1.5">
            {(['agent', 'project'] as const).map(key => (
              <button type="button" key={key} autoFocus={key === dimension} aria-pressed={key === dimension}
                onClick={() => { setDimension(key); setQuery(''); }}
                className={`h-7 rounded-md px-2.5 text-caption${key === dimension
                  ? ' bg-[var(--tc-sidebar-accent-fill)] text-[var(--tc-sidebar-accent)]'
                  : ' text-[var(--td-text-color-secondary)] hover:bg-[var(--tc-fill-hover)]'}`}>
                {key === 'agent' ? 'Agent' : '项目'}
              </button>
            ))}
            {active && <button type="button" onClick={() => apply({ agent: '', project: '' })}
              className="ml-auto rounded-md px-2 py-1 text-caption text-[var(--td-text-color-secondary)] hover:bg-[var(--tc-fill-hover)]">清除</button>}
          </div>
          {dimension === 'project' && (
            <div className="mb-1.5 flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-[var(--tc-fill-hover)] px-2 text-[var(--td-text-color-secondary)]">
              <Search size={13} aria-hidden="true" className="shrink-0" />
              <input value={query} onChange={event => setQuery(event.target.value)}
                placeholder="搜索项目" aria-label="搜索项目"
                className="min-w-0 flex-1 bg-transparent text-caption text-[var(--td-text-color-primary)] outline-none" />
            </div>
          )}
          <div className="min-h-0 overflow-y-auto overscroll-contain" onKeyDown={moveOptionFocus} key={dimension}>
            {visible.map(option => {
              const selected = scope[dimension] === option.value;
              return (
                <button type="button" key={option.value} onClick={() => apply({ ...scope, [dimension]: option.value })}
                  aria-pressed={selected} title={dimension === 'project' ? option.value : undefined}
                  className={`flex min-h-8 w-full items-center gap-2 rounded-md px-2 py-1 text-left text-body${selected
                    ? ' bg-[var(--tc-sidebar-accent-fill)] text-[var(--tc-sidebar-accent)]'
                    : ' text-[var(--td-text-color-primary)] hover:bg-[var(--tc-fill-hover)]'}`}>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{option.name}</span>
                    {option.path && <span className="block truncate text-caption text-[var(--td-text-color-secondary)]">{option.path}</span>}
                  </span>
                  {selected && <Check size={14} aria-hidden="true" className="shrink-0" />}
                </button>
              );
            })}
            {visible.length === 0 && <p className="px-2 py-3 text-caption text-[var(--td-text-color-secondary)]">没有匹配的项目</p>}
          </div>
        </div>
      )}
    </>
  );
}
