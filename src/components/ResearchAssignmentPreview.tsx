import { useState } from 'react';
import type { AssignmentDecision, ResearchAssignmentProposal } from '../../shared/research-assignment-proposal';

export function ResearchAssignmentPreview({ proposal, pending, onDecide }: {
  proposal: ResearchAssignmentProposal;
  pending: boolean;
  onDecide: (id: string, decision: AssignmentDecision) => Promise<void>;
}) {
  const [error, setError] = useState('');
  async function decide(decision: AssignmentDecision) {
    setError('');
    try {
      await onDecide(proposal.id, decision);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '未能保存分工，请重试。');
    }
  }
  return <section aria-label="待确认的分工" className="mx-auto my-3 w-full max-w-[800px] px-4">
    <div className="rounded-lg border border-[var(--tc-edge)] bg-[var(--tc-surface-content)] px-3 py-2.5 text-body">
      <h3 className="font-semibold">本群默认分工变更</h3>
      <ul className="my-2 space-y-1">
        {proposal.changes.map(change => <li key={change.label} className="flex flex-wrap items-baseline gap-x-2 break-words">
          <span>{change.label}</span>
          <span className="text-[var(--td-text-color-secondary)]">{change.before ?? '自动分配'} → {change.after}</span>
        </li>)}
      </ul>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" disabled={pending} className="tc-btn-brand" onClick={() => void decide('accept')}>设为本群默认</button>
        <button type="button" disabled={pending} className="tc-btn-secondary" onClick={() => void decide('dismiss')}>取消变更</button>
      </div>
      {error && <p role="alert" className="mt-1.5 text-caption text-[var(--td-error-color)]">{error}</p>}
    </div>
  </section>;
}
