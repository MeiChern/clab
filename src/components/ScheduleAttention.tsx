import { useCallback, useEffect, useState } from 'react';
import { Download } from 'lucide-react';
import { SSH_SCHEDULE_API, type RemoteScheduleInbox, type ScheduleArtifact, type ScheduleAttention } from '../../shared/schedule';
import { api } from '../api';
import { useTranslation, type MessageKey } from '../i18n';

export function useRemoteScheduleAttention() {
  const [hosts, setHosts] = useState<RemoteScheduleInbox[]>([]);
  const refresh = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await api.get(`${SSH_SCHEDULE_API}/inbox`, { signal, cache: 'no-store' });
      if (!response.ok) return;
      const body = await response.json();
      if (!signal?.aborted && Array.isArray(body.hosts)) setHosts(body.hosts);
    } catch { /* Keep the last result while the local client reconnects. */ }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      await refresh(controller.signal);
      if (!controller.signal.aborted) timer = setTimeout(poll, 5000);
    }
    void poll();
    const focus = () => { void refresh(controller.signal); };
    window.addEventListener('focus', focus);
    return () => { controller.abort(); clearTimeout(timer); window.removeEventListener('focus', focus); };
  }, [refresh]);
  return { hosts, refresh };
}

export function ScheduleAttentionCard({ host, item, onUpdate }: {
  host: RemoteScheduleInbox; item: ScheduleAttention; onUpdate: () => Promise<void>;
}) {
  const { t, locale } = useTranslation();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const { run } = item;
  const base = `${SSH_SCHEDULE_API}/hosts/${encodeURIComponent(host.hostId)}/${encodeURIComponent(item.taskId)}/runs/${encodeURIComponent(run.id)}`;
  const step = (run.steps?.findIndex(entry => entry.status !== 'ok') ?? -1) + 1;
  const when = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

  async function resume() {
    if (busy) return;
    setBusy('resume'); setError('');
    try {
      const response = await api.post(`${base}/resume`);
      if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || '续跑失败，请重试。');
      await onUpdate();
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(''); }
  }

  async function download(file: ScheduleArtifact) {
    if (busy) return;
    setBusy(file.id); setError('');
    try {
      const response = await api.get(`${base}/artifacts/${encodeURIComponent(file.id)}`);
      if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || '无法下载文件。');
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = file.path.split('/').at(-1) || 'artifact';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(''); }
  }

  return <li className="tc-card tc-card--lg grid gap-2 p-4 sm:p-5" data-remote-schedule-run={run.id} data-status={run.status}>
    <div className="flex flex-wrap items-center justify-between gap-2 text-caption text-[var(--td-text-color-secondary)]">
      <span>{host.hostName} · {item.sessionTitle}</span>
      <time dateTime={new Date(run.startedAt).toISOString()}>{when.format(run.startedAt)}</time>
    </div>
    <h2 className="break-words text-base font-semibold">{item.title}</h2>
    <p className={run.status === 'error' ? 'break-words text-body text-[var(--tc-status-danger)]' : 'text-body'}>
      {run.status === 'error' ? (step ? `第 ${step} 步失败` : '定时任务失败') : run.status === 'running' ? '正在续跑' : '已续跑完成'}
      {run.error && <span className="block whitespace-pre-wrap">{run.error}</span>}
    </p>
    {!!run.steps?.length && <ol className="flex flex-wrap gap-x-4 gap-y-1 text-caption text-[var(--td-text-color-secondary)]">
      {run.steps.map((entry, index) => <li key={index} data-schedule-step={index + 1} data-status={entry.status}>
        {t('sched.step', { n: index + 1 })} · {t(`sched.stepStatus.${entry.status}` as MessageKey)}
      </li>)}
    </ol>}
    {item.artifacts.length > 0 && <div>
      <h3 className="text-caption font-medium">已产出的文件</h3>
      <ul className="mt-1 flex flex-wrap gap-2">
        {item.artifacts.map(file => <li key={file.id}>
          <button type="button" title={`第 ${file.step} 步 · 下载`} className="tc-btn-secondary max-w-full break-all"
            data-schedule-artifact={file.path} disabled={!!busy} onClick={() => void download(file)}>
            <Download size={14} aria-hidden="true" />{file.path}
          </button>
        </li>)}
      </ul>
    </div>}
    {error && <p role="alert" className="text-caption text-[var(--tc-status-danger)]">{error}</p>}
    {run.status === 'error' && <button type="button" data-schedule-resume className="tc-btn-secondary w-fit"
      disabled={!!busy || !!host.error} onClick={() => void resume()}>{step ? t('sched.resumeStep', { n: step }) : t('sched.resume')}</button>}
  </li>;
}
