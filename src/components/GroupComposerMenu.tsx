import { useEffect, useState } from 'react';
import { ArrowLeft, Check, ChevronRight, Sparkles } from 'lucide-react';
import type { GroupReplyTarget } from '../../shared/group-addressing';
import type { CliConfiguredModel, Model, RegisteredAgent } from '../types';
import { useTranslation } from '../i18n';
import { api } from '../api';
import { AgentAvatar } from './AgentAvatar';
import { ModelAvatar } from './ModelAvatar';

export function ComposerMemberAvatar({ member }: { member: RegisteredAgent }) {
  return <AgentAvatar id={member.id} name={member.name} icon={member.icon} src={member.logoUrl}
    color={member.color} tileSize={22} availability={member.status.availability} />;
}

export function GroupComposerMenu({ members, selection, onSelect }: {
  members: RegisteredAgent[];
  selection?: GroupReplyTarget;
  onSelect: (target?: GroupReplyTarget, modelLabel?: string) => void;
}) {
  const en = useTranslation().locale === 'en';
  const [member, setMember] = useState<RegisteredAgent | undefined>();
  const [query, setQuery] = useState('');
  const [catalog, setCatalog] = useState<{
    models: Model[];
    selectable?: boolean;
    defaultModel?: string;
    configured?: CliConfiguredModel[];
    manual?: boolean;
  }>();
  const [error, setError] = useState(false);

  useEffect(() => {
    if (!member) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await api.get(`/api/agents/${encodeURIComponent(member.id)}/models`, { signal: controller.signal });
        if (!response.ok) throw new Error();
        let data = await response.json();
        if (member.kind === 'sdk' && (member.sdkProvider ?? 'tencent') === 'tencent' && !data.models?.length) {
          const platform = await api.get('/api/models', { signal: controller.signal });
          if (platform.ok) data = { ...data, ...await platform.json(), selectable: true };
        }
        if (!controller.signal.aborted) setCatalog(data);
      } catch {
        if (!controller.signal.aborted) setError(true);
      }
    })();
    return () => controller.abort();
  }, [member]);

  if (!member) return <>
    <div className="group-composer-menu-heading">{en ? 'Reply with' : '选择回复成员'}</div>
    <div className="group-composer-menu-scroll">
      <button type="button" className="group-composer-option" onClick={() => onSelect()}>
        <Sparkles size={16} aria-hidden="true" /><span>{en ? 'Follow group rules' : '按群规则回复'}</span>
        {!selection && <Check size={15} aria-hidden="true" />}
      </button>
      {members.map(agent => <button type="button" className="group-composer-option" key={agent.id} onClick={() => {
        setCatalog(undefined);
        setError(false);
        setQuery('');
        setMember(agent);
      }}>
        <ComposerMemberAvatar member={agent} />
        <span>{agent.name}</span>
        {selection?.agentId === agent.id && <Check size={15} aria-hidden="true" />}
        <ChevronRight size={14} aria-hidden="true" />
      </button>)}
    </div>
  </>;

  const models = new Map<string, string>();
  if (catalog?.selectable !== false) {
    for (const model of catalog?.models ?? []) {
      if (model.enabled !== false) models.set(model.modelId, model.name || model.modelId);
    }
    for (const model of catalog?.configured ?? []) models.set(model.id, model.label || model.id);
  }
  const filter = query.trim().toLowerCase();
  const choices = [...models].filter(([id, name]) => `${name} ${id}`.toLowerCase().includes(filter));
  function pick(id?: string, label?: string) {
    if (member) onSelect({ agentId: member.id, modelId: id }, label);
  }

  return <>
    <div className="group-composer-menu-heading">
      <button type="button" className="tc-icon-btn h-6 w-6" onClick={() => setMember(undefined)}
        aria-label={en ? 'Back to members' : '返回成员列表'}><ArrowLeft size={15} /></button>
      <span className="truncate">{member.name}</span>
    </div>
    <button type="button" className="group-composer-option" onClick={() => pick()}
      disabled={member.id === 'qoder' && catalog?.models?.some(model => model.modelId.toLowerCase() === 'auto' && model.enabled === false)}>
      {catalog?.defaultModel && <ModelAvatar id={catalog.defaultModel} size={18} />}
      <span>{en ? 'Default model' : '默认模型'}</span>
      {catalog?.defaultModel && <small title={catalog.defaultModel}>{models.get(catalog.defaultModel) ?? catalog.defaultModel}</small>}
      {selection?.agentId === member.id && !selection.modelId && <Check size={15} aria-hidden="true" />}
    </button>
    {error ? <p className="group-composer-menu-heading" role="status">{en ? 'Model list unavailable' : '暂时无法读取模型清单'}</p>
      : !catalog ? <p className="group-composer-menu-heading" role="status">{en ? 'Loading models…' : '正在读取模型…'}</p>
      : <>
        {models.size > 7 || catalog.manual ? <input type="search" className="tc-input group-composer-search"
          aria-label={catalog.manual ? (en ? 'Model ID' : '模型名称或 ID') : (en ? 'Search models' : '搜索模型')}
          placeholder={catalog.manual ? (en ? 'Enter model ID' : '输入模型名称或 ID') : (en ? 'Search models' : '搜索模型')}
          value={query} onChange={event => setQuery(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter' && catalog.manual && query.trim()) { event.preventDefault(); pick(query.trim(), query.trim()); }
          }} /> : null}
        <div className="group-composer-menu-scroll">
          {choices.map(([id, label]) => <button type="button" key={id} className="group-composer-option" title={id}
            onClick={() => pick(id, label)}>
            <ModelAvatar id={id} name={label} size={18} />
            <span>{label}</span>
            {selection?.agentId === member.id && selection.modelId === id && <Check size={15} aria-hidden="true" />}
          </button>)}
          {catalog.manual && query.trim() && !models.has(query.trim()) && <button type="button" className="group-composer-option"
            onClick={() => pick(query.trim(), query.trim())}>
            <span>{en ? 'Use' : '使用'} {query.trim()}</span>
          </button>}
          {!choices.length && !catalog.manual && <p className="group-composer-menu-heading" role="status">
            {filter ? (en ? 'No matching models' : '没有匹配的模型')
              : (en ? 'Model managed by the agent' : '模型由此成员的客户端管理')}
          </p>}
        </div>
      </>}
  </>;
}
