import { useEffect, useRef, useState } from 'react';
import { FileSearch, Minus, Plus, X } from 'lucide-react';
import type { PDFDocumentLoadingTask } from 'unpdf/pdfjs';
import type { KbCitationRef } from '../../../shared/blocks';
import { citationPageLabel } from '../../../shared/kb-location';
import { api } from '../../api';
import './kb-original-page.css';

interface Props {
  citation: Pick<KbCitationRef, 'locator' | 'sessionTitle' | 'sourceLabel' | 'snippet'>;
  target: { sessionId: string } & ({ messageId: string; citationId: string } | { pickToken: string });
}

function OriginalDialog({ citation, target, onClose }: Props & { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [pageNumber, setPageNumber] = useState<number>();
  const [text, setText] = useState<{ kind: 'html' | 'indexed'; text: string }>();
  const [error, setError] = useState('');
  const [zoom, setZoom] = useState(100);
  const [attempt, setAttempt] = useState(0);
  const { sessionId } = target;
  const pickToken = 'pickToken' in target ? target.pickToken : undefined;
  const messageId = 'messageId' in target ? target.messageId : undefined;
  const citationId = 'citationId' in target ? target.citationId : undefined;
  const location = citationPageLabel({ ...citation, sourceType: 'native' });

  useEffect(() => {
    const modal = dialog.current;
    modal?.showModal();
    return () => modal?.close();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let task: PDFDocumentLoadingTask | undefined;
    setError('');
    setPageNumber(undefined);
    setText(undefined);
    async function load() {
      const response = pickToken
        ? await api.post('/api/knowledge/preview', {
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId, token: pickToken }), signal,
        })
        : await api.get(`/api/knowledge/citations/${[sessionId, messageId!, citationId!].map(encodeURIComponent).join('/')}/original`, { signal });
      if (!response.ok) {
        const reason = await response.json().catch(() => null);
        throw new Error(reason?.error || '原文件暂时无法读取。');
      }
      if (response.headers.get('content-type')?.includes('application/json')) {
        const original = await response.json();
        if ((original?.kind !== 'html' && original?.kind !== 'indexed') || typeof original.text !== 'string') {
          throw new Error('无法读取原文片段。');
        }
        if (!signal.aborted) setText(original);
        return;
      }
      const number = Number(response.headers.get('x-clab-pdf-page'));
      if (!Number.isSafeInteger(number) || number < 1) throw new Error('这段资料没有可定位的 PDF 页码。');
      const [bytes, pdfjs] = await Promise.all([
        response.arrayBuffer(), import('unpdf/pdfjs'),
        import('unpdf').then(({ registerImageDecoders }) => registerImageDecoders()),
      ]);
      if (signal.aborted || !canvas.current) return;
      task = pdfjs.getDocument({data:new Uint8Array(bytes), useWorkerFetch:false, useWasm:false, enableXfa:false});
      const doc = await task.promise;
      if (signal.aborted) return;
      if (number > doc.numPages) throw new Error('当前 PDF 已没有这一页，可以核对回复中保存的原文。');
      const page = await doc.getPage(number);
      if (signal.aborted || !canvas.current) return;
      const size = page.getViewport({ scale:1 });
      const scale = Math.min(1800 / size.width, 2550 / size.height);
      const viewport = page.getViewport({ scale });
      const el = canvas.current;
      el.width = Math.ceil(viewport.width);
      el.height = Math.ceil(viewport.height);
      await page.render({canvas:el, viewport}).promise;
      if (!signal.aborted) setPageNumber(number);
    }
    void load().catch((err:unknown) => {
      if (!signal.aborted) setError(err instanceof Error ? err.message : '无法显示原页。');
    }).finally(() => {
      if (task && !task.destroyed) void task.destroy().catch(() => {});
    });
    return () => { controller.abort(); if (task && !task.destroyed) void task.destroy().catch(() => {}); };
  }, [sessionId, messageId, citationId, pickToken, attempt]);
  return <dialog ref={dialog} className="kb-original-dialog" aria-label="查看原文" data-text-preview={text ? '' : undefined}
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <div className="kb-original-head">
      <div><strong>{citation.sessionTitle || '原文'}</strong>
        <small>{[citation.sourceLabel, pageNumber ? `当前文件 · PDF 第 ${pageNumber} 页` : location].filter(Boolean).join(' · ')}</small>
      </div>
      {pageNumber && <div className="kb-original-zoom">
        <button type="button" aria-label="缩小原页" onClick={() => setZoom(n => n - 25)} disabled={zoom <= 75}><Minus size={15}/></button>
        <span>{zoom}%</span>
        <button type="button" aria-label="放大原页" onClick={() => setZoom(n => n + 25)} disabled={zoom >= 250}><Plus size={15}/></button>
      </div>}
      <button type="button" className="kb-original-close" aria-label="关闭原文" onClick={onClose}><X size={17}/></button>
    </div>
    <div className="kb-original-body">
      {error ? <div className="kb-original-status" role="alert"><p>{error}</p><button type="button" className="kb-link" onClick={() => setAttempt(n => n + 1)}>重试</button></div>
        : !pageNumber && !text && <div className="kb-original-status" role="status">正在读取原文…</div>}
      {text && <blockquote className="kb-original-excerpt">
        <b>{text.kind === 'html' ? '定位到的原文' : '索引中的原文片段'}</b>{text.text}
      </blockquote>}
      <canvas ref={canvas} role="img" aria-label={pageNumber ? `PDF 原文第 ${pageNumber} 页` : 'PDF 原文'} hidden={!pageNumber}
        style={{ width:zoom+'%' }}/>
    </div>
    {citation.snippet && (!text || text.text !== citation.snippet) && <blockquote className="kb-original-snapshot">
      <b>{pickToken ? '本次检索片段' : '回答引用的片段'}</b>{citation.snippet}
    </blockquote>}
  </dialog>;
}

export function KbOriginalPage({ visible = true, ...props }: Props & { visible?: boolean }) {
  const { citation } = props;
  const [open, setOpen] = useState(false);
  useEffect(() => { if (!visible) setOpen(false); }, [visible]);
  if (!citation.locator) return null;
  const notion = /^https:\/\/www\.notion\.so\/[a-f\d]{32}(?:#[a-f\d]{32})?(?=$| · )/i.exec(citation.locator);
  if (notion) return <a className="kb-link" href={notion[0]} target="_blank" rel="noopener noreferrer">打开 Notion 原文</a>;
  return <>
    <button type="button" className="kb-link kb-original-trigger" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <FileSearch size={14} aria-hidden="true"/>查看原文
    </button>
    {visible && open && <OriginalDialog {...props} onClose={() => setOpen(false)}/>}
  </>;
}
