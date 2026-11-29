import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { findSenderTextarea } from '../../senderEdit';
import { AlertTriangle, Check, ChevronDown, ChevronRight, Database, Lock, RefreshCw, RotateCcw, Settings2, X } from 'lucide-react';
import type {
  KbBackfillResult,
  KbScope,
  KbStatus,
  KbToolPolicy,
  KnowledgeBinding,
} from './types';
import {
  KbApiError,
  backfillKb,
  fetchKbStatus,
  fetchKbToolPolicy,
  fetchKnowledgeSources,
  patchKbPolicy,
  patchKbSession,
  patchKbToolEnabled,
  rebuildKb,
} from './kbApi';
import {
  KB_SCOPE_LABEL,
  KB_SCOPE_ORDER,
  formatBytes,
  formatShortTime,
  formatTime,
} from './format';
import { KbSearchSection } from './KbSearchSection';
import { KbReferences } from './KbReferences';
import { KbSourceManager } from './KbSourceManager';
import type { KbPanelRequest, KbTrace } from './panelEvents';
import './knowledge-dock.css';

export const KB_SCOPE_STORAGE_PREFIX = 'clab.kb.scope.';

export function readSavedKbScope(sessionId: string): KbScope {
  try {
    const saved = localStorage.getItem(`${KB_SCOPE_STORAGE_PREFIX}${sessionId}`);
    if (saved === 'session' || saved === 'workspace' || saved === 'project' || saved === 'all') {
      return saved;
    }
  } catch {
    /* localStorage 不可用时回落到默认范围 */
  }
  return 'workspace';
}

const SCOPE_HINT: Record<KbScope, string> = {
  session: '只检索当前这条会话里的对话',
  workspace: '同一工作目录下的会话 · 默认范围',
  project: '当前项目及其子目录下的会话',
  all: '所有项目的全部会话',
};

interface KnowledgeBasePanelProps {
  open: boolean;
  sessionId: string;
  sessionTitle?: string;
  request?: KbPanelRequest;
  trace?: KbTrace;
  scope: KbScope;
  onScopeChange: (scope: KbScope) => void;
  onClose: () => void;
  onOpenConversation?: (sessionId: string, messageId: string) => void;
}

type BusyKind = '' | 'session' | 'recent' | 'full' | 'rebuild';

export function KnowledgeBasePanel({
  open,
  sessionId,
  sessionTitle,
  request,
  trace,
  scope,
  onScopeChange,
  onClose,
  onOpenConversation,
}: KnowledgeBasePanelProps) {
  const navigate = useNavigate();
  const [status, setStatus] = useState<KbStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [error, setError] = useState('');
  const [pendingScope, setPendingScope] = useState<KbScope | null>(null);
  const [busy, setBusy] = useState<BusyKind>('');
  const [confirmRebuild, setConfirmRebuild] = useState(false);
  /** A1：设置分组默认收起 —— 首屏先给检索，范围/会话/工具/维护按需展开 */
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [toolPolicy, setToolPolicy] = useState<KbToolPolicy | null>(null);
  const [toolLoadError, setToolLoadError] = useState('');
  const [toolBusy, setToolBusy] = useState('');
  const [toolFeedback, setToolFeedback] = useState('');
  const [bindings, setBindings] = useState<KnowledgeBinding[]>([]);
  const [sourceError, setSourceError] = useState('');
  const [sourceRevision, setSourceRevision] = useState(0);
  const seqRef = useRef(0);
  const panelRef = useRef<HTMLElement | null>(null);
  const searchBodyRef = useRef<HTMLDivElement>(null);
  const searchScrollTop = useRef(0);
  type View = KbPanelRequest['view'] | 'manage';
  const [navigation, setNavigation] = useState<{ request?: KbPanelRequest; view: View }>();
  const view = navigation && navigation.request === request ? navigation.view : request?.view ?? 'search';
  const searchVisible = open && view === 'search';
  const selectView = (next: View) => {
    if (searchVisible && searchBodyRef.current) searchScrollTop.current = searchBodyRef.current.scrollTop;
    setNavigation({ request, view: next });
  };
  const needsStatus = view !== 'references';
  const refreshBindings = useCallback(() => setSourceRevision(n => n + 1), []);

  useLayoutEffect(() => {
    if (searchVisible && searchBodyRef.current) searchBodyRef.current.scrollTop = searchScrollTop.current;
  }, [searchVisible]);

  useEffect(() => {
    window.addEventListener('clab-knowledge-sources-changed', refreshBindings);
    return () => window.removeEventListener('clab-knowledge-sources-changed', refreshBindings);
  }, [refreshBindings]);

  useEffect(() => {
    if (!open || !needsStatus) return;
    const controller = new AbortController();
    setSourceError('');
    void fetchKnowledgeSources(controller.signal).then(({ sources }) => {
      if (!controller.signal.aborted) setBindings(sources);
    }).catch(e => {
      if (!controller.signal.aborted) setSourceError(e instanceof Error ? e.message : '读取绑定资料源失败');
    });
    return () => controller.abort();
  }, [open, needsStatus, sourceRevision]);

  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement;
    const panel = panelRef.current;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && panelRef.current?.contains(event.target as Node)
        && !document.querySelector('dialog[open]')) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    panel?.focus({ preventScroll: true });
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      if (opener instanceof HTMLElement && opener.isConnected &&
        (document.activeElement === document.body || panel?.contains(document.activeElement))) {
        opener.focus({ preventScroll: true });
      }
    };
  }, [open, onClose]);

  const refreshStatus = useCallback(async (signal?: AbortSignal) => {
    const seq = ++seqRef.current;
    const next = await fetchKbStatus(signal);
    // 服务端未启用知识库时会返回 200 + 空对象，旧代码直接把它当状态用，
    // 全局入口点开就白屏（Cannot read properties of undefined）。
    // 返回结构不完整时按错误处理，让面板走错误态而不是崩掉整个应用。
    if (!next || typeof next.chunkCount !== 'number' || !next.policy) {
      throw new KbApiError('知识库服务未就绪', 503);
    }
    if (signal?.aborted || seq !== seqRef.current) return;
    setStatus(next);
  }, []);

  useEffect(() => {
    setSettingsOpen(false);
    setToolPolicy(null);
    setToolLoadError('');
    if (!open) return;
    setFeedback(null);
    setConfirmRebuild(false);
    setToolFeedback('');
  }, [open, sessionId]);

  useEffect(() => {
    if (!open || !sessionId || !needsStatus) return;
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    setError('');
    void refreshStatus(signal).catch(error => {
      if (!signal.aborted) setError(error instanceof Error ? error.message : '读取索引状态失败');
    }).finally(() => {
      if (!signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [open, sessionId, refreshStatus, refreshVersion, needsStatus]);

  useEffect(() => {
    if (!open || view !== 'manage' || !settingsOpen || toolPolicy) return;
    const controller = new AbortController();
    const { signal } = controller;
    setToolLoadError('');
    void fetchKbToolPolicy(signal).then(next => {
      if (!signal.aborted) setToolPolicy(next);
    }).catch(error => {
      if (!signal.aborted) setToolLoadError(error instanceof Error ? error.message : '读取工具设置失败');
    });
    return () => controller.abort();
  }, [open, settingsOpen, toolPolicy, view]);

  // 策略没打开时，已保存的范围必须退回本工作区，避免界面显示一个实际检索不到的范围。
  useEffect(() => {
    if (!status) return;
    if (scope === 'project' && !status?.policy?.allowProject) onScopeChange('workspace');
    if (scope === 'all' && !status?.policy?.allowAll) onScopeChange('workspace');
  }, [status, scope, onScopeChange]);

  const applyScope = useCallback(
    (next: KbScope) => {
      onScopeChange(next);
      try {
        localStorage.setItem(`${KB_SCOPE_STORAGE_PREFIX}${sessionId}`, next);
      } catch {
        /* 忽略存储失败，范围仍在本次会话内生效 */
      }
      setPendingScope(null);
    },
    [onScopeChange, sessionId]
  );

  const selectScope = useCallback(
    (next: KbScope) => {
      const locked =
        (next === 'project' && !status?.policy.allowProject) ||
        (next === 'all' && !status?.policy.allowAll);
      if (locked) {
        setPendingScope(next);
        return;
      }
      applyScope(next);
    },
    [applyScope, status]
  );

  const confirmPendingScope = useCallback(async () => {
    if (!pendingScope) return;
    setBusy('session');
    setFeedback(null);
    try {
      const patch =
        pendingScope === 'project' ? { allowProject: true } : { allowAll: true };
      await patchKbPolicy(patch);
      await refreshStatus();
      applyScope(pendingScope);
    } catch (e) {
      setFeedback({ kind: 'err', text: e instanceof KbApiError ? e.message : '范围策略保存失败' });
    } finally {
      setBusy('');
    }
  }, [applyScope, pendingScope, refreshStatus]);

  const disabledInfo = status?.disabledSessions?.find(item => item.sessionId === sessionId);

  const toggleSession = useCallback(
    async (indexed: boolean) => {
      if (!sessionId) return;
      setBusy('session');
      setFeedback(null);
      try {
        await patchKbSession(sessionId, indexed);
        await refreshStatus();
        setFeedback({
          kind: 'ok',
          text: indexed ? '已恢复该会话的索引资格，可手动回填对话。' : '已排除该会话，此前的切片已删除。',
        });
      } catch (e) {
        setFeedback({
          kind: 'err',
          text: e instanceof KbApiError ? e.message : '会话索引状态保存失败',
        });
      } finally {
        setBusy('');
      }
    },
    [refreshStatus, sessionId]
  );

  const toggleAgentTool = useCallback(
    async (agentId: string, enabled: boolean) => {
      setToolBusy(agentId);
      setToolFeedback('');
      try {
        const next = await patchKbToolEnabled(agentId, enabled);
        setToolPolicy(next);
        setToolFeedback(
          enabled
            ? '已允许该助手在你要求查历史会话的回合中补充检索。'
            : '已关闭该助手的补充检索。'
        );
      } catch (e) {
        setToolFeedback(e instanceof KbApiError ? e.message : '工具开关保存失败');
      } finally {
        setToolBusy('');
      }
    },
    []
  );

  const runBackfill = useCallback(
    async (mode: 'recent' | 'full') => {
      setBusy(mode);
      setFeedback(null);
      setError('');
      try {
        const result = await backfillKb(mode);
        await refreshStatus();
        setFeedback({ kind: 'ok', text: describeBackfill(result, mode) });
      } catch (e) {
        setFeedback({
          kind: 'err',
          text: e instanceof KbApiError ? e.message : '回填失败，请重试',
        });
      } finally {
        setBusy('');
      }
    },
    [refreshStatus]
  );

  const runRebuild = useCallback(async () => {
    setConfirmRebuild(false);
    setBusy('rebuild');
    setFeedback(null);
    try {
      const result = await rebuildKb();
      await refreshStatus();
      setFeedback({ kind: 'ok', text: describeBackfill(result, 'full', true) });
    } catch (e) {
      setFeedback({
        kind: 'err',
        text: e instanceof KbApiError ? e.message : '重建失败，请重试',
      });
    } finally {
      setBusy('');
    }
  }, [refreshStatus]);

  const openConversation = useCallback(
    (targetSessionId: string, messageId: string) => {
      if (onOpenConversation) {
        onOpenConversation(targetSessionId, messageId);
      } else {
        navigate(`/chat/${encodeURIComponent(targetSessionId)}#msg-${encodeURIComponent(messageId)}`);
      }
      onClose();
    },
    [navigate, onClose, onOpenConversation]
  );

  const notIndexed = !!status && status.chunkCount === 0;
  const sessionDisabled = !!disabledInfo;
  const autoStopped = disabledInfo?.reason === 'auto_failure';
  const contextTitle = sessionTitle || (sessionId ? `会话 ${sessionId.slice(0, 8)}` : '');
  const reloadStatus = () => {
    if (loading || busy) return;
    setRefreshVersion(version => version + 1);
  };
  const sourceErrorLine = sourceError && <p className="kb-inline-error" role="alert">{sourceError}{' '}
    <button type="button" className="kb-link" onClick={refreshBindings}>重试</button></p>;

  return (
      <aside
        ref={panelRef}
        tabIndex={-1}
        className="kb-panel kb-dock"
        aria-labelledby="kb-panel-title"
        data-kb-panel={open ? '' : undefined}
        hidden={!open}
      >
        <header className="kb-head">
          <div className="kb-head-main">
            <h2 className="kb-title" id="kb-panel-title" title={contextTitle}>知识库</h2>
          </div>
          <div className="flex shrink-0 gap-1">
            {view === 'manage' && sessionId && <button type="button" className="kb-icon-btn aria-disabled:opacity-50" onClick={reloadStatus}
              aria-disabled={loading || !!busy} aria-busy={loading} aria-label="刷新索引状态" title="刷新索引状态">
              <RefreshCw size={15} strokeWidth={1.75} aria-hidden="true" className={loading ? 'motion-safe:animate-spin' : undefined} />
            </button>}
            <button type="button" className="kb-icon-btn" onClick={onClose} aria-label="关闭知识库">
              <X size={16} strokeWidth={1.5} aria-hidden="true" />
            </button>
          </div>
        </header>
        <nav className="kb-view-tabs" aria-label="知识库视图">
          <button type="button" aria-pressed={view === 'search'} data-kb-view="search" onClick={() => selectView('search')}>查资料</button>
          <button type="button" aria-pressed={view === 'references'} data-kb-view="references" onClick={() => selectView('references')}>本轮出处</button>
        </nav>
        <div className="kb-body" data-kb-search-body ref={searchBodyRef} hidden={view !== 'search'}
          onScroll={searchVisible ? event => { searchScrollTop.current = event.currentTarget.scrollTop; } : undefined}>
          {view === 'search' && sourceErrorLine}
          <KbSearchSection key={sessionId} sessionId={sessionId} scope={scope} bindings={bindings}
            visible={searchVisible} historyAvailable={!!sessionId && !!status?.chunkCount}
            onOpenConversation={openConversation} onAddToDraft={() => {
              onClose();
              requestAnimationFrame(() => findSenderTextarea()?.focus());
            }} />
          {sessionId && notIndexed && <p className="kb-history-hint">历史会话尚未建立索引。
            <button type="button" className="kb-link" onClick={() => selectView('manage')}>去管理</button>
          </p>}
        </div>
        {open && view !== 'search' && <div className="kb-body" key={view}>
          {view === 'references' ? <KbReferences key={`${trace?.messageId ?? ''}-${request?.citationId ?? ''}`}
            sessionId={sessionId} trace={trace} request={request} onOpenConversation={openConversation} /> :
            <>{sourceErrorLine}<KbSourceManager expanded sources={bindings} onRefresh={refreshBindings}
              onRemove={id => setBindings(items => items.filter(item => item.id !== id))} /></>}
          {view === 'manage' && sessionId && loading && !status ? (
            <div className="kb-skeleton" role="status" aria-label="正在读取索引状态…" data-kb-skeleton>
              <div className="kb-stats" aria-hidden="true">
                {[0, 1, 2, 3, 4].map(index => (
                  <div className="kb-stat kb-skel-stat" data-kb-skel-stat key={index}>
                    <span className="kb-skel-fill kb-skel-line is-label" />
                    <span className="kb-skel-fill kb-skel-line is-value" />
                  </div>
                ))}
              </div>
            </div>
          ) : null}
          {needsStatus && sessionId && error ? (
            <div className="kb-error" role="alert">
              <AlertTriangle size={14} strokeWidth={1.5} aria-hidden="true" />
              {error}
              <button
                type="button"
                className="kb-link"
                onClick={reloadStatus}
              >
                重试
              </button>
            </div>
          ) : null}

          {view === 'manage' && status && sessionId ? (
            <>
              {/* S6-1（续）：「检索」与「索引管理」拆成面板内两个分区。
                  S6-2（审查报告）：未建索引时 5 格统计条几乎全是 0/—，
                  夹在检索框与空态卡之间没有信息量 —— 隐藏它，只留空态卡 +
                  「先建索引」；索引建成后再显示。 */}
              <section className="kb-section" data-kb-index-section>
                <div className="kb-section-head">
                  <h3 className="kb-section-title">历史会话索引</h3>
                  {!notIndexed && <p className="kb-section-desc">要收录新对话，请在知识库设置中手动回填。</p>}
                </div>
                {!notIndexed && (
                  <div className="kb-stats" data-kb-stats>
                    <div className="kb-stat" data-kb-stat="chunks">
                      <span className="kb-stat-label">已索引切片</span>
                      <span className="kb-stat-value">{status.chunkCount.toLocaleString('zh-CN')}</span>
                    </div>
                    <div className="kb-stat" data-kb-stat="size">
                      <span className="kb-stat-label">索引体积</span>
                      <span className="kb-stat-value">{formatBytes(status.sizeBytes)}</span>
                    </div>
                    <div className="kb-stat" data-kb-stat="last">
                      <span className="kb-stat-label">最近索引</span>
                      <span
                        className="kb-stat-value"
                        title={formatTime(status.lastBackfillAt)}
                      >
                        {formatShortTime(status.lastBackfillAt)}
                      </span>
                    </div>
                    <div className="kb-stat" data-kb-stat="scope">
                      <span className="kb-stat-label">范围策略</span>
                      <span className="kb-stat-value">{KB_SCOPE_LABEL[scope]}</span>
                    </div>
                    <div className="kb-stat" data-kb-stat="enabled">
                      <span className="kb-stat-label">当前会话</span>
                      <span className="kb-stat-value">
                        {sessionDisabled ? '已排除' : '允许收录'}
                      </span>
                    </div>
                  </div>
                )}

                {notIndexed ? (
                  <div className="kb-empty" data-kb-empty>
                    <Database size={20} strokeWidth={1.5} aria-hidden="true" />
                    <div>
                      <h3 className="kb-empty-title">还没有建立索引</h3>
                      <p className="kb-empty-text">
                        先回填近 90 天的对话生成第一批切片。索引只保存脱敏后的摘要，不会改动聊天记录。
                      </p>
                      <button
                        type="button"
                        className="kb-btn kb-btn-primary"
                        data-kb-empty-action
                        disabled={!!busy}
                        onClick={() => void runBackfill('recent')}
                      >
                        {busy === 'recent' ? '正在建索引…' : '先建索引'}
                      </button>
                    </div>
                  </div>
                ) : null}
              </section>

              {/* 操作反馈放在折叠区之外：空态「先建索引」等入口即使设置分组
                  收起，也要能看到结果，不能把回复藏进未展开的分组里。 */}
              {feedback ? (
                <p
                  className={`kb-feedback${feedback.kind === 'err' ? ' is-error' : ''}`}
                  data-kb-feedback
                  role={feedback.kind === 'err' ? 'alert' : 'status'}
                >
                  {feedback.kind === 'ok' ? (
                    <Check size={13} strokeWidth={1.5} aria-hidden="true" />
                  ) : (
                    <AlertTriangle size={13} strokeWidth={1.5} aria-hidden="true" />
                  )}
                  {feedback.text}
                </p>
              ) : null}

              <section
                className="kb-section kb-settings"
                data-kb-settings-fold
                data-open={settingsOpen ? 'true' : 'false'}
              >
                <button
                  type="button"
                  className="kb-settings-toggle"
                  data-kb-settings-toggle
                  aria-expanded={settingsOpen}
                  aria-controls="kb-settings-body"
                  onClick={() => setSettingsOpen(value => !value)}
                >
                  {/* S6-4（审查报告）：底部原来把 4 个设置项压缩成一行摘要
                      （「范围 · 本会话 · 主动检索 · 回填与重建」），读不出点开
                      是什么。改成「知识库设置 ›」单入口 —— 收起时右向箭头
                      （与「进详情」同一语言），点开后 4 项各成一行。 */}
                  <h3 className="kb-section-title">知识库设置</h3>
                  {settingsOpen ? (
                    <ChevronDown className="kb-settings-chev" size={16} strokeWidth={1.5} aria-hidden="true" />
                  ) : (
                    <ChevronRight className="kb-settings-chev" size={16} strokeWidth={1.5} aria-hidden="true" />
                  )}
                </button>
                {settingsOpen ? (
                  <div className="kb-settings-body" id="kb-settings-body" data-kb-settings-body>
              <section className="kb-section" data-kb-scope-section>
                <div className="kb-section-head">
                  <h3 className="kb-section-title">会话检索范围</h3>
                  <p className="kb-section-desc">默认在本工作区的会话中查找。可在这里扩大历史会话的检索范围。</p>
                </div>
                <div className="kb-scope-list" role="radiogroup" aria-label="检索范围">
                  {KB_SCOPE_ORDER.map(item => {
                    const locked =
                      (item === 'project' && !status.policy.allowProject) ||
                      (item === 'all' && !status.policy.allowAll);
                    return (
                      <button
                        key={item}
                        type="button"
                        role="radio"
                        aria-checked={scope === item}
                        data-kb-scope={item}
                        data-kb-scope-locked={locked ? 'true' : 'false'}
                        className={`kb-scope-row${scope === item ? ' is-active' : ''}${locked ? ' is-locked' : ''}`}
                        onClick={() => selectScope(item)}
                      >
                        <span className="kb-radio" aria-hidden="true" />
                        <span className="kb-scope-text">
                          <span className="kb-scope-label">
                            {KB_SCOPE_LABEL[item]}
                            {item === 'workspace' ? <span className="kb-tag">默认</span> : null}
                          </span>
                          <span className="kb-scope-hint">{SCOPE_HINT[item]}</span>
                        </span>
                        {locked ? (
                          <span className="kb-lock">
                            <Lock size={12} strokeWidth={1.5} aria-hidden="true" />
                            需显式开启
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
                {pendingScope ? (
                  <div className="kb-notice" data-kb-scope-notice>
                    <p>
                      打开「{KB_SCOPE_LABEL[pendingScope]}」后，其他会话内容可被检索。本操作会写入范围策略，
                      之后仍可在同一位置关闭。
                    </p>
                    <div className="kb-inline-actions">
                      <button type="button" className="kb-btn" onClick={() => setPendingScope(null)}>
                        取消
                      </button>
                      <button
                        type="button"
                        className="kb-btn kb-btn-primary"
                        disabled={busy === 'session'}
                        onClick={() => void confirmPendingScope()}
                      >
                        {busy === 'session' ? '正在开启…' : '开启并切换'}
                      </button>
                    </div>
                  </div>
                ) : null}
              </section>

              <section className="kb-section" data-kb-session-section>
                <div className="kb-section-head">
                  <h3 className="kb-section-title">当前会话</h3>
                  <p className="kb-section-desc">排除当前会话会删除其已有索引片段，并在手动回填时跳过它。</p>
                </div>
                <div className="kb-session-row">
                  <div className="kb-session-main">
                    {sessionDisabled ? (
                      <>
                        <span
                          className={`kb-badge${autoStopped ? ' kb-badge-warn' : ' kb-badge-quiet'}`}
                          data-kb-stop-reason={autoStopped ? 'auto' : 'user'}
                        >
                          {autoStopped ? '自动停' : '你手动关'}
                        </span>
                        <p className="kb-session-text">
                          {autoStopped
                            ? `连续失败 ${disabledInfo?.consecutiveFailures ?? 3} 次，系统已自动停止索引。`
                            : '你手动关闭了这条会话的索引。'}
                        </p>
                        {autoStopped && disabledInfo?.lastError ? (
                          <p className="kb-session-error">{disabledInfo.lastError}</p>
                        ) : null}
                      </>
                    ) : notIndexed ? (
                      <>
                        <span className="kb-badge" data-kb-stop-reason="none">
                          待建索引
                        </span>
                        <p className="kb-session-text">手动建立索引后，即可检索已收录的对话。</p>
                      </>
                    ) : (
                      <>
                        <span className="kb-badge" data-kb-stop-reason="none">
                          允许收录
                        </span>
                        <p className="kb-session-text">手动回填时会收录这条会话中的新消息。</p>
                      </>
                    )}
                  </div>
                  <button
                    type="button"
                    className="kb-btn"
                    data-kb-session-action
                    disabled={busy === 'session'}
                    onClick={() => void toggleSession(sessionDisabled)}
                  >
                    {busy === 'session' ? '保存中…' : sessionDisabled ? '恢复索引' : '不索引此会话'}
                  </button>
                </div>
              </section>

              {toolPolicy ? (
                <section className="kb-section" data-kb-tool-section>
                  <div className="kb-section-head">
                    <h3 className="kb-section-title">助手补充检索</h3>
                    <p className="kb-section-desc">
                      你明确要求查历史会话时，所选助手可以追加查询，每轮最多 {toolPolicy.maxPerTurn} 次。
                    </p>
                  </div>
                  <div className="kb-agent-list" data-kb-tool-agents>
                    {toolPolicy.agents.map(agent => (
                      <div className="kb-agent-row" data-kb-tool-agent={agent.id} key={agent.id}>
                        <div className="kb-agent-main">
                          <span className="kb-agent-name">{agent.name || agent.id}</span>
                          <span className="kb-agent-hint">
                            {agent.supported
                              ? '可在你要求查历史的回合中追加查询'
                              : '该助手可接收你指定检索得到的片段'}
                          </span>
                        </div>
                        {agent.supported ? (
                          <button
                            type="button"
                            role="switch"
                            aria-checked={agent.enabled}
                            aria-label={`${agent.name || agent.id} 补充检索`}
                            className={`kb-switch${agent.enabled ? ' is-on' : ''}`}
                            data-kb-tool-toggle
                            data-kb-tool-enabled={agent.enabled ? 'true' : 'false'}
                            disabled={toolBusy === agent.id}
                            onClick={() => void toggleAgentTool(agent.id, !agent.enabled)}
                          >
                            <span className="kb-switch-track" aria-hidden="true">
                              <span className="kb-switch-thumb" />
                            </span>
                            <span className="kb-switch-text">
                              {toolBusy === agent.id
                                ? '保存中…'
                                : agent.enabled
                                  ? '已开启'
                                  : '已关闭'}
                            </span>
                          </button>
                        ) : (
                          <span className="kb-agent-unsupported">仅接收片段</span>
                        )}
                      </div>
                    ))}
                  </div>
                  {toolFeedback ? (
                    <p className="kb-feedback" data-kb-tool-feedback role="status">
                      {toolFeedback}
                    </p>
                  ) : null}
                </section>
              ) : (
                <section className="kb-section" data-kb-tool-section>
                  <h3 className="kb-section-title">助手补充检索</h3>
                  <p className="kb-section-desc" role={toolLoadError ? 'alert' : 'status'}>
                    {toolLoadError || '正在读取工具设置…'}
                  </p>
                </section>
              )}

              <section className="kb-section" data-kb-maintenance>
                <div className="kb-section-head">
                  <h3 className="kb-section-title">回填与重建</h3>
                  <p className="kb-section-desc">回填只补历史切片；重建会清空索引后重新生成，均不影响聊天记录。</p>
                </div>
                <div className="kb-row-actions">
                  <button
                    type="button"
                    className="kb-btn"
                    data-kb-backfill="recent"
                    disabled={!!busy}
                    onClick={() => void runBackfill('recent')}
                  >
                    <RotateCcw size={14} strokeWidth={1.5} aria-hidden="true" />
                    {busy === 'recent' ? '正在回填…' : '近 90 天回填'}
                  </button>
                  <button
                    type="button"
                    className="kb-btn"
                    data-kb-backfill="full"
                    disabled={!!busy}
                    onClick={() => void runBackfill('full')}
                  >
                    {busy === 'full' ? '正在全量回填…' : '全量回填'}
                  </button>
                  <button
                    type="button"
                    className="kb-btn kb-btn-danger"
                    data-kb-rebuild
                    disabled={!!busy}
                    onClick={() => setConfirmRebuild(true)}
                  >
                    {busy === 'rebuild' ? '正在重建…' : '重建索引'}
                  </button>
                </div>
                {confirmRebuild ? (
                  <div className="kb-notice kb-notice-danger" data-kb-rebuild-confirm>
                    {/* D4：破坏性操作要给出**量化后果**，不能只说「重新生成索引」。
                        数字来自当前索引状态，是这次操作真实会清空的量。 */}
                    <p>
                      重建会清空 {status.chunkCount.toLocaleString('zh-CN')} 个切片并重新生成；
                      不影响聊天记录，检索约 40s 不可用。
                    </p>
                    <div className="kb-inline-actions">
                      <button type="button" className="kb-btn" onClick={() => setConfirmRebuild(false)}>
                        取消
                      </button>
                      <button type="button" className="kb-btn kb-btn-danger" onClick={() => void runRebuild()}>
                        确认重建
                      </button>
                    </div>
                  </div>
                ) : null}
              </section>
                  </div>
                ) : null}
              </section>
            </>
          ) : null}
        </div>}
        <footer className="kb-dock-footer">
          <span>{view === 'references' ? '随回复保存的检索记录' : view === 'manage' ? '本机资料与索引' : '提交后检索所选来源'}</span>
          <button type="button" className="kb-link" data-kb-view="manage" aria-pressed={view === 'manage'}
            onClick={() => selectView(view === 'manage' ? 'search' : 'manage')}><Settings2 size={14} aria-hidden="true" />
            {view === 'manage' ? '返回检索' : '资料源管理'}</button>
        </footer>
      </aside>
  );
}

function describeBackfill(
  result: KbBackfillResult,
  mode: 'recent' | 'full',
  rebuilt = false
): string {
  const prefix = rebuilt ? '重建完成' : mode === 'recent' ? '近 90 天回填完成' : '全量回填完成';
  const skipped = result.skippedSessions > 0 ? ` · 跳过 ${result.skippedSessions} 个会话` : '';
  return `${prefix}：${result.indexedSessions} 个会话，${result.chunks} 个切片${skipped}`;
}
