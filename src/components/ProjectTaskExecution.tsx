import { EnumSelect } from './EnumSelect';
import { CompactButton } from './CompactButton';
import { useState } from 'react';
import { MessagePlugin } from 'tdesign-react';
import { GitBranch, Loader2 } from 'lucide-react';
import type { ProjectTask, RegisteredAgent } from '../types';
import type { ProjectTaskRun } from '../../shared/project-task';
import { copyText } from '../clipboard';
import { useVerifications } from '../hooks/useVerifications';
import { hasNativeDialogs, revealInFolder } from '../workspace';
import { TurnReviewButton } from './TurnReview';
import { WorktreeReview } from './WorktreeReview';
import { ImReplyBinding } from './ImReplyBinding';
import { FeatureDialog } from './FeatureDialog';

const labels = { running: '执行中', review: '待审查', failed: '未完成', accepted: '已验收' } as const;

function RunReview({ run }: { run: ProjectTaskRun }) {
  const { rows, reviewIds, refresh } = useVerifications(run.sessionId);
  if (!run.sessionId || !run.messageId) return null;
  const checks = rows.filter(row => row.message_id === run.messageId);
  const hasSnapshot = reviewIds.has(run.messageId);
  if (!hasSnapshot && !checks.length) return null;
  return <TurnReviewButton sessionId={run.sessionId} messageId={run.messageId} pending={false} hasSnapshot={hasSnapshot}
    rows={checks} onUpdated={() => void refresh()} />;
}

export function ProjectTaskExecution({ task, agents, onOpenSession, onMutate }: {
  task: ProjectTask;
  agents: RegisteredAgent[];
  onOpenSession: (sessionId: string) => void;
  onMutate: (path: string, init: RequestInit, fallback: string) => Promise<boolean>;
}) {
  const [showStart, setShowStart] = useState(false);
  const [agentId, setAgentId] = useState('');
  const [note, setNote] = useState('');
  const [fromPullRequest, setFromPullRequest] = useState(false);
  const [busy, setBusy] = useState(false);
  const [olderId, setOlderId] = useState('');
  const [showWorkspace, setShowWorkspace] = useState(false);
  const latest = task.runs[0];
  const selected = task.runs.find(run => run.id === olderId) ?? latest;
  const running = latest?.status === 'running';
  const base = `/api/tasks/${encodeURIComponent(task.id)}`;
  const agentName = (id: string) => agents.find(agent => agent.id === id)?.name ?? id;
  const ready = agents.filter(agent => agent.status.availability === 'ready');
  const startLabel = latest?.status === 'failed' ? '改派或续跑' : latest ? '继续修改' : '执行任务';

  async function act(url: string, body?: Record<string, string>) {
    setBusy(true);
    try {
      return await onMutate(url, { method: 'POST', body: body && JSON.stringify(body) }, '任务操作失败');
    } finally {
      setBusy(false);
    }
  }

  function openStart(initialNote = '') {
    setAgentId(ready.find(agent => agent.id === task.assigneeAgentId)?.id ?? ready[0]?.id ?? '');
    setNote(initialNote);
    setFromPullRequest(!!initialNote);
    setShowStart(true);
  }

  async function start() {
    if (!agentId || busy) return;
    if (await act(`${base}/run`, { agentId, note })) {
      setOlderId('');
      setShowWorkspace(false);
      setShowStart(false);
    }
  }

  return <div className="grid min-w-0 gap-2 pl-6 text-caption">
    {latest && <div className="flex flex-wrap items-center gap-x-2 gap-y-1" data-project-task-run-status={latest.status}>
      <strong>{labels[latest.status]}</strong>
      <span>{agentName(latest.agentId)}</span>
      {latest.progress && <span role="status">{latest.progress}</span>}
      {latest.status === 'failed' && latest.error &&
        <span className="break-words text-[var(--td-error-color)]">{latest.error}</span>}
    </div>}
    {task.runs.length > 1 && <div className="flex flex-wrap items-center gap-2">
      <span>执行记录</span>
      <EnumSelect label="执行记录" size="compact" value={selected?.id ?? ''} onChange={value => {
        setOlderId(value === latest.id ? '' : value);
        setShowWorkspace(false);
      }} triggerAttrs={{ 'data-project-task-attempts': '' }} options={task.runs.map((run, index) => ({
        value: run.id,
        label: `${index === 0 ? '当前' : `第 ${task.runs.length - index} 次`} · ${agentName(run.agentId)} · ${labels[run.status]}`,
      }))} />
    </div>}
    {selected?.result && <p className="max-h-28 overflow-auto whitespace-pre-wrap break-words"
      data-project-task-result>{selected.result}</p>}
    {selected?.id !== latest?.id && selected?.error && <p className="break-words">{selected.error}</p>}
    {selected?.workspace && <WorktreeReview key={`worktree-${task.id}`} owner="task" id={task.id}
      onPullRequestFeedback={running ? undefined : openStart} />}
    <ImReplyBinding key={`im-${task.id}`} owner="task" id={task.id} />
    {showWorkspace && selected?.workspace && <div className="flex flex-wrap items-center gap-2">
      <code className="min-w-0 break-all" data-project-task-workspace>{selected.workspace}</code>
      <CompactButton variant="text" onClick={() => void copyText(selected.workspace!).then(ok => {
        if (ok) MessagePlugin.success('已复制工作区路径');
      })}>复制路径</CompactButton>
      {hasNativeDialogs() && <CompactButton variant="text" onClick={() => revealInFolder(selected.workspace!)}>打开目录</CompactButton>}
    </div>}
    <div className="flex flex-wrap items-center gap-2">
      {!running && task.status !== 'done' && <CompactButton variant="outline"
        disabled={ready.length === 0 || busy} onClick={() => openStart()} data-project-task-run>{startLabel}</CompactButton>}
      {running && <CompactButton variant="text" disabled={busy || latest.progress === '正在停止'}
        onClick={() => void act(`${base}/runs/${latest.id}/stop`)} data-project-task-stop>停止</CompactButton>}
      {latest?.status === 'review' && selected?.id === latest.id && <CompactButton theme="primary" disabled={busy}
        onClick={() => void act(`${base}/runs/${latest.id}/accept`)} data-project-task-accept>确认完成</CompactButton>}
      {selected?.sessionId && <CompactButton variant="text"
        onClick={() => onOpenSession(selected.sessionId!)} data-project-task-open-chat>打开会话</CompactButton>}
      {selected?.workspace && <CompactButton variant="text" aria-expanded={showWorkspace}
        onClick={() => setShowWorkspace(value => !value)} data-project-task-artifacts>
        {selected.fileCount ? `工作区 · ${selected.fileCount} 项文件变更` : '工作区'}
      </CompactButton>}
      {!running && selected?.messageId && <RunReview key={selected.id} run={selected} />}
    </div>
    {showStart && <FeatureDialog title={startLabel} subtitle={task.title} width={540} anchor="data-project-task-run-dialog"
      closeOnEscape={!busy} onClose={() => { if (!busy) setShowStart(false); }}>
      <form className="flex min-h-0 flex-1 flex-col text-body" onSubmit={event => { event.preventDefault(); void start(); }}>
        <div className="clab-feature-body grid gap-3">
          {fromPullRequest && <p className="flex items-center gap-2 rounded-lg bg-[var(--tc-layer-2)] px-3 py-2 font-medium">
            <GitBranch size={16} aria-hidden="true" />从 PR 审查继续
          </p>}
          <div className="grid gap-1 font-medium">
            <span>执行 Agent</span>
            <EnumSelect label="执行 Agent" size="field" value={agentId} onChange={setAgentId} disabled={busy}
              triggerAttrs={{ 'data-project-task-run-agent': '' }}
              options={ready.map(agent => ({ value: agent.id, label: agent.name }))} />
          </div>
          <label className="grid gap-1 font-medium">
            <span>补充要求（可选）</span>
            <textarea value={note} onChange={event => setNote(event.target.value)}
              disabled={busy} maxLength={8000} rows={fromPullRequest ? 5 : 3} className="tc-input w-full resize-y px-2.5 py-2 font-normal"
              data-project-task-run-note />
          </label>
          {latest?.workspace && <p className="text-secondary text-[var(--td-text-color-secondary)]">将在原工作区继续，沿用会话与已有产物。</p>}
        </div>
        <div className="clab-feature-footer">
          <button type="button" className="tc-btn-secondary" disabled={busy} onClick={() => setShowStart(false)}>取消</button>
          <button type="submit" className="tc-btn-brand" disabled={busy || !agentId} data-project-task-run-confirm>
            {busy && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}{latest ? '继续执行' : '开始执行'}
          </button>
        </div>
      </form>
    </FeatureDialog>}
  </div>;
}
