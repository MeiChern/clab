import { useEffect, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { citationPageLabel } from '../../../shared/kb-location';
import { KbHitCard } from './KbHitCard';
import { KbOriginalPage } from './KbOriginalPage';
import { addComposerPicks, type ComposerPick } from './composerPicks';
import { fetchAgentNames, fetchSessionSummaries, searchKb, searchNativeKb } from './kbApi';
import { KB_SCOPE_LABEL } from './format';
import type { KbScope, KbSearchResult, KbSessionSummary, KnowledgeBinding, NativeKbSearchResult } from './types';

interface SearchResults {
  query: string;
  history?: KbSearchResult;
  native?: NativeKbSearchResult;
  sourceNames: string;
  errors: string[];
}

interface KbSearchSectionProps {
  sessionId: string;
  scope: KbScope;
  historyAvailable: boolean;
  bindings: KnowledgeBinding[];
  visible: boolean;
  onAddToDraft?: () => void;
  onOpenConversation: (sessionId: string, messageId: string) => void;
}

export function KbSearchSection({ sessionId, scope, historyAvailable, bindings, visible, onOpenConversation, onAddToDraft }: KbSearchSectionProps) {
  const [checked, setChecked] = useState<ComposerPick[]>([]);
  const [pickNote, setPickNote] = useState('');
  const [selected, setSelected] = useState<string[]>(sessionId ? ['history'] : []);
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<SearchResults | null>(null);
  const [sessions, setSessions] = useState<Record<string, KbSessionSummary>>({});
  const [agents, setAgents] = useState<Record<string, string>>({});
  const active = useRef<AbortController | null>(null);
  const history = selected.includes('history');
  const nativeSources = bindings.filter(source => selected.includes(source.id));
  const canSearch = (history && historyAvailable) || nativeSources.length > 0;

  useEffect(() => {
    setResults(null);
    setChecked([]);
    setPickNote('');
    setSearching(false);
    return () => active.current?.abort();
  }, [scope, sessionId]);

  useEffect(() => {
    const available = new Set(['history', ...bindings.map(source => source.id)]);
    if (selected.every(id => available.has(id))) return;
    active.current?.abort();
    setSelected(selected.filter(id => available.has(id)));
    setChecked([]);
    setPickNote('');
    setSearching(false);
    setResults(null);
  }, [bindings, selected]);

  useEffect(() => {
    if (!results?.history?.hits.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    void Promise.all([fetchSessionSummaries(signal), fetchAgentNames(signal)]).then(([items, names]) => {
      if (signal.aborted) return;
      setSessions(Object.fromEntries(items.map(item => [item.id, item])));
      setAgents(names);
    });
    return () => controller.abort();
  }, [results]);

  function toggleSource(source: string) {
    setChecked([]);
    setPickNote('');
    active.current?.abort();
    setSearching(false);
    setResults(null);
    setSelected(previous => previous.includes(source)
      ? previous.filter(item => item !== source)
      : [...previous, source]);
  }

  async function runSearch() {
    const keyword = query.trim();
    if (!keyword || !canSearch || searching) return;
    setChecked([]);
    setPickNote('');
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    setSearching(true);
    setResults(null);
    const sourceNames = nativeSources.map(source => source.label).join('、');
    const [past, native] = await Promise.allSettled([
      history && historyAvailable ? searchKb({ query: keyword, sessionId, scope, topK: 4 }, signal) : undefined,
      nativeSources.length ? searchNativeKb({ query: keyword, sourceIds: nativeSources.map(source => source.id), sessionId: sessionId || undefined, limit: 8 }, signal) : undefined,
    ]);
    if (signal.aborted) return;
    const errors: string[] = [];
    if (history && !historyAvailable) errors.push('历史会话索引尚不可用。');
    if (past.status === 'rejected') errors.push(`历史会话检索失败（${past.reason instanceof Error ? past.reason.message : '请求未完成'}）`);
    if (native.status === 'rejected') {
      errors.push(`${sourceNames} 检索失败（${native.reason instanceof Error ? native.reason.message : '请求未完成'}）`);
    }
    setResults({
      query: keyword,
      sourceNames,
      history: past.status === 'fulfilled' ? past.value : undefined,
      native: native.status === 'fulfilled' ? native.value : undefined,
      errors,
    });
    setSearching(false);
  }

  function choice(token: string | undefined, id: string, title: string) {
    if (!sessionId || !token) return null;
    return <label className="kb-pick"><input type="checkbox" checked={checked.some(item => item.id === id)}
      onChange={event => {
        setPickNote('');
        if (event.target.checked) setChecked(prev => [...prev, { token, id, title }]);
        else setChecked(prev => prev.filter(item => item.id !== id));
      }} />选用此片段</label>;
  }
  return (
    <section className="kb-section" data-kb-search-section>
      <details className="kb-range-picker">
        <summary>检索范围　<strong>{[...(history ? [`历史会话（${KB_SCOPE_LABEL[scope]}）`] : []), ...nativeSources.map(s => s.label)].join('、') || '选择资料源'}</strong></summary>
        <div className="kb-source-list" role="group" aria-label="检索来源">
          <label>
            <input type="checkbox" data-kb-source="history" checked={history}
              disabled={!sessionId} onChange={() => toggleSource('history')} />
            历史会话（{KB_SCOPE_LABEL[scope]}）
          </label>
          {bindings.map(source => (
            <label key={source.id} title={source.path}>
              <input type="checkbox" data-kb-source={source.id} checked={selected.includes(source.id)}
                disabled={!source.indexedAt} onChange={() => toggleSource(source.id)} />
              {source.label}{!source.indexedAt && '（待建索引）'}
            </label>
          ))}
        </div>
      </details>
      <form className="kb-search" onSubmit={event => { event.preventDefault(); void runSearch(); }}>
        <input className="kb-input" data-kb-search-input aria-label="检索关键词" value={query}
          onChange={event => setQuery(event.target.value)}
          onKeyDown={event => { if (event.key === 'Enter' && event.nativeEvent.isComposing) event.preventDefault(); }}
          placeholder={canSearch ? '输入问题或关键词' : selected.length ? '建立会话索引，或选择其他来源' : '先选择检索来源'}
          disabled={!canSearch || searching} />
        <button type="submit" className="kb-btn kb-btn-primary" data-kb-search-action
          disabled={!canSearch || searching || !query.trim()}>
          <Search size={14} strokeWidth={1.5} aria-hidden="true" />
          {searching ? '检索中…' : '检索'}
        </button>
      </form>
      {results && (
        <div className="kb-results" data-kb-results aria-live="polite">
          {results.errors.map(error => <p className="kb-inline-error" key={error}>{error}</p>)}
          {results.history && <>
            <p className="kb-results-meta">
              历史会话 · “{results.query}” · {results.history.hits.length} 条
              {results.history.filteredOut > 0 && ` · 已过滤 ${results.history.filteredOut} 条`}
            </p>
            {!results.history.hits.length && <p className="kb-empty-hits">没有检索到相关对话，可以换关键词或调整会话检索范围。</p>}
            {results.history.hits.map(hit => {
              const agentId = hit.authorAgentId || hit.agentId || '';
              const title = sessions[hit.sessionId]?.title || `会话 ${hit.sessionId.slice(0,8)}`;
              return <div key={hit.citationId}><KbHitCard hit={hit}
                agentName={agents[agentId] || agentId || '未记录 Agent'}
                sessionTitle={sessions[hit.sessionId]?.title || (sessions[hit.sessionId] ? '未命名会话' : `会话 ${hit.sessionId.slice(0, 8)}`)}
                onOpenConversation={onOpenConversation} />{choice(hit.pickToken, hit.citationId, title)}</div>;
            })}
          </>}
          {results.native && <>
            <p className="kb-results-meta">{results.sourceNames} · “{results.query}” · {results.native.hits.length} 条</p>
            {results.native.warnings.map(warning => <p className="kb-inline-error" key={warning}>{warning}</p>)}
            {!results.native.hits.length && !results.native.warnings.length && <p className="kb-empty-hits">没有检索到相关资料，可以换关键词再试。</p>}
            {results.native.hits.map(hit => {
              const page = citationPageLabel({ sourceType: 'native', locator: hit.locator });
              const label = page ? `${hit.title} · ${page}` : hit.title;
              return <article className="kb-hit kb-native-hit" key={`${hit.sourceId}:${hit.id}`} data-kb-native-hit={hit.sourceId}>
                <p className="kb-hit-sum">{hit.title}</p>
                {hit.snippet && <p className="kb-hit-snippet">{hit.snippet}</p>}
                <div className="kb-hit-meta">
                  <span>{hit.sourceLabel}</span>
                  <span className="kb-hit-sep" aria-hidden="true" />
                  <span title={hit.locator}>{page || hit.locator || hit.id}</span>
                </div>
                <div className="kb-hit-actions">
                  {hit.pickToken && <KbOriginalPage visible={visible}
                    citation={{ sessionTitle: hit.title, snippet: hit.snippet, locator: hit.locator, sourceLabel: hit.sourceLabel }}
                    target={{ sessionId, pickToken: hit.pickToken }} />}
                  {choice(hit.pickToken, `${hit.sourceId}:${hit.id}`, label)}
                </div>
              </article>;
            })}
          </>}
          {checked.length > 0 && <button type="button" className="kb-btn kb-btn-primary kb-attach-picks" onClick={() => {
            if (!addComposerPicks(sessionId, checked)) { setPickNote('每次提问最多可带入 8 段资料。'); return; }
            setChecked([]); setPickNote('已带入当前提问。'); onAddToDraft?.();
          }}>带入下一条提问（{checked.length}）</button>}
          {pickNote && <p role="status" className="kb-results-meta">{pickNote}</p>}
        </div>
      )}
    </section>
  );
}
