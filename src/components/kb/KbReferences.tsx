import { useEffect, useRef, useState } from 'react';
import { ChevronRight, MessageSquare, Quote } from 'lucide-react';
import type { KbCitationRef } from '../../../shared/blocks';
import { citationPageLabel } from '../../../shared/kb-location';
import { KbOriginalPage } from './KbOriginalPage';
import type { KbPanelRequest, KbTrace } from './panelEvents';
import { formatTime, NATIVE_SOURCE_LABEL } from './format';

interface Props {
  sessionId: string;
  trace?: KbTrace;
  request?: KbPanelRequest;
  savedOnly?: boolean;
  onOpenConversation?: (session: string, message: string) => void;
}

export function KbReferences({ sessionId, trace, request, savedOnly, onOpenConversation }: Props) {
  const citationId = request?.citationId;
  const [manual, setManual] = useState<{ request?: KbPanelRequest; id: string | null }>();
  const expanded = manual && manual.request === request ? manual.id : citationId ?? trace?.citedIds[0];
  const selected = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (citationId) selected.current?.scrollIntoView({ block: 'nearest' });
  }, [citationId, request]);
  if (!trace || !trace.citations.length) return <div className="kb-trace-empty">
    <Quote size={22} aria-hidden="true" />
    <h3>{trace ? '本次检索未返回片段' : '这条回复没有知识库检索记录'}</h3>
    {!savedOnly && <p>{trace ? '可以在「查资料」里选择来源，换个关键词再查。' : '有来源的回复，可以点正文中的编号核对原文。'}</p>}
  </div>;

  const byId = new Map(trace.citations.map(ref => [ref.citationId, ref]));
  const cited = trace.citedIds.flatMap(id => byId.get(id) ?? []);
  const remaining = [...byId.values()].filter(ref => !trace.citedIds.includes(ref.citationId));

  function card(ref: KbCitationRef, number?: number) {
    const isOpen = expanded === ref.citationId;
    const source = ref.sourceLabel || (ref.nativeSource ? NATIVE_SOURCE_LABEL[ref.nativeSource] : '历史会话');
    const pageLabel = citationPageLabel(ref);
    const title = ref.sessionTitle || source;
    const time = ref.timeEnd && formatTime(ref.timeEnd);
    return <article key={ref.citationId} className="kb-reference" data-kb-citation={ref.citationId}>
      <button type="button" className="kb-reference-head" aria-expanded={isOpen}
        ref={citationId === ref.citationId ? selected : undefined}
        onClick={() => setManual({ request, id: isOpen ? null : ref.citationId })}>
        <span className="kb-reference-number" data-numbered={number != null ? '' : undefined}>{number ?? <Quote size={12} aria-hidden="true" />}</span>
        <span className="kb-reference-caption"><strong>{title}</strong>
          <small>{[source, pageLabel, time].filter(Boolean).join(' · ')}</small></span>
        <ChevronRight size={14} aria-hidden="true" className={isOpen ? 'is-expanded' : ''} />
      </button>
      {isOpen && <div className="kb-reference-content">
        {ref.snippet && <blockquote>{ref.snippet}</blockquote>}
        {!savedOnly && ref.sourceType === 'native' && <KbOriginalPage citation={ref}
          target={{ sessionId, messageId: trace!.messageId, citationId: ref.citationId }} />}
        {onOpenConversation && ref.sessionId && ref.messageIds?.[0] && <button type="button" className="kb-link" onClick={() =>
          onOpenConversation(ref.sessionId, ref.messageIds![0])}><MessageSquare size={14} /> 查看原对话消息</button>}
        {!savedOnly && ref.locator && (pageLabel
          ? <details className="kb-ref-location"><summary>来源位置</summary>{ref.locator}</details>
          : <div className="kb-ref-location">{ref.locator}</div>)}
      </div>}
    </article>;
  }
  return <section className="kb-reference-list" aria-label="已保存的本轮出处">
    <div className="kb-reference-count"><strong>已引用</strong><span>{cited.length} 个片段</span></div>
    {cited.length ? cited.map((ref, index) => card(ref, index + 1))
      : <p className="kb-section-desc">检索返回了片段，正文没有标注引用。</p>}
    {!!remaining.length && <details className="kb-unmarked" open={citationId && remaining.some(ref => ref.citationId === citationId) ? true : undefined}>
      <summary>检索命中，未引用（{remaining.length}）</summary>
      {remaining.map(ref => card(ref))}
    </details>}
  </section>;
}
