import { useEffect, useState } from 'react';
import type { BookChanges } from '../../shared/research-book';
import { api } from '../api';

async function readChanges(response: Response): Promise<BookChanges> {
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(data?.error || '请重新打开当前版本的对照。');
  }
  return response.json();
}

export function BookChangesPanel({ path, onAdopted }: { path: string; onAdopted: (figure: boolean) => void }) {
  const [edition, setEdition] = useState<BookChanges>();
  const [selected, setSelected] = useState<number[]>([]);
  const [figure, setFigure] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    void api.get(`${path}/changes`, { signal: controller.signal }).then(readChanges).then(data => {
      if (controller.signal.aborted) return;
      setEdition(data);
      setSelected(data.adopted?.ids ?? []);
      setFigure(data.adopted?.figure ?? false);
    }).catch(cause => { if (!controller.signal.aborted) setError((cause as Error).message); });
    return () => controller.abort();
  }, [path]);

  async function save() {
    if (!edition || saving) return;
    setSaving(true);
    setError('');
    setSaved(false);
    try {
      const response = await api.post(`${path}/adoption`, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: edition.revision, ids: selected, figure }),
      });
      setEdition(await readChanges(response));
      setSaved(true);
      onAdopted(figure);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return <section aria-label="改动对照与采纳" className="grid gap-3 border-t border-[var(--tc-edge)] pt-3">
    <header className="flex flex-wrap items-baseline justify-between gap-2">
      <h4 className="font-semibold">改动对照</h4>
      {edition && <span className="text-caption text-[var(--td-text-color-secondary)]">稿件 {edition.sourceVersion.slice(0, 8)}</span>}
    </header>
    {error && <p role="alert" className="text-[var(--td-error-color)]">{error}</p>}
    {!edition && !error && <p role="status">正在读取对照…</p>}
    {edition && <>
      {edition.changes.length === 0 && <p>本轮没有通过复核的文字改动。</p>}
      {edition.changes.map((change, index) => <article key={change.id} className="grid gap-2 rounded-lg border border-[var(--tc-edge)] p-3">
        <label className="flex items-center gap-2 font-medium">
          <input type="checkbox" checked={selected.includes(change.id)} disabled={saving} onChange={event => {
            const checked = event.target.checked;
            setSaved(false);
            setSelected(ids => checked ? [...ids, change.id] : ids.filter(id => id !== change.id));
          }} />
          采纳改动 {index + 1}
        </label>
        <div className="grid gap-2 sm:grid-cols-2">
          <div className="grid min-w-0 gap-1">
            <h5 className="text-caption text-[var(--td-text-color-secondary)]">改前</h5>
            <p className="whitespace-pre-wrap break-words">{change.before}</p>
          </div>
          <div className="grid min-w-0 gap-1">
            <h5 className="text-caption text-[var(--td-text-color-secondary)]">改后</h5>
            <p className="whitespace-pre-wrap break-words">{change.after}</p>
          </div>
        </div>
      </article>)}
      {edition.figure && <label className="flex items-center gap-2">
        <input type="checkbox" checked={figure} disabled={saving} onChange={event => {
          setSaved(false);
          setFigure(event.target.checked);
        }} />
        采纳配图「{edition.figure}」
      </label>}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {saved && <span role="status" className="text-caption">已保存采纳稿</span>}
        <button type="button" className="tc-btn-brand" onClick={() => void save()} disabled={saving}>保存采纳稿</button>
      </div>
    </>}
  </section>;
}
