import { useId, useLayoutEffect, useMemo, useRef } from 'react';
import { Check, LocateFixed, X } from 'lucide-react';
import type { FormulaEvidence } from '../../shared/formula-review';
import { changedCharacters } from '../../shared/turn-review-diff';
import { readVerificationCases } from '../../shared/verification-cases';
import type { VerificationRow } from '../hooks/useVerifications';
import { useTranslation } from '../i18n';

export type ReviewVersions = { current: string | null; snapshot: string | null };
export type ReviewEvidenceDetail =
  | { kind: 'formula'; formula: FormulaEvidence; before: string; after: string }
  | { kind: 'verification'; check: VerificationRow };
type FormulaTarget = { path: string; line: number; onLocate: () => void };

export function formulaLines(formula: FormulaEvidence) {
  return formula.startLine === formula.endLine ? String(formula.startLine) : `${formula.startLine}–${formula.endLine}`;
}

function CaseValue({ value, counterpart, tone }: { value: string; counterpart?: string; tone: 'expected' | 'actual' }) {
  if (counterpart === undefined || counterpart === value) return <code>{value}</code>;
  const [prefix, change, suffix] = changedCharacters(value, counterpart);
  return <code data-review-case-diff={tone}>{prefix}{change && <mark>{change}</mark>}{suffix}</code>;
}

function VerificationDetails({ check, versions, formulaTarget }: {
  check: VerificationRow;
  versions?: ReviewVersions;
  formulaTarget?: FormulaTarget;
}) {
  const { t } = useTranslation();
  const cases = useMemo(() => readVerificationCases(check.output), [check.output]);
  const version = check.workspace_version;
  const matched = version && version !== 'unstable' && version === versions?.current && version === versions.snapshot;
  const state = version === 'unstable' ? 'unstable' : matched ? check.status === 'pass' ? 'pass' : 'fail' :
    !version ? 'unknown' : !versions ? 'checking' : versions.current && version !== versions.current ? 'stale' :
      version === versions.current && versions.snapshot ? 'different' : 'unknown';

  return <>
    <div className="turn-review-detail-run">
      <code title={check.command}>{check.command}</code>
      <span data-review-detail-state={state}>{state === 'pass' && <Check size={14} aria-hidden="true" />}
        {state === 'fail' && <X size={14} aria-hidden="true" />}{t(`chat.review.result.${state}`)}</span>
    </div>
    {version && version !== 'unstable' && <dl className="turn-review-detail-version">
      <dt>{t('chat.review.testedVersion')}</dt><dd><code data-review-tested-version>{version}</code></dd>
    </dl>}
    {formulaTarget && version === versions?.snapshot && cases.some(item => item.status === 'fail') &&
      <button type="button" className="tc-btn-secondary turn-review-locate" title={`${formulaTarget.path}:${formulaTarget.line}`} onClick={formulaTarget.onLocate}>
        <LocateFixed size={15} aria-hidden="true" />{t('chat.review.locateFormula', { line: formulaTarget.line })}
      </button>}
    {cases.length > 0 ? <div className="turn-review-case-table">
      <table aria-label={t('chat.review.caseTable')}>
        <thead><tr><th scope="col">{t('chat.review.caseInput')}</th><th scope="col">{t('chat.review.caseExpected')}</th>
          <th scope="col">{t('chat.review.caseActual')}</th><th scope="col">{t('chat.review.caseResult')}</th></tr></thead>
        <tbody>{cases.map((item, index) => <tr key={index} data-review-case={item.status}>
          <td><code>{item.input}</code></td>
          <td><CaseValue value={item.expected} counterpart={item.status === 'fail' ? item.actual : undefined} tone="expected" /></td>
          <td><CaseValue value={item.actual} counterpart={item.status === 'fail' ? item.expected : undefined} tone="actual" /></td>
          <td data-review-case-status={item.status}>{item.status === 'pass' ? <Check size={13} aria-hidden="true" /> : <X size={13} aria-hidden="true" />}
            {t(item.status === 'pass' ? 'chat.verify.pass' : 'chat.verify.fail')}</td>
        </tr>)}</tbody>
      </table>
    </div> : <p className="turn-review-detail-note">{t('chat.review.noCases')}</p>}
    {check.output_truncated > 0 && <p className="turn-review-detail-note">{t('chat.review.casesTruncated')}</p>}
    {check.output?.trim() && <details open={cases.length ? undefined : true} className="turn-review-raw-output">
      <summary>{t('chat.review.rawOutput')}</summary><pre>{check.output}</pre>
    </details>}
  </>;
}

export function ReviewEvidencePanel({ detail, versions, onClose, formulaTarget }: {
  detail: ReviewEvidenceDetail;
  versions?: ReviewVersions;
  onClose: () => void;
  formulaTarget?: FormulaTarget;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const close = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => { close.current?.focus({ preventScroll: true }); }, [detail]);
  const formula = detail.kind === 'formula' ? detail.formula : undefined;

  return <section className="turn-review-detail-panel" aria-labelledby={titleId} data-review-detail={detail.kind}>
    <header className="turn-review-detail-header">
      <h3 id={titleId}>{t(detail.kind === 'formula' ? 'chat.review.basis' : 'chat.review.verificationDetails')}</h3>
      <button type="button" className="tc-btn-secondary" ref={close} onClick={onClose}>
        <X size={14} aria-hidden="true" />{t('chat.review.closeDetails')}
      </button>
    </header>
    <div className="turn-review-detail-body">
      {detail.kind === 'verification' ? <VerificationDetails check={detail.check} versions={versions} formulaTarget={formulaTarget} /> : formula && <>
        <div className="turn-review-detail-location"><code>{formula.path}</code>
          <span>{t('chat.review.formulaLocation', { lines: formulaLines(formula) })}</span></div>
        <p className="turn-review-detail-basis">{formula.basis}</p>
        {detail.before && <section className="turn-review-formula-code"><h4>{t('chat.review.before')}</h4><pre>{detail.before}</pre></section>}
        {detail.after && <section className="turn-review-formula-code"><h4>{t('chat.review.after')}</h4><pre>{detail.after}</pre></section>}
        {formula.check && <p className="turn-review-detail-note">{t('chat.review.reportedCheck', { check: formula.check })}</p>}
      </>}
    </div>
  </section>;
}
