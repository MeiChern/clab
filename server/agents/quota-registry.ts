import type { AgentQuotaGroup, QuotaReading } from '../../shared/agent-quota.js';
import { readCodexQuota } from './codex-quota.js';
import { readClaudeQuota, readAntigravityQuota } from './quota-cli.js';
import { readOpenCodeQuota, readQoderQuota, readWorkbuddyQuota } from './quota-accounts.js';
import { readZcodeQuota } from './zcode-quota.js';
import type { AgentInfo } from './types.js';

const readers = [
  { id: 'claude', accountLabel: 'Anthropic', source: 'Claude Code /usage', read: readClaudeQuota },
  { id: 'workbuddy', accountLabel: '腾讯 WorkBuddy', source: 'WorkBuddy 账号', read: readWorkbuddyQuota },
  { id: 'qoder', accountLabel: 'Qoder 国际站', source: 'Qoder 账号额度', read: () => readQoderQuota(false) },
  { id: 'qoder-cn', accountLabel: 'Qoder 中国站', source: 'Qoder CN 账号额度', read: () => readQoderQuota(true) },
  { id: 'zcode', accountLabel: '智谱 Coding Plan', source: 'ZCode 当前登录账号', read: readZcodeQuota },
  { id: 'antigravity', accountLabel: 'Google Antigravity', source: 'Antigravity CLI /usage', read: (agent: AgentInfo) => readAntigravityQuota(agent.status.binaryPath) },
  { id: 'opencode', accountLabel: 'OpenCode', source: 'OpenCode 模型服务商', read: readOpenCodeQuota },
];

const cache = new Map<string, { value: AgentQuotaGroup; expiresAt: number }>();
const inFlight = new Map<string, Promise<AgentQuotaGroup>>();

function readGroup(provider: (typeof readers)[number], agent: AgentInfo, refresh: boolean): Promise<AgentQuotaGroup> {
  const ongoing = inFlight.get(agent.id);
  if (ongoing) return ongoing;
  const cached = cache.get(agent.id);
  if (!refresh && cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.value);
  const task = Promise.resolve().then(async () => {
    let reading: QuotaReading;
    let accountLabel = provider.accountLabel;
    let source = provider.source;
    try {
      const result = await provider.read(agent);
      if ('reading' in result) {
        accountLabel = result.accountLabel;
        if ('source' in result && typeof result.source === 'string') source = result.source;
        reading = result.reading;
      } else reading = result;
    } catch {
      reading = { state: 'read-failed', detail: '暂时无法从额度来源读到数据。' };
    }
    const checked = Date.now();
    const value: AgentQuotaGroup = {
      id: provider.id + '-active-account', agentIds: [agent.id], accountLabel, source,
      checkedAt: new Date(checked).toISOString(), reading,
    };
    cache.set(agent.id, { value, expiresAt: checked + 90_000 });
    return value;
  }).finally(() => { inFlight.delete(agent.id); });
  inFlight.set(agent.id, task);
  return task;
}

export async function readAgentQuotaGroups(
  agents: AgentInfo[], refresh: boolean, onGroup?: (group: AgentQuotaGroup) => void,
): Promise<AgentQuotaGroup[]> {
  const tasks: Promise<AgentQuotaGroup>[] = [];
  const codexAgentIds = agents.filter(agent => agent.sdkProvider === 'codex').map(agent => agent.id);
  if (codexAgentIds.length) {
    tasks.push(readCodexQuota(refresh).then(result => ({
      id: 'codex-active-account', agentIds: codexAgentIds, accountLabel: 'ChatGPT', ...result,
    })));
  }
  for (const provider of readers) {
    const agent = agents.find(info => info.id === provider.id);
    if (agent) tasks.push(readGroup(provider, agent, refresh));
  }
  return Promise.all(tasks.map(async task => {
    const group = await task;
    onGroup?.(group);
    return group;
  }));
}
