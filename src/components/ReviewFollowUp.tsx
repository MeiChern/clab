import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { ArrowUp, Check, X } from 'lucide-react';
import type { ReviewSide } from '../../shared/turn-review-diff';
import type { Message } from '../types';
import { useTranslation } from '../i18n';
import { TraceMarkdown } from './AnswerMarkdown';

export type ReviewCitation = {
  fileId: string;
  side: ReviewSide;
  first: number;
  last: number;
  location: string;
  code: string;
};

export const ReviewChatMessages = createContext<readonly Message[]>([]);

export function ReviewFollowUp({ citation, onSend, onClose, busy }: {
  citation: ReviewCitation;
  onSend: (prompt: string) => Promise<boolean>;
  onClose: () => void;
  busy: boolean;
}) {
  const { t } = useTranslation();
  const messages = useContext(ReviewChatMessages);
  const [draft, setDraft] = useState('');
  const [sent, setSent] = useState<{ prompt: string; question: string; location: string; previous: Set<string> }>();
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  const inFlight = useRef(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const questionIndex = sent ? messages.findIndex(message => message.role === 'user' && message.content === sent.prompt && !sent.previous.has(message.id)) : -1;
  const nextQuestion = questionIndex < 0 ? -1 : messages.findIndex((message, index) => index > questionIndex && message.role === 'user');
  const replies = questionIndex < 0 ? [] : messages.slice(questionIndex + 1, nextQuestion === -1 ? undefined : nextQuestion)
    .filter(message => message.role === 'assistant' && (message.content.trim() || message.error));

  useEffect(() => { input.current?.focus({ preventScroll: true }); }, [citation]);

  async function submit() {
    if (busy || inFlight.current || !draft.trim()) return;
    const question = draft.trim();
    const quote = `${citation.location}\n${citation.code}`.split('\n').map(line => `> ${line}`).join('\n');
    const prompt = `${question}\n\n${quote}`;
    inFlight.current = true;
    setSending(true);
    setFailed(false);
    setSent({ question, prompt, location: citation.location,
      previous: new Set(messages.filter(message => message.content === prompt).map(message => message.id)) });
    setDraft('');
    try {
      if (!await onSend(prompt)) throw new Error();
    } catch {
      setFailed(true);
      setDraft(previous => previous || question);
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  }

  return <form className="turn-review-followup" data-review-followup onSubmit={event => { event.preventDefault(); void submit(); }}>
    <div className="turn-review-followup-header">
      <code title={citation.location}>{citation.location}</code>
      {!failed && sent?.location === citation.location && <span className="turn-review-followup-last" title={sent.question}>{sent.question}</span>}
      <div className="turn-review-followup-status">
        {replies.length > 0 && <details>
          <summary>{t('chat.review.viewReply')}</summary>
          <div className="turn-review-followup-replies">
            <p>{sent?.question}</p>
            <code>{sent?.location}</code>
            {replies.map(reply => <div key={reply.id}>{reply.content && <TraceMarkdown text={reply.content} />}
              {reply.error && <p role="alert">{reply.error}</p>}</div>)}
          </div>
        </details>}
        {failed ? <span role="alert">{t('chat.review.questionFailed')}</span> :
          <span role="status" data-review-question-status={questionIndex >= 0 || (sent && !sending) ? 'sent' : undefined}>
            {sent && (questionIndex >= 0 || !sending) ? <><Check size={13} aria-hidden="true" /> {t('chat.review.questionSent')}</> :
              sending ? t('chat.review.questionSending') : null}
          </span>}
      </div>
      <button className="tc-icon-btn" type="button" aria-label={t('chat.review.closeQuestion')} title={t('chat.review.closeQuestion')} onClick={onClose}>
        <X size={15} aria-hidden="true" />
      </button>
    </div>
    <div className="turn-review-followup-input">
      <textarea ref={input} rows={1} value={draft} readOnly={sending}
        aria-label={t('chat.review.question')} placeholder={t('chat.review.question')}
        onChange={event => setDraft(event.target.value)} onKeyDown={event => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.shiftKey) return;
          event.preventDefault(); void submit();
        }} />
      <button type="submit" className="tc-btn-brand" disabled={busy || sending || !draft.trim()} aria-label={t('chat.review.sendQuestion')}
        title={t(busy ? 'chat.review.questionBusy' : 'chat.review.sendQuestion')}><ArrowUp size={15} aria-hidden="true" />{t('chat.review.sendQuestion')}</button>
    </div>
  </form>;
}
