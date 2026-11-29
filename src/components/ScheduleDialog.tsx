import { CompactButton } from './CompactButton';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ChevronRight, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { Button } from 'tdesign-react';
import { useNavigate } from 'react-router-dom';
import { FeatureDialog } from './FeatureDialog';
import { EnumSelect } from './EnumSelect';
import { useTranslation, type MessageKey } from '../i18n';
import { api } from '../api';
import { MAX_SCHEDULE_STEPS, SSH_SCHEDULE_API, type ScheduleRun, type ScheduleTiming } from '../../shared/schedule';

/**
 * 定时任务管理对话框（A224）。
 *
 * ## 入口在哪里
 *
 * 单聊 = 头部「⋯」菜单；群聊 = 群设置面板。两处打开的是**同一个**对话框，
 * 管理的是同一个会话的任务 —— 排班挂在会话上，不在入口上。
 *
 * 同一份表单用于创建和编辑，预览与执行共用服务端调度规则。
 */

interface ScheduleDialogProps {
  open: boolean;
  session: { id: string; title: string; kind: 'direct' | 'group' } | null;
  group?: { id: string; title: string; kind: 'group' };
  sessions?: Array<{ id: string; title: string }>;
  onClose: () => void;
}

interface ScheduleTaskView {
  id: string;
  sessionId: string;
  prompt: string;
  steps?: string[];
  cron: string;
  timing?: ScheduleTiming;
  enabled: boolean;
  nextRunAt?: number;
  lastRunAt?: number;
  lastStatus?: 'ok' | 'error' | 'skipped' | 'missed';
  lastError?: string;
  catchUp?: boolean;
  runs?: ScheduleRun[];
  runtime: { running: boolean };
}

const PRESETS: Array<{ expr: string; labelKey: MessageKey }> = [
  { expr: '0 9 * * 1-5', labelKey: 'sched.presetWeekday' },
  { expr: '0 9 * * *', labelKey: 'sched.presetDaily' },
  { expr: '0 9 * * 1', labelKey: 'sched.presetMonday' },
  { expr: '0 9,18 * * *', labelKey: 'sched.presetTwice' },
];

const STATUS_COLOR: Record<string, string> = {
  ok: 'var(--tc-status-success)',
  error: 'var(--tc-status-danger)',
  skipped: 'var(--td-text-color-placeholder)',
  missed: 'var(--tc-status-warning, #E37318)',
};

function fmtTime(ms?: number, timeZone?: string): string {
  if (!ms) return '';
  const options: Intl.DateTimeFormatOptions = {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  };
  try { return new Intl.DateTimeFormat('sv-SE', { ...options, timeZone: timeZone || undefined }).format(ms); }
  catch { return new Intl.DateTimeFormat('sv-SE', options).format(ms); }
}

const defaultCron = PRESETS[0].expr;
const clientTimeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;

export function ScheduleDialog({ open, session: fixedSession, group, sessions, onClose }: ScheduleDialogProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [tasks, setTasks] = useState<ScheduleTaskView[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [editingId, setEditingId] = useState<string>();
  const [prompt, setPrompt] = useState('');
  const [steps, setSteps] = useState<string[]>([]);
  const [cron, setCron] = useState(defaultCron);
  const [kind, setKind] = useState<ScheduleTiming['kind']>('cron');
  const [interval, setIntervalMinutes] = useState('60');
  const [intervalUnit, setIntervalUnit] = useState<'minutes' | 'hours'>('minutes');
  const [dateTime, setDateTime] = useState('');
  const [timeZone, setTimeZone] = useState('');
  const [serverZone, setServerZone] = useState<string>();
  const [enabled, setEnabled] = useState(true);
  const [preview, setPreview] = useState<string[]>([]);
  const [previewError, setPreviewError] = useState('');
  const [advanced, setAdvanced] = useState(false);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState<ScheduleTaskView | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState('');
  const [catchUp, setCatchUp] = useState(false);
  const [hosts, setHosts] = useState<Array<{ id: string; name: string }>>([]);
  const [hostId, setHostId] = useState('');
  const [hostSessions, setHostSessions] = useState<Array<{ id: string; title: string; cwd: string }>>([]);
  const [loadingTargets, setLoadingTargets] = useState(false);
  const [showGroup, setShowGroup] = useState(!!group);
  const session = hostId ? null : showGroup && group ? group : fixedSession;
  const targetSessionId = session?.id ?? selectedSessionId;
  const base = hostId ? `${SSH_SCHEDULE_API}/hosts/${encodeURIComponent(hostId)}` : '/api/schedules';
  const scheduleUrl = session ? `${base}?sessionId=${encodeURIComponent(session.id)}` : base;
  const defaultTimeZone = hostId && !editingId ? clientTimeZone : serverZone;
  const targetSessions = hostId ? hostSessions : sessions;
  const request = useRef<AbortController | undefined>(undefined);
  const scroll = useRef<HTMLDivElement>(null);
  const fieldsId = useId();

  const load = useCallback(async (silent = false) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    if (!silent) setLoading(true);
    try {
      const r = await api.get(scheduleUrl, { cache: 'no-store', signal: controller.signal });
      const data = await r.json();
      if (controller.signal.aborted) return;
      if (!r.ok) throw new Error(data.error || t('sched.loadError'));
      setTasks(Array.isArray(data.tasks) ? data.tasks : []);
      if (typeof data.timeZone === 'string') setServerZone(data.timeZone);
    } catch (cause) {
      if (!controller.signal.aborted && !silent) setError((cause as Error).message);
    } finally {
      if (request.current === controller) request.current = undefined;
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [scheduleUrl, t]);

  useEffect(() => {
    if (!open) return;
    setTasks([]);
    setServerZone(undefined);
    setRemoving(null);
    void load();
    return () => request.current?.abort();
  }, [open, load]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void api.get(`${SSH_SCHEDULE_API}/hosts`, { signal: controller.signal }).then(async reply => {
      if (reply.ok && !controller.signal.aborted) setHosts((await reply.json()).hosts ?? []);
    }).catch(() => {});
    return () => controller.abort();
  }, [open]);

  useEffect(() => {
    setHostSessions([]);
    setLoadingTargets(false);
    if (!open || !hostId) return;
    const controller = new AbortController();
    setLoadingTargets(true);
    void api.get(`${base}/targets`, { signal: controller.signal }).then(async reply => {
      const data = await reply.json();
      if (controller.signal.aborted) return;
      if (!reply.ok) throw new Error(data.error || '无法读取主机会话。');
      setHostSessions(data.sessions ?? []);
    }).catch(cause => { if (!controller.signal.aborted) setError(cause.message); })
      .finally(() => { if (!controller.signal.aborted) setLoadingTargets(false); });
    return () => controller.abort();
  }, [base, hostId, open]);

  function selectHost(id: string) {
    setHostId(id);
    setSelectedSessionId('');
    setError('');
    setPreview([]);
    setPreviewError('');
  }

  useEffect(() => { if (scroll.current) scroll.current.scrollTop = 0; }, [creating]);

  function openForm(task?: ScheduleTaskView) {
    const timing = task?.timing ?? { kind: 'cron', cron: task?.cron ?? defaultCron };
    setEditingId(task?.id);
    setPrompt(task?.prompt ?? '');
    setSteps(task?.steps ?? []);
    setKind(timing.kind);
    setCron(timing.kind === 'cron' ? timing.cron : defaultCron);
    setTimeZone(timing.kind === 'interval' ? '' : timing.timeZone ?? '');
    setIntervalMinutes(timing.kind === 'interval' ? String(timing.everyMinutes) : '60');
    setIntervalUnit('minutes');
    setDateTime(timing.kind === 'once' ? fmtTime(timing.runAt, timing.timeZone ?? serverZone).replace(' ', 'T') : '');
    setSelectedSessionId(task?.sessionId ?? '');
    setEnabled(task?.enabled ?? true);
    setCatchUp(task?.catchUp ?? false);
    setAdvanced(!!task?.catchUp || task?.enabled === false || (timing.kind !== 'interval' && !!timing.timeZone)
      || (timing.kind === 'cron' && !PRESETS.some(preset => preset.expr === timing.cron)));
    setPreview([]);
    setPreviewError('');
    setError('');
    setCreating(true);
  }

  const timing = useMemo(() => {
    const zone = timeZone.trim() || (hostId && !editingId ? clientTimeZone : '');
    if (kind === 'cron') return { kind, cron, timeZone: zone };
    if (kind === 'once') return { kind, localDateTime: dateTime, timeZone: zone };
    return { kind, everyMinutes: Number(interval) * (intervalUnit === 'hours' ? 60 : 1) };
  }, [kind, cron, timeZone, dateTime, interval, intervalUnit, hostId, editingId]);

  const running = tasks.some(task => task.runtime.running);
  useEffect(() => {
    if (!open || creating || !running) return;
    const timer = setInterval(() => { if (!document.hidden && !request.current) void load(true); }, 1200);
    return () => clearInterval(timer);
  }, [open, creating, running, load]);

  // 表达式预览：300ms 防抖，选完就能看到下一次是几点
  useEffect(() => {
    if (!open || !creating) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const r = await api.post(`${base}/preview`, {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ timing }),
          signal: controller.signal,
        });
        const data = await r.json();
        if (!controller.signal.aborted) {
          setPreview(Array.isArray(data.runs) ? data.runs : []);
          setPreviewError(typeof data.error === 'string' ? data.error : '');
        }
      } catch {
        if (!controller.signal.aborted) setPreview([]);
      }
    }, 300);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [open, creating, timing, base]);

  const save = async () => {
    if (saving || !targetSessionId || !prompt.trim() || steps.some(step => !step.trim()) || previewError) return;
    setSaving(true);
    setError('');
    try {
      const endpoint = editingId ? `${base}/${editingId}` : base;
      const r = await (editingId ? api.patch : api.post)(endpoint, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: targetSessionId, prompt, steps, timing, enabled, catchUp }),
      });
      const data = await r.json();
      if (!r.ok) {
        setError(String(data.error ?? ''));
        return;
      }
      setCreating(false);
      setPrompt('');
      await load(true);
    } catch (e: any) {
      setError(e?.message || '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const toggleEnabled = async (task: ScheduleTaskView) => {
    setError('');
    try {
      const response = await api.patch(`${base}/${task.id}`, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !task.enabled }),
      });
      if (!response.ok) throw new Error((await response.json()).error || t('sched.loadError'));
      await load(true);
    } catch (cause) {
      setError((cause as Error).message);
    }
  };

  const runNow = async (task: ScheduleTaskView, resume?: ScheduleRun) => {
    setError('');
    try {
      const target = `${base}/${task.id}`;
      const response = await api.post(resume ? `${target}/runs/${encodeURIComponent(resume.id)}/resume` : `${target}/run`);
      if (!response.ok) throw new Error((await response.json()).error || t('sched.loadError'));
      await load(true);
    } catch (cause) {
      setError((cause as Error).message);
    }
  };

  const doRemove = async () => {
    if (!removing) return;
    try {
      const response = await api.delete(`${base}/${removing.id}`);
      if (!response.ok) throw new Error((await response.json()).error || t('sched.loadError'));
      await load(true);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setRemoving(null);
    }
  };

  const cronError = useMemo(() => {
    // 轻校验只在 UI 侧提示形状；真正拦截（含高频上限）在服务端
    if (!creating || kind !== 'cron') return '';
    const parts = cron.trim().split(/\s+/);
    if (parts.length !== 5) return t('sched.errFiveFields');
    return '';
  }, [creating, kind, cron, t]);

  if (!open) return null;

  const cancelForm = () => {
    setCreating(false);
    setError('');
  };
  const previewLabel = preview.map(date => fmtTime(Date.parse(date), kind === 'interval' ? undefined : timeZone.trim() || serverZone));

  return <FeatureDialog
    title={t(creating ? (editingId ? 'sched.editTitle' : 'sched.new') : 'sched.title')}
    subtitle={session?.title ?? t('sched.all')}
    anchor="data-schedule-dialog"
    width={540}
    height={480}
    onClose={onClose}
    actions={!creating && <>
      <button type="button" className="tc-icon-btn size-8" title={t('sched.refresh')} aria-label={t('sched.refresh')}
        aria-busy={loading} disabled={loading} onClick={() => { setError(''); void load(); }}>
        <RefreshCw size={14} aria-hidden="true" />
      </button>
      <CompactButton theme="primary" icon={<Plus />} onClick={() => openForm()} data-schedule-create>
        {t('sched.newShort')}
      </CompactButton>
    </>}
  >
    <form className="schedule-content" data-schedule-form={creating || undefined}
      onSubmit={event => { event.preventDefault(); if (creating && !cronError) void save(); }}>
      <div className="clab-feature-body schedule-body" ref={scroll}>
        {hosts.length > 0 && <div className="schedule-field mb-3">
          执行位置
          <EnumSelect label="执行位置" size="field" value={hostId} disabled={!!editingId && creating || saving}
            onChange={selectHost} triggerAttrs={{ 'data-schedule-host': '' }}
            options={[{ value: '', label: '当前 Clab' }, ...hosts.map(host => ({ value: host.id, label: host.name + '（SSH）' }))]} />
          {hostId && <small>由主机按时执行。关闭这台电脑的 Clab 后，任务仍会在主机上运行。</small>}
        </div>}
        {group && !hostId && !creating && <div className="mb-2 flex flex-wrap gap-2" role="group" aria-label={t('sched.scope')}>
          <button type="button" className={showGroup ? 'tc-btn-brand' : 'tc-btn-secondary'} aria-pressed={showGroup}
            onClick={() => setShowGroup(true)}>{t('sched.groupTasks')}</button>
          <button type="button" className={showGroup ? 'tc-btn-secondary' : 'tc-btn-brand'} aria-pressed={!showGroup}
            onClick={() => setShowGroup(false)}>{t('sched.allTasks')}</button>
        </div>}
        {error && <p role="alert" className="text-caption text-[var(--tc-status-danger)]" data-schedule-error>{error}</p>}
        {!creating && (
          tasks.length === 0 ? !error && (
            <p className="clab-feature-status" role="status">{t(loading ? 'sched.loading' : 'sched.empty')}</p>
          ) : (
            tasks.map(task => {
              const preset = PRESETS.find(item => item.expr === task.cron);
              return (
              <div
                key={task.id}
                className="border-b border-[var(--tc-edge)] py-3 last:border-b-0"
                data-schedule-row={task.id}
              >
                <div className="flex items-center gap-2">
                  {/* 启用开关：左列直读状态，比文字徽标更省一次扫视 */}
                  <button
                    type="button"
                    role="switch"
                    aria-checked={task.enabled}
                    aria-label={t('sched.enabled')}
                    onClick={() => void toggleEnabled(task)}
                    data-schedule-toggle={task.id}
                    className="relative h-4 w-7 shrink-0 rounded-full transition-colors"
                    style={{ backgroundColor: task.enabled ? 'var(--td-brand-color)' : 'var(--td-text-color-placeholder)' }}
                  >
                    <span
                      className="absolute top-0.5 h-3 w-3 rounded-full transition-all"
                      style={{ left: task.enabled ? 14 : 2, backgroundColor: '#fff' }}
                    />
                  </button>
                  <span className="min-w-0 break-words text-caption" style={{ color: 'var(--td-text-color-primary)' }}>
                    {task.timing?.kind === 'interval' ? t('sched.everyMinutes', { n: task.timing.everyMinutes })
                      : task.timing?.kind === 'once' ? t('sched.kind.once')
                      : preset ? t(preset.labelKey) : task.cron}
                    {task.timing?.kind !== 'interval' && (task.timing?.timeZone || serverZone) && (
                      <span className="ml-2 text-[var(--td-text-color-secondary)]">{task.timing?.timeZone ?? serverZone}</span>
                    )}
                  </span>
                  {task.runtime.running && (
                    <span className="text-caption" style={{ color: 'var(--td-brand-color)' }}>
                      {t('sched.running')}
                    </span>
                  )}
                  {!!task.steps?.length && <span className="text-caption">{t('sched.stepCount', { n: task.steps.length + 1 })}</span>}
                  {!task.runtime.running && task.lastStatus && (
                    <span className="text-caption" style={{ color: STATUS_COLOR[task.lastStatus] }} title={task.lastError}>
                      {t(`sched.status.${task.lastStatus}` as MessageKey)}
                    </span>
                  )}
                  <Button
                    variant="text"
                    shape="circle"
                    icon={<Trash2 />}
                    onClick={() => setRemoving(task)}
                    aria-label={t('sched.delete')}
                    style={{ marginLeft: 'auto', color: 'var(--td-text-color-secondary)' }}
                  />
                </div>
                <p
                  className="mt-1.5 line-clamp-2 text-body"
                  style={{ color: 'var(--td-text-color-primary)' }}
                  title={task.prompt}
                >
                  {task.prompt}
                </p>
                {!session && <p className="text-caption text-[var(--td-text-color-secondary)]">
                  {targetSessions?.find(entry => entry.id === task.sessionId)?.title ?? t('sched.missingSession')}
                </p>}
                <div className="mt-1 flex flex-wrap items-center gap-x-3 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                  {task.enabled && task.nextRunAt && (
                    <span>
                      {t('sched.nextRun')}: {fmtTime(task.nextRunAt, task.timing?.kind === 'interval' ? undefined : task.timing?.timeZone ?? serverZone)}
                    </span>
                  )}
                  {task.lastRunAt && <span>{t('sched.lastRun')}: {fmtTime(task.lastRunAt)}</span>}
                </div>
                {task.lastError && (
                  <p className="mt-1 text-caption" style={{ color: 'var(--tc-status-danger)' }}>
                    {task.lastError}
                  </p>
                )}
                <div className="mt-2 flex flex-wrap items-center gap-3 text-caption">
                  <CompactButton variant="outline" onClick={() => void runNow(task)}
                    disabled={task.runtime.running}>{t('sched.runNow')}</CompactButton>
                  <CompactButton variant="outline" onClick={() => openForm(task)}>{t('sched.edit')}</CompactButton>
                </div>
                {removing?.id === task.id && <div className="mt-2 flex flex-wrap items-center gap-2 text-caption">
                  <span>{t('sched.deleteConfirm')}</span>
                  <CompactButton variant="text" onClick={() => setRemoving(null)}>{t('sched.cancel')}</CompactButton>
                  <CompactButton theme="danger" onClick={() => void doRemove()}>{t('sched.delete')}</CompactButton>
                </div>}
                {!!task.runs?.length && <details className="mt-2 text-caption" open={task.lastStatus === 'error' || undefined}>
                  <summary className="cursor-pointer">{t('sched.history')}</summary>
                  <ul className="mt-1 space-y-1">
                    {task.runs.map(run => {
                      const multi = !!run.steps && run.steps.length > 1;
                      const next = (run.steps?.findIndex(step => step.status !== 'ok') ?? -1) + 1;
                      return <li key={run.id} data-schedule-run={run.id}>
                      {fmtTime(run.startedAt)} · {t(`sched.trigger.${run.trigger}` as MessageKey)} · {run.status === 'running'
                        ? t('sched.running') : t(`sched.result.${run.status}` as MessageKey)}
                      {!hostId && run.messageId && <button type="button" className="ml-2 underline" onClick={() => {
                        onClose();
                        navigate(`/chat/${encodeURIComponent(task.sessionId)}#msg-${encodeURIComponent(run.messageId!)}`);
                      }}>{t('sched.openResult')}</button>}
                      {run.status === 'error' && !task.runs?.some(attempt => attempt.resumedFrom === run.id) &&
                        <button type="button" className="ml-2 underline disabled:opacity-50" disabled={task.runtime.running}
                          onClick={() => void runNow(task, run)}>{multi && next ? t('sched.resumeStep', { n: next }) : t('sched.resume')}</button>}
                      {run.error && <p className="text-[var(--td-text-color-secondary)]">{run.error}</p>}
                      {multi && <ol className="my-1 space-y-1 border-l border-[var(--tc-edge)] pl-3">
                        {run.steps?.map((step, index) => <li key={index} data-schedule-step={index + 1} data-status={step.status}>
                          {t('sched.step', { n: index + 1 })} · {t(`sched.stepStatus.${step.status}` as MessageKey)}
                          {!hostId && step.messageId && <button type="button" className="ml-2 underline" onClick={() => {
                            onClose();
                            navigate(`/chat/${encodeURIComponent(task.sessionId)}#msg-${encodeURIComponent(step.messageId!)}`);
                          }}>{t('sched.openResult')}</button>}
                          {step.error && step.error !== run.error && <p>{step.error}</p>}
                        </li>)}
                      </ol>}
                    </li>; })}
                  </ul>
                </details>}
              </div>
              );
            })
          )
        )}
        {creating && <div className="schedule-fields">
          <label className="schedule-field">
            {steps.length ? t('sched.step', { n: 1 }) : t('sched.prompt')}
            <textarea className="tc-input" rows={3} maxLength={4000} required
              value={prompt} onChange={event => setPrompt(event.currentTarget.value)}
              placeholder={t('sched.promptPlaceholder')} data-schedule-prompt />
          </label>
          <div data-schedule-step-editor className="space-y-2">
            {steps.map((step, index) => <div key={index} className="flex items-start gap-2">
              <label className="schedule-field flex-1">{t('sched.step', { n: index + 2 })}
                <textarea rows={2} required maxLength={4000} className="tc-input" value={step}
                  onChange={event => {
                    const value = event.currentTarget.value;
                    setSteps(current => current.map((valueAtIndex, at) => at === index ? value : valueAtIndex));
                  }} />
              </label>
              <button type="button" className="tc-icon-btn" aria-label={t('sched.removeStep', { n: index + 2 })}
                onClick={() => setSteps(current => current.filter((_value, at) => at !== index))}><Trash2 size={15} /></button>
            </div>)}
            {steps.length + 1 < MAX_SCHEDULE_STEPS && <button type="button" className="tc-btn-secondary"
              onClick={() => setSteps(current => [...current, ''])}><Plus size={14} />{t('sched.addStep')}</button>}
          </div>
          {!session && <div className="schedule-field">
            {t('sched.target')}
            <EnumSelect label={t('sched.target')} size="field" value={selectedSessionId} disabled={!!editingId || loadingTargets}
              onChange={setSelectedSessionId} options={[{ value: '', label: t('sched.selectSession') },
                ...(targetSessions ?? []).map(entry => ({ value: entry.id, label: entry.title }))]} />
            {hostId && (loadingTargets ? <small>正在读取主机上的会话…</small> : !hostSessions.length &&
              <small>先在 SSH 工作区里打开仓库并建立会话，定时任务会沿用该会话的 Agent 和目录。</small>)}
          </div>}
          <div className="schedule-fields">
            <div className="schedule-field">
              {t('sched.kind')}
              <EnumSelect<ScheduleTiming['kind']> label={t('sched.kind')} size="field" value={kind} onChange={next => {
                setPreview([]); setPreviewError(''); setKind(next);
              }} options={[
                { value: 'cron', label: t('sched.kind.cron') },
                { value: 'interval', label: t('sched.kind.interval') },
                { value: 'once', label: t('sched.kind.once') },
              ]} />
            </div>
            {kind === 'cron' && <div className="schedule-presets" aria-label={t('sched.presets')} role="group">
              {PRESETS.map(preset => <CompactButton key={preset.expr} type="button" variant="outline"
                aria-pressed={cron === preset.expr} onClick={() => {
                  if (cron === preset.expr) return;
                  setPreview([]); setPreviewError(''); setCron(preset.expr);
                }}>
                {t(preset.labelKey)}
              </CompactButton>)}
            </div>}
            {kind === 'interval' && <div className="schedule-interval">
              <label className="schedule-field">
                {t('sched.kind.interval')}
                <input type="number" min="1" step="1" className="tc-input" required
                  value={interval} onChange={event => setIntervalMinutes(event.currentTarget.value)} />
              </label>
              <div className="schedule-field">
                {t('sched.unit')}
                <EnumSelect label={t('sched.unit')} size="field" value={intervalUnit}
                  onChange={setIntervalUnit} options={[
                    { value: 'minutes', label: t('sched.unit.minutes') }, { value: 'hours', label: t('sched.unit.hours') },
                  ]} />
              </div>
            </div>}
            {kind === 'once' && <label className="schedule-field">
              {t('sched.dateTime')}
              <input type="datetime-local" className="tc-input" value={dateTime} required
                onChange={event => setDateTime(event.currentTarget.value)} />
              {hostId && <small>{timeZone.trim() || defaultTimeZone}</small>}
            </label>}
            {cronError || previewError ? (
              <p className="text-caption text-[var(--tc-status-danger)]" role="status">{cronError || previewError}</p>
            ) : previewLabel.length > 0 && (
              <p className="schedule-preview" data-schedule-preview>
                {t('sched.nextRun')} <time dateTime={preview[0]}>{previewLabel[0]}</time>
              </p>
            )}
          </div>

          <div className="schedule-advanced">
            <button type="button" className="schedule-disclosure" aria-controls={fieldsId}
              aria-expanded={advanced} onClick={() => setAdvanced(value => !value)}>
              <ChevronRight size={14} aria-hidden="true" />{t('sched.advanced')}
            </button>
            {advanced && <div className="schedule-fields pt-2" id={fieldsId}>
              {kind === 'cron' && <label className="schedule-field">
                {t('sched.cron')}
                <input className="tc-input font-mono" spellCheck={false} value={cron}
                  onChange={event => setCron(event.currentTarget.value)} data-schedule-cron />
              </label>}
              {kind !== 'interval' && <label className="schedule-field">
                {t('sched.timeZone')}
                <input className="tc-input" list={fieldsId + '-zones'} spellCheck={false}
                  value={timeZone} onChange={event => setTimeZone(event.currentTarget.value)} placeholder={defaultTimeZone} />
                <datalist id={fieldsId + '-zones'}>
                  {['Asia/Shanghai', 'UTC', 'America/New_York', 'America/Los_Angeles', 'Europe/London', 'Europe/Berlin', 'Asia/Tokyo']
                    .map(zone => <option value={zone} key={zone} />)}
                </datalist>
              </label>}
              <div className="flex flex-wrap gap-3 text-caption">
                <label className="flex items-center gap-1.5"><input type="checkbox" checked={enabled}
                  onChange={event => setEnabled(event.currentTarget.checked)} />{t('sched.enabled')}</label>
                <label className="flex items-center gap-1.5"><input type="checkbox" checked={catchUp}
                  onChange={event => setCatchUp(event.currentTarget.checked)} />{t('sched.catchUp')}</label>
              </div>
              {previewLabel.length > 1 && <p className="schedule-preview">
                {t('sched.preview')} {previewLabel.slice(1).join(' · ')}
              </p>}
              <p className="schedule-preview">{t('sched.footnote')}</p>
            </div>}
          </div>
        </div>}
      </div>
      {creating && <div className="clab-feature-footer">
        <button type="button" className="tc-btn-secondary" onClick={cancelForm}>{t('sched.cancel')}</button>
        <button type="submit" className="tc-btn-brand" aria-busy={saving}
          disabled={saving || !targetSessionId || !prompt.trim() || steps.some(step => !step.trim()) || !!cronError || !!previewError}
          data-schedule-save>{t('sched.save')}</button>
      </div>}
    </form>
  </FeatureDialog>;
}
