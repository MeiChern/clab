import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronRight, Folder, Search } from 'lucide-react';
import { api } from '../api';
import { dirName, hasNativeDialogs, pickDirectory } from '../workspace';

type ProjectChoice = { path: string; name: string };

export function GroupWorkspaceSetting({ cwd, onSave, children }: {
  cwd?: string;
  onSave: (path: string) => Promise<void>;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(cwd ?? '');
  const [projects, setProjects] = useState<ProjectChoice[]>([]);
  const [loadingProjects, setLoadingProjects] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [listError, setListError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pickerId = useId();
  const pickerButton = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const filter = query.trim().toLowerCase();
  const matches = pickerOpen ? projects.filter(project => !filter ||
    `${project.name} ${project.path}`.toLowerCase().includes(filter)) : [];

  useEffect(() => { if (pickerOpen) search.current?.focus({ preventScroll: true }); }, [pickerOpen]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setListError(false);
    setLoadingProjects(true);
    void api.get('/api/projects', { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error();
      const { projects } = await response.json();
      if (!controller.signal.aborted) setProjects(projects ?? []);
    }).catch(() => { if (!controller.signal.aborted) setListError(true); })
      .finally(() => { if (!controller.signal.aborted) setLoadingProjects(false); });
    return () => controller.abort();
  }, [open]);

  function closePicker() {
    setPickerOpen(false);
    pickerButton.current?.focus({ preventScroll: true });
  }

  function selectProject(path: string) {
    setDraft(path);
    setError('');
    closePicker();
  }

  async function save() {
    const path = draft.trim();
    if (path && !/^(?:[a-z]:[\\/]|\/|\\\\[^\\]+\\[^\\]+)/i.test(path)) {
      setError('请输入原主机上的完整文件夹路径。');
      return;
    }
    setBusy(true);
    setError('');
    try {
      await onSave(path);
      setOpen(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存失败，请重试。');
    } finally {
      setBusy(false);
    }
  }

  return <div>
    <button type="button" className="group-setting-row" aria-expanded={open} disabled={busy}
      onClick={() => { setDraft(cwd ?? ''); setError(''); setPickerOpen(false); setQuery(''); setOpen(!open); }}>
      <Folder size={16} aria-hidden="true" /><span>工作目录</span>
      <small className="max-w-[48%] truncate" title={cwd}>{cwd ? dirName(cwd) || cwd : '未绑定'}</small>
      <ChevronRight size={14} aria-hidden="true" className="group-setting-chevron" />
    </button>
    {open && <form className="group-setting-content group-workspace-form" onSubmit={event => { event.preventDefault(); void save(); }}>
      <div className="flex items-end gap-2">
        <label className="block min-w-0 flex-1">原主机文件夹
          <input className="tc-input mt-1 block h-8 w-full min-w-0 px-2" value={draft} title={draft} placeholder="输入完整路径"
            disabled={busy} onChange={event => { setDraft(event.target.value); setError(''); }} />
        </label>
        {hasNativeDialogs() && <button type="button" className="tc-btn-secondary" disabled={busy}
          onClick={async () => { const path = await pickDirectory(); if (path) { setDraft(path); setError(''); } }}>浏览…</button>}
      </div>
      <button ref={pickerButton} type="button" className="group-workspace-picker-button" disabled={busy}
        aria-expanded={pickerOpen} aria-controls={pickerId} onClick={() => { setQuery(''); setPickerOpen(!pickerOpen); }}>
        <ChevronRight size={14} aria-hidden="true" />选择已有项目
      </button>
      {pickerOpen && <div id={pickerId} className="group-workspace-picker" onKeyDown={event => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closePicker(); }
      }}>
        <div className="group-workspace-search">
          <Search size={14} aria-hidden="true" />
          <input ref={search} type="search" value={query} onChange={event => setQuery(event.currentTarget.value)}
            aria-label="搜索项目或路径" placeholder="搜索项目或路径" onKeyDown={event => {
              if (event.key !== 'Enter') return;
              event.preventDefault();
              if (matches.length === 1) selectProject(matches[0].path);
            }} />
        </div>
        {listError ? <p role="status">项目列表暂不可用，可直接输入路径。</p>
          : loadingProjects && projects.length === 0 ? <p role="status">正在读取项目…</p>
          : matches.length === 0 ? <p role="status">{filter ? '没有匹配的项目。' : '还没有项目。'}</p>
          : <ul className="group-worktree-list" aria-label="已有项目">
            {matches.map(project => <li key={project.path} className="min-w-0">
              <button type="button" aria-pressed={project.path === draft} title={project.path} onClick={() => selectProject(project.path)}>
                <span>
                  <strong className="block truncate">{project.name}</strong>
                  <small>{project.path}</small>
                </span>
                {project.path === draft && <Check size={14} aria-hidden="true" className="shrink-0" />}
              </button>
            </li>)}
          </ul>}
      </div>}
      {error && <p role="alert" className="text-[var(--td-error-color)]">{error}</p>}
      <div className="flex justify-end">
        <button type="submit" className="tc-btn-brand" disabled={busy || draft.trim() === (cwd ?? '')}>
          {busy ? '保存中…' : !draft.trim() && cwd ? '解除绑定' : '保存文件夹'}
        </button>
      </div>
    </form>}
    {open && children}
  </div>;
}
