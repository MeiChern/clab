import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { Check, ChevronDown, ClipboardList, RefreshCw } from 'lucide-react';
import { api } from '../api';
import { buildDiffHunks } from '../../shared/trace';
import { toolCallsOfBlocks } from '../../shared/blocks';
import type { Message, RegisteredAgent } from '../types';
import { sumTurnUsage, turnUsageDuration, type TurnUsageEntry } from '../../shared/turn-usage';
import { DiffView } from './DiffView';
import { ProviderReceipt } from './ProviderReceipt';
import { FeatureDialog } from './FeatureDialog';
import { turnPreviewText } from './ConversationTurnRail';
import { useTranslation } from '../i18n';

type Entry = TurnUsageEntry & { id: string; agentId: string; model?: string; providerReceipt?: Message['providerReceipt'] };
type Change = { id: string; path: string; kind: string; revertedAt?: string | null };
type FileDetail = { before: string | null; after: string | null };
type RoundLabel = { id: string; at: number; title?: string };
type RoundRecords = { rounds: RoundLabel[]; round?: RoundLabel & {
  entries: Entry[]; elapsedMs?: number; approximate?: boolean; history?: boolean; running?: boolean;
  files: { status: string; root?: string; changes: Change[] };
} };

const FILE_STATUS: Record<string, string> = {
  pending: '正在保存这轮的文件改动。',
  history: '这轮没有保存文件快照。',
  'no-workspace': '这轮未绑定工作文件夹。',
  unavailable: '这轮的文件快照不可用。',
  overlap: '这轮有其他任务同时操作同一文件夹，无法归属改动。',
  partial: '这里只显示已记录的文本文件改动。',
};
const FILE_KIND: Record<string, string> = { added: '新增', edited: '编辑', deleted: '删除' };
const RUN_STATUS: Record<string, string> = { running: '执行中', ok: '完成', error: '失败', aborted: '已停止', interrupted: '已中断', history: '历史记录' };
const LABELS: Record<string, string> = { codex: 'Codex', gemini: 'Gemini', zcode: 'ZCode',
  'antigravity-cli': 'Antigravity', 'antigravity': 'Antigravity', qoder: 'Qoder', workbuddy: 'WorkBuddy', claude: 'Claude Code' };
const action = 'rounded-md border border-[var(--tc-edge)] px-3 py-1.5 text-sm hover:bg-[var(--tc-fill-hover)] disabled:opacity-50';
const seconds = (value: number) => (value / 1000).toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' 秒';

async function json<T>(promise: Promise<Response>): Promise<T> {
  const response = await promise;
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(body?.error || '暂时无法读取记录。');
  return body;
}

function RoundPicker({ rounds, current, disabled, onChoose }: {
  rounds: readonly RoundLabel[];
  current: RoundLabel;
  disabled: boolean;
  onChoose: (id: string) => void;
}) {
  const { t, locale } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  const date = new Intl.DateTimeFormat(locale, {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const label = (round: RoundLabel) => turnPreviewText(round.title ?? '', 180) || t('chat.turnNav.attachment');
  const time = (round: RoundLabel) => <time dateTime={new Date(round.at).toISOString()}>{date.format(round.at)}</time>;
  useEffect(() => {
    if (expanded) list.current?.querySelector<HTMLButtonElement>('[aria-current]')?.focus();
  }, [expanded]);
  const close = () => {
    setExpanded(false);
    trigger.current?.focus({ preventScroll: true });
  };
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' && expanded) {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (!expanded || !list.current || !['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    const options = Array.from(list.current.querySelectorAll('button'));
    const index = options.findIndex(option => option === event.target);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1
      : Math.max(0, Math.min(options.length - 1, index + (event.key === 'ArrowUp' ? -1 : 1)));
    event.preventDefault();
    options[next]?.focus();
  };
  return (
    <div className="tc-round-picker" onKeyDown={move} onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget)) setExpanded(false);
    }}>
      <span className="tc-round-picker-label" id={`${id}-label`}>轮次</span>
      <button type="button" ref={trigger} className="tc-round-picker-trigger" data-turn-records-picker
        aria-labelledby={`${id}-label ${id}-current`} aria-expanded={expanded} aria-controls={`${id}-list`}
        disabled={disabled} onClick={() => setExpanded(value => !value)}>
        <span className="tc-round-picker-title" id={`${id}-current`}>{label(current)}</span>
        {time(current)}
        <ChevronDown size={16} aria-hidden="true" />
      </button>
      {expanded && <div ref={list} className="tc-round-picker-list" data-turn-records-options
        id={`${id}-list`} role="group" aria-label="选择轮次">
        {rounds.map(item => (
          <button key={item.id} type="button" className="tc-round-option" aria-current={item.id === current.id || undefined}
            disabled={disabled} onClick={() => { close(); onChoose(item.id); }}>
            <span className="tc-round-picker-title">{label(item)}</span>
            {time(item)}
            <Check size={14} aria-hidden="true" style={{ visibility: item.id === current.id ? 'visible' : 'hidden' }} />
          </button>
        ))}
      </div>}
    </div>
  );
}

function Usage({ entries, elapsedMs, approximate, history, running }: NonNullable<RoundRecords['round']>) {
  const byAgent = new Map<string, Entry[]>();
  for (const entry of entries) {
    const calls = byAgent.get(entry.agentId) ?? [];
    calls.push(entry);
    byAgent.set(entry.agentId, calls);
  }
  const totals = sumTurnUsage(entries);
  return (
    <section className="grid gap-2" aria-label="耗时与 Token">
      <p className="text-sm" data-turn-usage>
        {running ? <>本轮执行中 · </> : elapsedMs != null && <>{approximate ? '估算耗时' : '总耗时'} <strong>{seconds(elapsedMs)}</strong> · </>}
        {totals.tokens != null ? <>{totals.missingTokens || running || history ? '已上报 Token' : '总 Token'} <strong>{totals.tokens.toLocaleString()}</strong></>
          : running && !totals.missingTokens ? '等待 Token 上报' : 'Token 未上报'}
        {totals.missingTokens > 0 && <> · {totals.missingTokens} 次缺报</>}
        {totals.pending > 0 && <> · {totals.pending} 次运行中</>}
      </p>
      {[...byAgent].map(([id, calls]) => {
        const totals = sumTurnUsage(calls);
        return (
          <details key={id} className="border-t border-[var(--tc-edge)] py-2">
            <summary className="cursor-pointer break-words text-sm">
              <strong>{LABELS[id] ?? id}</strong> · {totals.calls} 次调用{calls.length > totals.calls && ` · 跳过 ${calls.length - totals.calls} 条`}
              {entries.length > 1 && totals.durationMs != null && <> · 累计 {seconds(totals.durationMs)}</>}
              {entries.length > 1 && totals.tokens != null && <> · {totals.tokens.toLocaleString()} Token</>}
              {entries.length > 1 && totals.missingTokens > 0 && <> · {totals.missingTokens} 次缺报</>}
            </summary>
            <ol className="mt-2 grid gap-1 text-sm text-[var(--td-text-color-secondary)]">
              {calls.map((call, index) => {
                const duration = turnUsageDuration(call);
                return <li key={call.id} className="break-words">
                  第 {index + 1} 条 · {call.providerReceipt ? '' : (call.model || '默认模型') + ' · '}{call.status === 'skipped' ? '已跳过' : RUN_STATUS[call.status] ?? call.status}
                  {call.status !== 'skipped' && (duration != null ? ' · ' + seconds(duration) : call.status === 'running' ? '' : ' · 耗时未知')}
                  {call.status !== 'skipped' && (call.tokens != null ? ' · ' + call.tokens.toLocaleString() + ' Token' : call.status === 'running' ? '' : ' · Token 未上报')}
                  {call.providerReceipt && <ProviderReceipt receipt={call.providerReceipt} />}
                </li>;
              })}
            </ol>
          </details>
        );
      })}
    </section>
  );
}

function skillsFromLatestTurn(messages: readonly Message[]) {
  const byAgent = new Map<string, Set<string>>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === 'user') break;
    if (!message.agentId) continue;
    const calls = message.blocks?.length ? toolCallsOfBlocks(message.blocks) : message.toolCalls;
    for (const call of Array.isArray(calls) ? calls : []) {
      if (call.status !== 'completed' || call.isError) continue;
      const input = call.input;
      const tool = call.name.toLowerCase();
      let skill: unknown;
      if (tool === 'skill') {
        skill = input?.skill ?? input?.name;
      } else {
        let file: unknown;
        if (['read', 'readfile', 'read_file'].includes(tool)) {
          file = input?.file_path ?? input?.filePath ?? input?.path ?? input?.absolute_path;
        } else if (tool === 'bash' && typeof input?.command === 'string' && call.result?.trim()) {
          // Only recognize direct file reads, including commands wrapped by Codex in a shell.
          file = /(?:^|(?:-c|-lc|-command)\s+['"])\s*(?:cat|Get-Content)\s+(?:(?:-LiteralPath|-Path)\s+)?["']?([^\r\n"'|;]+?[\\/]SKILL\.md)(?=$|[\s"'|;])/i.exec(input.command)?.[1];
        }
        if (typeof file === 'string') skill = /(?:^|[\\/])([^\\/]+)[\\/]SKILL\.md$/i.exec(file)?.[1];
      }
      if (typeof skill !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{N}_.:-]{0,79}$/u.test(skill)) continue;
      const names = byAgent.get(message.agentId) ?? new Set<string>();
      names.add(skill);
      byAgent.set(message.agentId, names);
    }
  }
  return Array.from(byAgent, ([agentId, names]) => ({ agentId, names: [...names].sort() }));
}

export function TurnRecordsButton({ sessionId, group }: {
  sessionId: string;
  group?: { messages: readonly Message[]; members: readonly RegisteredAgent[] };
}) {
  const [open, setOpen] = useState(false);
  const [roundId, setRoundId] = useState('');
  const [data, setData] = useState<RoundRecords>();
  const [fileId, setFileId] = useState<string>();
  const [detail, setDetail] = useState<FileDetail>();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [error, setError] = useState('');
  const path = `/api/sessions/${encodeURIComponent(sessionId)}/turn-records`;
  const loadedRound = data?.round;
  const round = !roundId || loadedRound?.id === roundId ? loadedRound : undefined;
  const rounds = data && loadedRound
    ? data.rounds.some(item => item.id === loadedRound.id) ? data.rounds : [...data.rounds, loadedRound]
    : data?.rounds ?? [];
  const selected = rounds.find(item => item.id === roundId) ?? loadedRound;
  const file = round?.files.changes.find(change => change.id === fileId);
  const skills = open && group && (!roundId || data?.rounds[0]?.id === roundId) ? skillsFromLatestTurn(group.messages) : [];

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void json<RoundRecords>(api.get(path + (roundId ? '?roundId=' + encodeURIComponent(roundId) : ''), { signal: controller.signal }))
      .then(next => { if (!controller.signal.aborted) setData(next); })
      .catch(error => { if (!controller.signal.aborted) setError(error.message); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [open, path, roundId, refreshVersion]);

  useEffect(() => {
    if (!fileId || !open) return;
    const controller = new AbortController();
    void json<FileDetail>(api.get(path + '/files/' + encodeURIComponent(fileId), { signal: controller.signal }))
      .then(next => { if (!controller.signal.aborted) setDetail(next); })
      .catch(error => { if (!controller.signal.aborted) setError(error.message); });
    return () => controller.abort();
  }, [open, fileId, path, refreshVersion]);

  async function undo() {
    if (!file || !round || busy || loading) return;
    setBusy(true);
    setError('');
    try {
      await json(api.post(path + '/files/' + encodeURIComponent(file.id) + '/revert', {
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmation: file.id }),
      }));
      setData(await json<RoundRecords>(api.get(path + '?roundId=' + encodeURIComponent(round.id))));
      setConfirm(false);
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }

  return (
    <>
      <button type="button" className="tc-icon-btn size-8 shrink-0 text-[var(--td-text-color-secondary)]"
        title="轮次记录" aria-label="轮次记录" data-turn-records
        onClick={() => {
          if (roundId) setData(undefined);
          setRoundId(''); setFileId(undefined); setDetail(undefined); setConfirm(false); setError(''); setOpen(true);
        }}>
        <ClipboardList size={16} aria-hidden="true" />
      </button>
      {open && <FeatureDialog title="轮次记录" width={660} height={350} onClose={() => { if (!busy) setOpen(false); }} actions={
          <button type="button" className="tc-icon-btn size-7 shrink-0 text-[var(--td-text-color-secondary)] aria-disabled:opacity-50"
            title="刷新轮次记录" aria-label="刷新轮次记录" aria-busy={loading} aria-disabled={loading || busy}
            onClick={() => {
              if (loading || busy) return;
              setRoundId(roundId || round?.id || '');
              setConfirm(false);
              setRefreshVersion(version => version + 1);
            }}>
            <RefreshCw size={14} aria-hidden="true" className={loading ? 'motion-safe:animate-spin' : undefined} />
          </button>
      }>
        <div className="clab-feature-body grid min-w-0 gap-4" data-turn-records-dialog>
          {error && <p role="alert" className="text-sm text-[var(--td-error-color)]">{error}</p>}
          {!data && !error && <p className="clab-feature-status" role="status">正在读取记录…</p>}
          {data && !selected && <p className="clab-feature-status">还没有轮次记录。</p>}
          {selected && <RoundPicker rounds={rounds} current={selected} disabled={busy} onChoose={id => {
            if (id === selected.id) return;
            setRoundId(id); setFileId(undefined); setDetail(undefined); setConfirm(false); setLoading(true);
          }} />}
          {selected && !round && !error && <p className="clab-feature-status" role="status">正在读取该轮次…</p>}
          {round && (
            <>
              <Usage {...round} />
              <section className="grid gap-2 border-t border-[var(--tc-edge)] pt-3">
                <h3 className="text-sm font-semibold">文件改动</h3>
                {FILE_STATUS[round.files.status] && <p className="text-sm">{FILE_STATUS[round.files.status]}</p>}
                {!round.files.changes.length && round.files.status === 'ready' && <p className="text-sm">这轮没有文件改动。</p>}
                {round.files.changes.map(change => (
                  <button type="button" key={change.id} disabled={busy || loading} aria-pressed={fileId === change.id}
                    className={action + ' text-left break-all'}
                    onClick={() => {
                      if (fileId === change.id) return;
                      setDetail(undefined); setError(''); setConfirm(false); setFileId(change.id);
                    }}>
                    {change.path} · {change.revertedAt ? '已撤销' : FILE_KIND[change.kind]}
                  </button>
                ))}
                {file && detail && (
                  <div className="grid min-w-0 gap-2" data-turn-file-detail>
                    <DiffView hunks={buildDiffHunks('edit', { oldText: detail.before ?? '', newText: detail.after ?? '' }) ?? []} />
                    {!file.revertedAt && (confirm ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm">恢复此文件到这一轮之前的版本？</span>
                        <button type="button" className={action} onClick={() => setConfirm(false)} disabled={busy}>取消</button>
                        <button type="button" className={action} onClick={() => void undo()} disabled={busy || loading}>确认撤销</button>
                      </div>
                    ) : <button type="button" className={action + ' justify-self-start'} disabled={loading} onClick={() => setConfirm(true)}>撤销这个文件</button>)}
                  </div>
                )}
              </section>
            </>
          )}
          {!!skills.length && <section className="grid gap-2 border-t border-[var(--tc-edge)] pt-3" data-group-turn-skills>
            <h3 className="text-sm font-semibold">本轮使用的技能</h3>
            <ul className="space-y-1 text-sm">
              {skills.map(({ agentId, names }) => <li key={agentId} className="break-words">
                <strong>{group?.members.find(member => member.id === agentId)?.name ?? agentId}</strong> · {names.join('、')}
              </li>)}
            </ul>
          </section>}
        </div>
      </FeatureDialog>}
    </>
  );
}
