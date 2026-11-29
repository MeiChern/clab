import { EnumSelect } from './EnumSelect';
import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Copy, ExternalLink } from 'lucide-react';
import { Popup } from 'tdesign-react';
import type { ExternalEditorBridge, ExternalEditorOption, ExternalEditorPreferences } from '../../shared/external-editor';
import type { ReviewSide } from '../../shared/turn-review-diff';
import { api } from '../api';
import { useTranslation } from '../i18n';

type ReviewLocation = { side: ReviewSide; line: number };
type EditorTarget = { path: string; line?: number };
export type ReviewEditorNotice = 'copied' | 'copyFailed' | 'failed' | 'moved' | 'missing' | 'fileOnly' | 'unavailable' | 'restricted';

export function ReviewEditorMenu({ filePath, fileUrl, location, onNotice }: {
  filePath: string;
  fileUrl: string;
  location: ReviewLocation;
  onNotice: (notice?: ReviewEditorNotice) => void;
}) {
  const { t } = useTranslation();
  const bridge = (window as Window & { clab?: Partial<ExternalEditorBridge> }).clab;
  const [prefs, setPrefs] = useState<ExternalEditorPreferences | null>(null);
  const [working, setWorking] = useState(false);
  const [visible, setVisible] = useState(false);
  const menuLocation = useRef(location);
  const menuButton = useRef<HTMLButtonElement>(null);
  const label = (editor: ExternalEditorOption) => editor.id === 'system' ? t('chat.review.editor.system') : editor.label;
  const preferred = prefs?.editors.find(editor => editor.id === prefs.defaultId);

  useEffect(() => {
    let current = true;
    void bridge?.listExternalEditors?.().then(result => { if (current) setPrefs(result); }).catch(() => {});
    return () => { current = false; };
  }, [bridge]);

  function openMenu(next: boolean) {
    if (next) {
      menuLocation.current = location;
      void bridge?.listExternalEditors?.().then(setPrefs).catch(() => {});
    }
    setVisible(next);
  }

  async function openEditor(where: ReviewLocation, editor?: string) {
    if (!bridge?.openInEditor || working) return;
    setVisible(false);
    onNotice();
    setWorking(true);
    try {
      const response = await api.get(`${fileUrl}/editor?${new URLSearchParams({ side: where.side, line: String(where.line) })}`);
      if (response.status === 404) return onNotice('missing');
      if (!response.ok) return onNotice('failed');
      const target = await response.json() as EditorTarget;
      const result = await bridge.openInEditor(target.path, target.line, editor);
      if (result === 'failed') return onNotice('failed');
      if (result === 'unavailable') return onNotice('unavailable');
      if (result === 'system-restricted') return onNotice('restricted');
      if (target.line === undefined) return onNotice('moved');
      if (result === 'file') onNotice('fileOnly');
    } catch { onNotice('failed'); }
    finally { setWorking(false); }
  }

  async function configure(editor?: string) {
    if (!bridge || working) return;
    onNotice();
    setWorking(true);
    try {
      const next = editor ? await bridge.setDefaultExternalEditor?.(editor) : await bridge.chooseCustomExternalEditor?.();
      if (next) setPrefs(next);
      else if (editor) onNotice('unavailable');
    } catch { onNotice('failed'); }
    finally { setWorking(false); }
  }

  async function copyLocation() {
    setVisible(false);
    try {
      await navigator.clipboard.writeText(`${filePath}:${menuLocation.current.line}`);
      onNotice('copied');
    } catch { onNotice('copyFailed'); }
  }

  return <div className="turn-review-editor">
    <button type="button" className="tc-btn-secondary" disabled={!bridge?.openInEditor || working}
      title={preferred ? t('chat.review.editor.defaultHint', { editor: label(preferred) }) : t('chat.review.editor')}
      onMouseDown={event => event.preventDefault()} onClick={() => void openEditor(location)}>
      <ExternalLink size={14} aria-hidden="true" /> {t('chat.review.editor')}
    </button>
    <Popup visible={visible} onVisibleChange={openMenu} trigger="click" placement="bottom-right" zIndex={3900}
      content={<div className="turn-review-editor-menu" aria-label={t('chat.review.editor.options')}
        onKeyDown={event => {
          if (event.key !== 'Escape') return;
          event.stopPropagation();
          setVisible(false);
          menuButton.current?.focus();
        }}>
        {!!prefs?.editors.length && <>
          <div className="turn-review-editor-default">
            {t('chat.review.editor.default')}
            <EnumSelect label={t('chat.review.editor.default')} size="field" value={prefs.defaultId} disabled={working}
              onChange={value => void configure(value)}
              options={prefs.editors.map(editor => ({ value: editor.id, label: label(editor) }))} />
          </div>
          <div className="turn-review-editor-options" role="group" aria-label={t('chat.review.editor.openOnce')}>
            <span>{t('chat.review.editor.openOnce')}</span>
            {prefs.editors.map(editor => <button type="button" key={editor.id} disabled={working}
              onClick={() => void openEditor(menuLocation.current, editor.id)}>
              {label(editor)} <small>{t(editor.supportsLine ? 'chat.review.editor.goto' : 'chat.review.editor.openFile')}</small>
            </button>)}
          </div>
        </>}
        {bridge?.chooseCustomExternalEditor && <button type="button" disabled={working} onClick={() => void configure()}>
          {t('chat.review.editor.custom')}</button>}
        <button type="button" onClick={() => void copyLocation()}><Copy size={14} aria-hidden="true" /> {t('chat.review.editor.copy')}</button>
      </div>}>
      <button ref={menuButton} type="button" className="tc-btn-secondary turn-review-editor-menu-button"
        aria-label={t('chat.review.editor.options')} aria-expanded={visible}
        onMouseDown={event => event.preventDefault()}><ChevronDown size={14} aria-hidden="true" /></button>
    </Popup>
  </div>;
}
