import { ArrowUpRight } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { ResearchAttentionItem } from '../../shared/research-queue';
import { api } from '../api';
import { useTranslation } from '../i18n';
import { DetailEmptyState } from './DetailEmptyState';
import { WorkActivityMap } from './WorkActivityMap';
import { ScheduleAttentionCard, useRemoteScheduleAttention } from './ScheduleAttention';

export function useAttentionInbox() {
  const [items, setItems] = useState<ResearchAttentionItem[]>();
  useEffect(() => {
    let known: Set<string> | undefined;
    let request: AbortController;
    async function refresh() {
      request?.abort();
      const current = new AbortController();
      request = current;
      try {
        const res = await api.get('/api/attention', { signal: current.signal });
        if (!res.ok) return;
        const data = await res.json();
        if (current.signal.aborted || !Array.isArray(data.items)) return;
        const entries = data.items as ResearchAttentionItem[];
        const previous = known;
        if (previous && (document.hidden || !document.hasFocus()) &&
            entries.some(({ decision }) => !decision.answer && !previous.has(decision.id))) {
          const bridge = (window as Window & { clab?: { notifyAttention?: () => void } }).clab;
          bridge?.notifyAttention?.();
        }
        known = new Set(entries.map(({ decision }) => decision.id));
        setItems(entries);
      } catch { /* Keep the previous snapshot until the local service responds. */ }
    }
    void refresh();
    const timer = setInterval(refresh, 6000);
    window.addEventListener('focus', refresh);
    window.addEventListener('clab:attention-changed', refresh);
    return () => {
      request?.abort();
      clearInterval(timer);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('clab:attention-changed', refresh);
    };
  }, []);
  return items;
}

export function AttentionInbox({ items, onOpen }: {
  items: ResearchAttentionItem[] | undefined;
  onOpen: (item: ResearchAttentionItem) => void;
}) {
  const { t, locale } = useTranslation();
  const [history, setHistory] = useState(false);
  const [answering, setAnswering] = useState<string>();
  const [answer, setAnswer] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const remote = useRemoteScheduleAttention();
  const pending = items?.filter(item => !item.decision.answer) ?? [];
  const pendingRemote = remote.hosts.reduce((count, host) => count + host.items.filter(item => item.run.status === 'error').length, 0);
  const visibleRemote = remote.hosts.flatMap(host => host.items.filter(item => history === (item.run.status === 'ok'))
    .map(item => ({ host, item })));
  const remoteIssues = history ? [] : remote.hosts.filter(host => host.error);
  const visible = history ? items?.filter(item => item.decision.answer) ?? [] : pending;
  const date = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

  async function answerAssistant(item: ResearchAttentionItem) {
    setSending(true);
    setError('');
    try {
      const response = await api.post(`/api/assistant/attention/${encodeURIComponent(item.decision.id)}/answer`, {
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: answer.trim() }),
      });
      if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || '提交失败，请重试。');
      setAnswering(undefined);
      setAnswer('');
      window.dispatchEvent(new Event('clab:attention-changed'));
      onOpen(item);
    } catch (cause) { setError((cause as Error).message); }
    finally { setSending(false); }
  }

  return (
    <section data-attention-inbox className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg bg-[var(--tc-surface-content)]">
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex min-h-full w-full max-w-[760px] flex-col px-5 py-6 sm:px-8 sm:py-9">
          <div className="mb-4 flex shrink-0 gap-4" style={{ boxShadow: 'inset 0 -1px var(--tc-edge-strong)' }}
            role="group" aria-label={t('nav.attention')}>
            {[false, true].map(answered => (
              <button key={String(answered)} type="button" aria-pressed={history === answered}
                className={`px-1 pb-2 text-sm ${history === answered ? 'font-semibold' : 'text-[var(--td-text-color-secondary)]'}`}
                style={history === answered ? { boxShadow: 'inset 0 -2px var(--tc-sidebar-accent)' } : undefined}
                onClick={() => setHistory(answered)}>
                {answered ? t('attention.history') : t('attention.pending', { count: pending.length + pendingRemote })}
              </button>
            ))}
          </div>
          {items === undefined && !visibleRemote.length && !remoteIssues.length ? <p className="py-8 text-sm text-[var(--td-text-color-secondary)]" role="status">{t('attention.loading')}</p>
            : visible.length === 0 && !visibleRemote.length && !remoteIssues.length ? (
              history ? <DetailEmptyState message={t('attention.emptyHistory')} /> : <WorkActivityMap />
            ) : (
              <ul className="space-y-3">
                {remoteIssues.map(host => <li key={host.hostId} role="status" className="tc-card tc-card--lg grid gap-1 p-4 text-caption">
                  <strong>{host.hostName}</strong><span>{host.error}</span>
                </li>)}
                {visibleRemote.map(({ host, item }) => <ScheduleAttentionCard key={host.hostId + '/' + item.run.id}
                  host={host} item={item} onUpdate={remote.refresh} />)}
                {visible.map(item => {
                  const { decision } = item;
                  const timestamp = decision.answer?.at ?? decision.requestedAt;
                  return (
                    <li key={decision.id} className="tc-card tc-card--lg grid gap-2 p-4 sm:p-5">
                      <div className="flex items-baseline justify-between gap-3 text-caption text-[var(--td-text-color-secondary)]">
                        <span className="truncate" title={item.sessionTitle}>{item.sessionTitle}</span>
                        <time className="shrink-0 tabular-nums" dateTime={timestamp}>{date.format(new Date(timestamp))}</time>
                      </div>
                      <h2 className="break-words text-base font-semibold">{decision.question}</h2>
                      <p className="break-words text-sm text-[var(--td-text-color-secondary)]">{decision.reason}</p>
                      {decision.answer && <p className="whitespace-pre-wrap break-words text-sm">
                        <strong>{t('attention.answerLabel')}</strong> {decision.answer.text}
                      </p>}
                      {item.source === 'assistant' && !decision.answer ? (
                        answering === decision.id ? (
                          <form className="grid gap-2" onSubmit={event => { event.preventDefault(); void answerAssistant(item); }}>
                            {decision.options.length > 0 && <div className="flex flex-wrap gap-2">
                              {decision.options.map((option, index) => <button type="button" key={index}
                                className="tc-btn-secondary" aria-pressed={answer === option}
                                onClick={() => setAnswer(option)}>{option}</button>)}
                            </div>}
                            <textarea aria-label="答复我的助理" placeholder="告诉助理你的决定" className="tc-input min-h-16 w-full p-2"
                              value={answer} onChange={event => setAnswer(event.currentTarget.value)} maxLength={6000} />
                            {error && <p role="alert" className="text-caption text-[var(--tc-status-danger)]">{error}</p>}
                            <div className="flex gap-2">
                              <button type="submit" className="tc-btn-brand" disabled={sending || !answer.trim()}>答复并继续</button>
                              <button type="button" className="tc-btn-secondary" disabled={sending}
                                onClick={() => setAnswering(undefined)}>取消</button>
                            </div>
                          </form>
                        ) : <div className="flex flex-wrap gap-2">
                          <button type="button" className="tc-btn-secondary" onClick={() => {
                            setAnswering(decision.id); setAnswer(''); setError('');
                          }}>答复助理</button>
                          <button type="button" className="tc-btn-secondary" onClick={() => onOpen(item)}>查看对话<ArrowUpRight size={14} /></button>
                        </div>
                      ) : (
                        <button type="button" className="tc-btn-secondary mt-1 w-fit" onClick={() => onOpen(item)}>
                          {t(decision.answer ? 'attention.openTask' : 'attention.openAndAnswer')}<ArrowUpRight size={14} />
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
        </div>
      </div>
    </section>
  );
}
