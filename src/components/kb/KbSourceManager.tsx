import { EnumSelect } from '../EnumSelect';
import { useRef, useState } from 'react';
import { hasNativeDialogs, localFilePath, pickDirectory } from '../../workspace';
import { BINDING_KIND_LABEL, formatTime } from './format';
import { addKnowledgeSource, indexKnowledgeSource, isSourceIndexing, removeKnowledgeSource } from './kbApi';
import type { KnowledgeBinding } from './types';

interface Props {
  sources: KnowledgeBinding[];
  onRefresh: () => void;
  onRemove: (id: string) => void;
  expanded?: boolean;
}

const errorText = (error: unknown) => error instanceof Error ? error.message : '操作失败，请重试。';

export function KbSourceManager({ sources, onRefresh, onRemove, expanded }: Props) {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState('papers');
  const [path, setPath] = useState('');
  const [label, setLabel] = useState('');
  const [adding, setAdding] = useState(false);
  const [confirmId, setConfirmId] = useState('');
  const [removing, setRemoving] = useState('');
  const [feedback, setFeedback] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);
  const directoryOnly = kind === 'obsidian' || kind === 'folder';

  async function add() {
    if (!path.trim() || adding) return;
    setAdding(true);
    try {
      const result = await addKnowledgeSource({ kind, path: path.trim(), label: label.trim() || undefined });
      setPath('');
      setLabel('');
      setFeedback(`已添加「${result.source.label}」。点「建立索引」后即可检索。`);
      onRefresh();
    } catch (e) {
      setFeedback(errorText(e));
    } finally {
      setAdding(false);
    }
  }

  async function update(source: KnowledgeBinding) {
    const job = indexKnowledgeSource(source.id);
    setFeedback(`正在为「${source.label}」建立索引。关闭面板后会继续。`);
    try {
      const { source: updated } = await job;
      setFeedback(`「${updated.label}」索引已更新，共 ${updated.documents} 条证据。`);
    } catch (e) {
      setFeedback(errorText(e));
    }
  }

  async function remove(source: KnowledgeBinding) {
    setRemoving(source.id);
    try {
      await removeKnowledgeSource(source.id);
      setConfirmId('');
      onRemove(source.id);
      setFeedback(`已解除「${source.label}」的绑定。`);
      onRefresh();
    } catch (e) {
      setFeedback(errorText(e));
    } finally {
      setRemoving('');
    }
  }

  return (
    <div className="kb-bindings">
      {!expanded && <button type="button" className="kb-link" data-kb-manage-sources aria-expanded={open}
        onClick={() => setOpen(value => !value)}>{open ? '收起资料源管理' : '管理资料源'}</button>}
      {(expanded || open) && (
        <div className="kb-binding-body">
          {sources.some(source => source.indexing) && <button type="button" className="kb-link" onClick={onRefresh}>刷新索引状态</button>}
          {sources.map(source => (
            <article key={source.id} className="kb-binding" data-kb-binding={source.id}>
              <div className="kb-section-head">
                <b>{source.label}</b>
                <small>{BINDING_KIND_LABEL[source.kind] || source.kind}</small>
              </div>
              <p className="kb-results-meta kb-binding-path">{source.path}</p>
              <p className="kb-results-meta">{source.indexedAt
                ? `${source.documents} 条证据 · 上次更新 ${formatTime(source.indexedAt)}`
                : '待建立索引'}</p>
              {!!source.warningCount && <details className="kb-results-meta">
                <summary>{source.warningCount} 条索引提示</summary>
                {source.warnings?.map((item, i) => <p key={i}>{item}</p>)}
              </details>}
              <div className="kb-inline-actions">
                <button type="button" className="kb-btn" data-kb-source-index
                  disabled={isSourceIndexing(source.id) || source.indexing || removing === source.id} onClick={() => void update(source)}>
                  {isSourceIndexing(source.id) || source.indexing ? '正在建立索引…' : source.indexedAt ? '更新索引' : '建立索引'}
                </button>
                {confirmId === source.id ? <>
                  <button type="button" className="kb-btn kb-btn-danger" disabled={removing === source.id}
                    onClick={() => void remove(source)}>确认解除绑定</button>
                  <button type="button" className="kb-link" onClick={() => setConfirmId('')}>取消</button>
                </> : <button type="button" className="kb-link" disabled={isSourceIndexing(source.id) || source.indexing}
                  onClick={() => setConfirmId(source.id)}>解除绑定</button>}
              </div>
            </article>
          ))}
          <form className="kb-binding-form" onSubmit={e => { e.preventDefault(); void add(); }}>
            <h4 className="kb-section-title">添加本机资料源</h4>
            <div className="grid min-w-0 gap-1 text-caption">资料类型
              <EnumSelect label="资料类型" size="field" value={kind} onChange={setKind}
                options={Object.entries(BINDING_KIND_LABEL).map(([value, label]) => ({ value, label }))} />
            </div>
            <label>资料源名称（可选）
              <input className="kb-input" value={label} onChange={e => setLabel(e.target.value)} placeholder="例如：光伏项目论文" />
            </label>
            <label>本机路径
              <input className="kb-input" value={path} onChange={e => setPath(e.target.value)}
                placeholder={directoryOnly ? '目录的完整路径' : '文件或目录的完整路径'} required />
            </label>
            <div className="kb-inline-actions">
              {hasNativeDialogs() && <>
                <button type="button" className="kb-btn" onClick={async () => {
                  const picked = await pickDirectory();
                  if (picked) setPath(picked);
                }}>选目录</button>
                {!directoryOnly && <>
                  <input type="file" hidden ref={fileInput} onChange={e => {
                    const file = e.target.files?.[0];
                    if (file) {
                      const picked = localFilePath(file);
                      if (picked) setPath(picked);
                      else setFeedback('请输入所选文件的完整路径。');
                    }
                    e.target.value = '';
                  }} />
                  <button type="button" className="kb-btn" onClick={() => fileInput.current?.click()}>选文件</button>
                </>}
              </>}
              <button type="submit" className="kb-btn kb-btn-primary" disabled={!path.trim() || adding}>
                {adding ? '正在添加…' : '添加资料源'}
              </button>
            </div>
          </form>
          {feedback && <p role="status" className="kb-results-meta">{feedback}</p>}
        </div>
      )}
    </div>
  );
}
