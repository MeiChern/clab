import { useState } from 'react';
import { useTranslation } from '../i18n';

export function SessionHistoryError({ onRetry }: { onRetry: () => Promise<unknown> }) {
  const { t } = useTranslation();
  const [retrying, setRetrying] = useState(false);

  async function retry() {
    setRetrying(true);
    try { await onRetry(); }
    finally { setRetrying(false); }
  }

  return (
    <div data-session-history-error role="alert" className="mx-3 mb-2 flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg bg-[var(--tc-fill-hover)] px-3 py-2 text-body">
      <span>{t('chat.history.loadFailed')}</span>
      <button type="button" className="tc-btn-secondary" disabled={retrying} onClick={() => void retry()}>
        {t(retrying ? 'chat.history.retrying' : 'chat.history.retry')}
      </button>
    </div>
  );
}
