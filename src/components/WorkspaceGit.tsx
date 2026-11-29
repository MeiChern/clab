import { EnumSelect } from './EnumSelect';
import { SettingDisclosure } from './SettingDisclosure';
import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { GitWorkspaceOverview, WorkspaceFileDiff } from '../../shared/worktree-review';
import { api } from '../api';
import { ConfirmDialog } from './ConfirmDialog';
import { PullRequestReview } from './PullRequestReview';
import { WorkspaceIndexReview } from './WorkspaceIndexReview';

const button = 'tc-btn-secondary';

async function request<T>(url: string, body?: object): Promise<T> {
  const response = body ? await api.post(url, { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    : await api.get(url, { cache: 'no-store' });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || '无法读取 Git 改动');
  return result;
}

export function WorkspaceGit({ base, fileDraft = false, legacy = false, onBranchChanged }: {
  base: string;
  fileDraft?: boolean;
  legacy?: boolean;
  onBranchChanged: () => void;
}) {
  const [info, setInfo] = useState<GitWorkspaceOverview>();
  const [file, setFile] = useState<WorkspaceFileDiff>();
  const [summary, setSummary] = useState<{ status: string; diff: string; truncated: boolean }>();
  const [branch, setBranch] = useState('');
  const [commit, setCommit] = useState<{ sha: string; patch: string; truncated: boolean }>();
  const [message, setMessage] = useState('');
  const [confirmBranch, setConfirmBranch] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const fileOf = (path: string) => request<WorkspaceFileDiff>(base + '/file?path=' + encodeURIComponent(path));
  async function read(path?: string) {
    const current = await request<GitWorkspaceOverview>(base + '/status');
    setInfo(current);
    setSummary(undefined);
    setFile(path && (current.stagedFiles.includes(path) || current.unstagedFiles.includes(path)) ? await fileOf(path) : undefined);
  }

  async function refresh() {
    setBusy(true); setError(''); setNotice('');
    setCommit(undefined);
    try { await read(file?.path); }
    catch (error) {
      setError((error as Error).message);
      setInfo(undefined); setFile(undefined);
      if (legacy) setSummary(await request<{ status: string; diff: string; truncated: boolean }>(base).catch(() => undefined));
    } finally { setBusy(false); }
  }
  useEffect(() => { void refresh(); }, [base]);

  async function select(path: string) {
    setError(''); setBusy(true); setFile(undefined);
    try { setFile(await fileOf(path)); }
    catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }

  async function showCommit(sha: string) {
    setError(''); setBusy(true); setCommit(undefined);
    try {
      const diff = await request<{ patch: string; truncated: boolean }>(base + '/commits/' + sha);
      setCommit({ sha, ...diff });
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }

  async function act(action: 'stage' | 'unstage' | 'commit' | 'switch', hunkId?: string) {
    if (!info || busy || (action === 'switch' && fileDraft)) return;
    const indexAction = action === 'stage' || action === 'unstage';
    setBusy(true); setError(''); setNotice(''); setConfirmBranch(false);
    try {
      await request(base + '/' + action, indexAction
        ? { path: file?.path, revision: file?.revision, hunkId }
        : { revision: info.revision, message, branch });
      if (action === 'switch') { onBranchChanged(); setBranch(''); setCommit(undefined); }
      if (action === 'commit') { setMessage(''); setNotice('已提交暂存区'); }
      await read(action === 'switch' ? undefined : file?.path);
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }

  const changed = !!(info?.unstagedFiles.length || info?.stagedFiles.length);
  return <div className="min-h-0 min-w-0 flex-1 space-y-3 overflow-auto p-3">
    <div className="flex flex-wrap items-center gap-2">
      <button className={button} type="button" disabled={busy} onClick={() => void refresh()}>
        <RefreshCw size={14} />刷新 Git 改动
      </button>
      {info && <span className="break-all text-caption">{info.branch || '游离 HEAD'} · {info.head.slice(0, 8) || '尚无提交'}</span>}
    </div>
    {error && <p role="alert" className="text-caption text-[var(--td-error-color)]">{error}</p>}
    {notice && <p role="status" className="text-caption">{notice}</p>}
    {summary && <pre className="overflow-auto rounded-lg bg-[var(--tc-surface-chrome)] p-3 text-caption">
      {summary.status}{'\n'}{summary.diff}{summary.truncated ? '\n其余改动可在终端查看。' : ''}
    </pre>}
    {info && <>
      {info.conflicted && <p className="text-caption">工作区有 Git 冲突，可在终端中处理。</p>}
      {!changed && <p className="text-caption">当前没有未提交的改动。</p>}
      <WorkspaceIndexReview changes={info} busy={busy} file={file} onSelect={path => void select(path)}
        onStage={info.conflicted ? undefined : (action, hunkId) => void act(action, hunkId)} />
      {!!info.stagedFiles.length && !info.conflicted && <form className="flex flex-wrap items-end gap-2"
        onSubmit={event => { event.preventDefault(); void act('commit'); }}>
        <label className="min-w-[12rem] flex-1 text-caption">提交信息
          <input className="tc-input block w-full px-2 py-1" maxLength={256} value={message}
            onChange={event => setMessage(event.currentTarget.value)} />
        </label>
        <button className={button} type="submit" disabled={busy || !message.trim()}>提交暂存区</button>
      </form>}
      <SettingDisclosure label="分支和提交" className="text-caption">
        <div className="flex flex-wrap items-center gap-2">
          <EnumSelect label="本地分支" size="compact" value={branch} disabled={busy} onChange={setBranch}
            options={[{ value: '', label: '选择本地分支' },
              ...info.branches.filter(name => name !== info.branch).map(value => ({ value, label: value }))]} />
          <button className={button} type="button" disabled={busy || !branch || changed || fileDraft}
            onClick={() => setConfirmBranch(true)}>切换分支</button>
        </div>
        {(changed || fileDraft) && <p>请先处理工作区改动和编辑器草稿。</p>}
        <ul className="max-h-48 space-y-1 overflow-auto">
          {info.commits.map(commit => <li key={commit.sha} className="break-words">
            <button type="button" className="text-left underline" disabled={busy} onClick={() => void showCommit(commit.sha)}>
              <code>{commit.sha.slice(0, 8)}</code> {commit.subject}
            </button>
          </li>)}
        </ul>
        {commit && <>
          <pre className="max-h-72 overflow-auto rounded-md bg-[var(--tc-fill-hover)] p-2">{commit.patch || '此提交没有文本差异。'}</pre>
          {commit.truncated && <p>其余改动可在终端查看。</p>}
        </>}
      </SettingDisclosure>
      {info.github && <PullRequestReview key={info.github} base={base + '/pull-requests'} repository={info.github} />}
    </>}
    <ConfirmDialog open={confirmBranch} title="切换工作区分支" confirmText="切换分支" confirmDisabled={busy || fileDraft}
      onCancel={() => setConfirmBranch(false)} onConfirm={() => void act('switch')}>
      <p>{info?.branch || '游离 HEAD'} → {branch}</p>
    </ConfirmDialog>
  </div>;
}
