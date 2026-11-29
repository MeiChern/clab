export const sharedProviderProtocols = ['anthropic-messages', 'openai-chat-completions', 'openai-responses'] as const;
export type ProviderProtocol = typeof sharedProviderProtocols[number];
export const sharedProviderAgents = { claude: 'Claude Code', zcode: 'ZCode', codex: 'Codex' } as const;
export type SharedAgent = keyof typeof sharedProviderAgents;
export type ProviderView = {
  id: string; name: string; baseUrl: string; protocol: ProviderProtocol; model: string; authType: 'api-key' | 'bearer';
};
export type ProviderBinding = { providerId: string; model?: string };
export type ProviderSettings = { providers: ProviderView[]; bindings: Partial<Record<SharedAgent, ProviderBinding>> };
export type ProviderSource = Omit<ProviderView, 'id'> & { source: 'claude' | 'claude-local' | 'zcode'; sourceId: string };
export function acceptsProvider(agent: SharedAgent, protocol: ProviderProtocol) {
  if (agent === 'codex') return protocol === 'openai-responses';
  return agent === 'zcode' || protocol === 'anthropic-messages';
}
