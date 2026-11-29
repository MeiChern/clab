import type { WorkspaceFileDiff } from '../../shared/worktree-review';

export function WorkspaceIndexReview({ changes, file, busy, onSelect, onStage }: {
  changes: { stagedFiles: string[]; unstagedFiles: string[] };
  file?: WorkspaceFileDiff;
  busy: boolean;
  onSelect: (path: string) => void;
  onStage?: (action: 'stage' | 'unstage', hunkId?: string) => void;
}) {
  const patchClass = 'max-h-64 overflow-auto rounded-md bg-[var(--tc-fill-hover)] p-2 text-caption';
  const button = 'tc-btn-secondary';
  return <>
    {(['unstagedFiles', 'stagedFiles'] as const).map(key => changes[key].length > 0 && <section key={key}>
      <h4 className="text-caption font-medium">{key === 'stagedFiles' ? '已暂存' : '未暂存'} · {changes[key].length}</h4>
      <ul className="max-h-32 overflow-auto text-caption">
        {changes[key].map(filename => <li key={filename}>
          <button type="button" disabled={busy} aria-pressed={file?.path === filename} onClick={() => onSelect(filename)}
            className="break-all text-left underline">{filename}</button>
        </li>)}
      </ul>
    </section>)}
    {file && <div className="space-y-2 rounded-md border border-[var(--tc-edge)] p-2">
      <p className="break-all text-caption">{file.path}</p>
      {(['unstaged', 'staged'] as const).map(key => {
        const section = file[key];
        const action = key === 'staged' ? 'unstage' : 'stage';
        const label = key === 'staged' ? '取消暂存' : '暂存';
        if (!section.patch) return null;
        return <section key={key} className="space-y-1">
          {onStage && <button type="button" className={button} disabled={busy} onClick={() => onStage(action)}>
            {label}文件
          </button>}
          {section.hunks.length ? section.hunks.map((hunk, index) => <div key={hunk.id}>
            <pre className={patchClass}>{hunk.patch}</pre>
            {onStage && <button type="button" className={button} disabled={busy} onClick={() => onStage(action, hunk.id)}>
              {label}变更块 {index + 1}
            </button>}
          </div>) : <pre className={patchClass}>{section.patch}</pre>}
        </section>;
      })}
    </div>}
  </>;
}
