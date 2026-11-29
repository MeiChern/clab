import { useEffect, useState } from 'react';
import { api } from '../api';
import { emitCredentialsChanged } from '../lib/credentialEvents';
import { EnumSelect } from './EnumSelect';
import { SettingDisclosure } from './SettingDisclosure';
import { acceptsProvider, sharedProviderAgents, sharedProviderProtocols } from '../../shared/shared-providers';
import type { ProviderBinding, ProviderSettings, ProviderSource, ProviderView, SharedAgent } from '../../shared/shared-providers';

const root = '/api/shared-providers';
const inputClass = 'tc-input w-full min-w-0';
const fresh = { name: '', baseUrl: '', protocol: 'anthropic-messages', model: '', authType: 'api-key' } as const;
const protocols = { 'anthropic-messages': 'Anthropic Messages', 'openai-chat-completions': 'OpenAI Chat Completions', 'openai-responses': 'OpenAI Responses' };
type Draft = Omit<ProviderView, 'id'> & { id?: string; source?: string; sourceId?: string };

async function request<T>(path: string, method: 'get' | 'put' | 'post' | 'delete' = 'get', body?: unknown): Promise<T> {
  const res = await api[method](root + path, body === undefined ? undefined : {
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || '共享配置操作失败。');
  return data;
}

function BindingRow({ agent, providers, binding, disabled, save }: {
  agent: SharedAgent; providers: ProviderView[]; binding?: ProviderBinding; disabled: boolean;
  save: (id: string, model: string) => void;
}) {
  const [id, setId] = useState(binding?.providerId ?? '');
  const [model, setModel] = useState(binding?.model ?? '');
  const selected = providers.find(p => p.id === id);
  const dirty = id !== (binding?.providerId ?? '') || model !== (binding?.model ?? '');
  return <div className="grid items-end gap-2 sm:grid-cols-[1fr_1fr_auto]">
    <div className="min-w-0">{sharedProviderAgents[agent]}
      <EnumSelect label={sharedProviderAgents[agent] + ' 的共享配置'} size="field" value={id} disabled={disabled}
        onChange={value => { setId(value); setModel(''); }}
        options={[{ value: '', label: '使用 Agent 自己的配置' },
          ...providers.filter(p => acceptsProvider(agent, p.protocol)).map(p => ({ value: p.id, label: p.name }))]} />
    </div>
    <label>调用模型<input aria-label={sharedProviderAgents[agent] + ' 的调用模型'} className={inputClass} value={model} disabled={!id} placeholder={selected?.model ?? '跟随 Agent'}
      onChange={e => setModel(e.target.value)} /></label>
    <button type="button" className="tc-btn-secondary" disabled={disabled || !dirty} onClick={() => save(id, model.trim())}>应用</button>
  </div>;
}

export function SharedProviderSettings({ onSaved }: { onSaved: () => void }) {
  const [state, setState] = useState<ProviderSettings | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [key, setKey] = useState('');
  const [sources, setSources] = useState<ProviderSource[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  useEffect(() => {
    let mounted = true;
    request<ProviderSettings>('').then(value => { if (mounted) setState(value); })
      .catch(e => { if (mounted) setError(e.message); });
    return () => { mounted = false; };
  }, []);

  function edit(value: Draft | null) { setDraft(value); setKey(''); setSources(null); setError(''); setNotice(''); }
  async function run(fn: () => Promise<unknown>) {
    setBusy(true); setError(''); setNotice('');
    try { await fn(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  async function changed(message: string, agent?: SharedAgent) {
    setState(await request<ProviderSettings>(''));
    emitCredentialsChanged(agent); onSaved(); setNotice(message);
  }
  function findSources(source: string) {
    edit(null);
    void run(async () => setSources(await request<ProviderSource[]>('/sources/' + source)));
  }

  return <SettingDisclosure className="clab-setting-surface text-body" label={`共享模型配置${state?.providers.length ? `（${state.providers.length}）` : ''}`}>
    <div className="space-y-3">
      <p className="text-xs text-[var(--td-text-color-secondary)]">在 Clab 中共用第三方 API 或套餐。绑定从下一次调用生效，用量计入所选服务商账户。</p>
      <fieldset disabled={busy} className="space-y-3">
        {state?.providers.map(p => <div key={p.id} className="flex flex-wrap items-center gap-2">
          <div className="min-w-0 flex-1"><strong>{p.name}</strong><div className="break-all text-xs">{protocols[p.protocol]} · {p.model} · {p.baseUrl}</div></div>
          <button type="button" className="tc-btn-secondary" onClick={() => edit(p)}>编辑</button>
          <button type="button" className="tc-btn-secondary" disabled={Object.values(state.bindings).some(b => b?.providerId === p.id)}
            onClick={() => { if (window.confirm(`删除共享配置「${p.name}」？`)) void run(async () => {
              await request('/' + p.id, 'delete'); edit(null); await changed('已删除共享配置。');
            }); }}>删除</button>
        </div>)}
        <div className="flex flex-wrap gap-2">
          <button type="button" className="tc-btn-secondary" onClick={() => edit({ ...fresh })}>新建配置</button>
          <button type="button" className="tc-btn-secondary" onClick={() => findSources('claude')}>从 Claude Code 导入</button>
          <button type="button" className="tc-btn-secondary" onClick={() => findSources('zcode')}>从 ZCode 导入</button>
        </div>
        {sources && <div className="space-y-1">{sources.length === 0 ? <p>未找到已保存密钥和地址的兼容配置。</p> :
          sources.map(s => <button type="button" className="block text-left tc-btn-secondary" key={s.source + '/' + s.sourceId}
            onClick={() => edit(s)}>{s.source === 'claude' ? 'Clab · ' : ''}{s.name} · {s.baseUrl}</button>)}</div>}
        {draft && <form className="grid gap-2 sm:grid-cols-2" onSubmit={e => {
          e.preventDefault();
          void run(async () => {
            await request(draft.id ? '/' + draft.id : '', draft.id ? 'put' : 'post', { ...draft, key });
            edit(null); await changed('已保存共享配置。');
          });
        }}>
          <label>配置名称<input required maxLength={80} className={inputClass} value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} /></label>
          <label>默认模型 ID<input required className={inputClass} value={draft.model} onChange={e => setDraft({ ...draft, model: e.target.value })} /></label>
          <label>接入地址<input required type="url" readOnly={!!draft.source} className={inputClass} value={draft.baseUrl} onChange={e => setDraft({ ...draft, baseUrl: e.target.value })} /></label>
          <div className="min-w-0">接口协议
            <EnumSelect label="接口协议" size="field" disabled={busy || !!draft.source} value={draft.protocol}
              onChange={protocol => setDraft({ ...draft, protocol })}
              options={sharedProviderProtocols.map(value => ({ value, label: protocols[value] }))} />
          </div>
          {!draft.source && <label>API Key<input required={!draft.id || state?.providers.find(p => p.id === draft.id)?.baseUrl !== draft.baseUrl}
            type="password" autoComplete="new-password" className={inputClass} value={key} placeholder={draft.id ? '保留现有密钥' : ''}
            onChange={e => setKey(e.target.value)} /></label>}
          {draft.protocol === 'anthropic-messages' && <div className="min-w-0">Claude Code 鉴权
            <EnumSelect<Draft['authType']> label="Claude Code 鉴权" size="field" disabled={busy || !!draft.source}
              value={draft.authType} onChange={authType => setDraft({ ...draft, authType })}
              options={[{ value: 'api-key', label: 'x-api-key' }, { value: 'bearer', label: 'Bearer token' }]} />
          </div>}
          <div className="flex items-end gap-2"><button type="submit" className="tc-btn-brand">保存配置</button>
            <button type="button" className="tc-btn-secondary" onClick={() => edit(null)}>取消</button></div>
        </form>}
        {state && state.providers.length > 0 && <>
          <p className="text-xs">为每个 Agent 选兼容配置。调用模型留空时使用配置的默认模型。</p>
          {(Object.keys(sharedProviderAgents) as SharedAgent[]).map(agent => {
            const binding = state.bindings[agent];
            return <BindingRow key={[agent, binding?.providerId, binding?.model].join(':')} agent={agent} providers={state.providers}
              binding={binding} disabled={busy} save={(id, model) => void run(async () => {
                await request('/bindings/' + agent, 'put', { providerId: id || null, model });
                await changed(id ? `${sharedProviderAgents[agent]} 已绑定共享配置。` : `${sharedProviderAgents[agent]} 已恢复自己的配置。`, agent);
              })} />;
          })}
        </>}
      </fieldset>
      {error && <p role="alert" className="text-[var(--td-error-color)]">{error}</p>}
      {notice && <p role="status">{notice}</p>}
    </div>
  </SettingDisclosure>;
}
