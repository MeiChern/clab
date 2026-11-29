import { useEffect, useState } from 'react';
import { MessageSquare } from 'lucide-react';
import { api } from '../api';
import { copyText } from '../clipboard';
import { GroupSettingDisclosure } from './GroupSettingDisclosure';

type BindingTarget = { owner: 'session' | 'task'; id: string };

export function ImReplyBinding({ owner, id, expanded = false, label = 'IM 续办' }: BindingTarget & { expanded?: boolean; label?: string }) {
  const [open, setOpen] = useState(expanded);
  const content = open && <WebhookBinding owner={owner} id={id} />;
  if (expanded) return <div className="group-setting-content">{content}</div>;
  return <GroupSettingDisclosure icon={MessageSquare} label={label} open={open} onToggle={setOpen}>
    {content}
  </GroupSettingDisclosure>;
}

function WebhookBinding({ owner, id }: BindingTarget) {
  const [binding, setBinding] = useState<string | null>();
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [pending, setPending] = useState<'rotate' | 'remove'>();
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');
  const endpoint = binding ? `/api/im/replies/${binding}` : '';

  useEffect(() => {
    const controller = new AbortController();
    setError('');
    void api.get(`/api/im/bindings?owner=${owner}&id=${encodeURIComponent(id)}`, { signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error('无法读取 IM 接入设置');
        const result = await response.json();
        if (!controller.signal.aborted) setBinding(result.id);
      }).catch(error => { if (!controller.signal.aborted) setError(error.message); });
    return () => controller.abort();
  }, [owner, id, attempt]);

  async function change(remove: boolean) {
    if (busy || binding === undefined) return;
    setPending(undefined);
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      const response = remove
        ? await api.delete(`/api/im/bindings/${binding}`)
        : await api.post('/api/im/bindings', {
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ owner, id }),
          });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'IM 接入设置未保存');
      setBinding(data.id ?? null);
      setToken(data.token ?? '');
      setFeedback(remove ? '已撤销接入' : '请复制新的接入密钥');
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return <div className="space-y-2">
    <p>把外部助理发来的消息接到当前{owner === 'task' ? '任务' : '会话'}。</p>
    {binding === undefined && !error && <p role="status">正在读取接入状态…</p>}
    {binding && <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <code className="min-w-0 break-all">{endpoint}</code>
        <button type="button" className="tc-btn-secondary" onClick={() => void copyText(endpoint).then(ok => {
          setFeedback(ok ? '已复制接入路径' : '无法复制');
        })}>复制路径</button>
      </div>
      <details>
        <summary className="cursor-pointer">接口用法</summary>
        <p className="mt-1">POST JSON，包含 eventId 和 text{owner === 'task' ? '，可带 agentId 改派' : ''}。用同一 Bearer 密钥 GET 路径加上 /eventId 读取结果。</p>
      </details>
      {token && <button type="button" className="tc-btn-secondary" onClick={() => void copyText(token).then(ok => {
        setFeedback(ok ? '已复制密钥' : '无法复制');
      })}>复制一次性显示的接入密钥</button>}
    </div>}
    {pending ? <div className="space-y-2" role="group" aria-label="确认接入变更">
      <p>{pending === 'remove' ? '撤销后，当前密钥将失效。' : '更换后，当前密钥将失效。'}</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="tc-btn-secondary" onClick={() => setPending(undefined)}>取消</button>
        <button type="button" className="tc-btn-brand" onClick={() => void change(pending === 'remove')}>
          {pending === 'remove' ? '确认撤销' : '确认更换'}
        </button>
      </div>
    </div> : <div className="flex flex-wrap gap-2">
      {binding !== undefined && <button type="button" className="tc-btn-secondary" disabled={busy}
        onClick={() => binding ? setPending('rotate') : void change(false)}>{binding ? '更换接入' : '生成接入'}</button>}
      {binding && <button type="button" className="tc-btn-secondary" disabled={busy} onClick={() => setPending('remove')}>撤销接入</button>}
      {binding === undefined && error && <button type="button" className="tc-btn-secondary" onClick={() => setAttempt(value => value + 1)}>重试</button>}
    </div>}
    {busy && <p role="status">正在保存…</p>}
    {error && <p role="alert" className="text-[var(--tc-status-danger)]">{error}</p>}
    {feedback && <p role="status">{feedback}</p>}
  </div>;
}
