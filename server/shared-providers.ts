import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { dataDirPath } from './paths.js';
import { listProfiles, readSavedClaudeProfile } from './agent-credentials.js';
import { acceptsProvider, sharedProviderProtocols, sharedProviderAgents } from '../shared/shared-providers.js';
import type { ProviderView, ProviderSource, ProviderSettings, ProviderProtocol, SharedAgent } from '../shared/shared-providers.js';

type PrivateProvider = ProviderView & { key: string };
type Store = Omit<ProviderSettings, 'providers'> & { providers: PrivateProvider[] };
const file = path.join(dataDirPath, 'shared-providers.json');

function read(): Store {
  let raw: string;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { providers: [], bindings: {} };
    throw new Error('无法读取共享配置。');
  }
  let data;
  try { data = JSON.parse(raw); } catch { throw new Error('共享配置文件格式错误。'); }
  if (!Array.isArray(data?.providers) || !data.bindings || typeof data.bindings !== 'object') throw new Error('共享配置文件格式错误。');
  return data;
}

function write(store: Store) {
  fs.mkdirSync(dataDirPath, { recursive: true, mode: 0o700 });
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(store), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

function publicProvider({ id, name, baseUrl, protocol, model, authType }: PrivateProvider): ProviderView {
  return { id, name, baseUrl, protocol, model, authType };
}

export function providerSettings(): ProviderSettings {
  const store = read();
  return { providers: store.providers.map(publicProvider), bindings: store.bindings };
}

function field(value: unknown, label: string, max = 256): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) throw new Error(label + '无效。');
  return value.trim();
}

function endpoint(value: unknown) {
  let url: URL;
  try { url = new URL(field(value, '接入地址', 2048)); } catch { throw new Error('请填写完整的接入地址。'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) || url.search || url.hash || url.username || url.password)
    throw new Error('接入地址须使用 HTTPS 或本机 HTTP，且不能包含账号或查询参数。');
  return url.href.replace(/\/+$/, '');
}

function nativeClaudeSource(): (ProviderSource & { key: string }) | undefined {
  const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  let env;
  try { env = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8').replace(/^\uFEFF/, '')).env; }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error('无法读取 Claude Code 用户设置。');
  }
  const token = env?.ANTHROPIC_AUTH_TOKEN;
  const key = token || env?.ANTHROPIC_API_KEY;
  if (typeof key !== 'string' || !key.trim() || /\$\{|^\$\w+/.test(key) || !env.ANTHROPIC_BASE_URL) return;
  let baseUrl: string;
  try { baseUrl = endpoint(env.ANTHROPIC_BASE_URL); } catch { return; }
  return { source: 'claude-local', sourceId: 'user-settings', name: '本机 Claude Code', key, baseUrl,
    model: typeof env.ANTHROPIC_MODEL === 'string' ? env.ANTHROPIC_MODEL : '', protocol: 'anthropic-messages',
    authType: token ? 'bearer' : 'api-key' };
}

function zcodeSources() {
  const source = path.join(os.homedir(), '.zcode', 'v2', 'provider_config.json');
  let raw: string;
  try { raw = fs.readFileSync(source, 'utf8'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error('无法读取 ZCode 的第三方配置。');
  }
  let rules;
  try { rules = JSON.parse(raw.replace(/^\uFEFF/, '')).config?.providerConfigRules?.providerRules; }
  catch { throw new Error('ZCode 的第三方配置文件格式错误。'); }
  const results: (ProviderSource & { key: string })[] = [];
  for (const rule of Array.isArray(rules) ? rules : []) {
    const cfg = rule?.config;
    if (cfg?.access?.type !== 'api-key' || !cfg.access.apiKey || !sharedProviderProtocols.includes(cfg.api?.type)
      || !cfg.api?.baseUrl || typeof rule.providerId !== 'string') continue;
    let baseUrl: string;
    try { baseUrl = endpoint(cfg.api.baseUrl); } catch { continue; }
    results.push({ source: 'zcode', sourceId: rule.providerId, name: rule.providerName || rule.providerId,
      key: cfg.access.apiKey, baseUrl, protocol: cfg.api.type, authType: 'api-key',
      model: cfg.personalModelIds?.find((m: unknown) => typeof m === 'string') || '' });
  }
  return results;
}

export function providerSources(source: unknown): ProviderSource[] {
  if (source === 'claude') {
    const saved: ProviderSource[] = listProfiles('claude').profiles.flatMap(p => {
      if (!p.configured || !p.baseUrl) return [];
      let baseUrl: string;
      try { baseUrl = endpoint(p.baseUrl); } catch { return []; }
      return [{ source: 'claude' as const, sourceId: p.name, name: p.name, model: p.defaultModel ?? '', baseUrl,
        protocol: 'anthropic-messages' as const, authType: readSavedClaudeProfile(p.name).authType ?? 'api-key' }];
    });
    const local = nativeClaudeSource();
    if (local) { const { key, ...view } = local; saved.push(view); }
    return saved;
  }
  if (source === 'zcode') return zcodeSources().map(({ key, ...view }) => view);
  throw new Error('未知配置来源。');
}

export function saveProvider(input: Record<string, unknown>, id?: string) {
  const store = read();
  const old = id ? store.providers.find(p => p.id === id) : undefined;
  if (id && !old) throw new Error('共享配置不存在。');
  let source;
  if (!id && input.source) {
    if (input.source === 'claude') {
      const p = readSavedClaudeProfile(field(input.sourceId, '来源'));
      source = { ...p, authType: p.authType ?? 'api-key', protocol: 'anthropic-messages' };
    } else if (input.source === 'claude-local' && input.sourceId === 'user-settings') {
      source = nativeClaudeSource();
    } else if (input.source === 'zcode') {
      source = zcodeSources().find(p => p.sourceId === input.sourceId);
    }
    if (!source) throw new Error('所选来源已不存在。');
    if (endpoint(source.baseUrl) !== endpoint(input.baseUrl) || source.protocol !== input.protocol)
      throw new Error('来源已变更，请重新选择。');
  }
  const baseUrl = endpoint(source?.baseUrl ?? input.baseUrl);
  const protocol = (source?.protocol ?? input.protocol) as ProviderProtocol;
  if (!sharedProviderProtocols.includes(protocol)) throw new Error('不支持该接口协议。');
  const authType = source?.authType ?? input.authType ?? 'api-key';
  if (authType !== 'api-key' && authType !== 'bearer') throw new Error('未知鉴权方式。');
  const name = field(input.name, '名称', 80);
  const model = field(input.model, '模型');
  const key = field(source?.key || input.key || (old?.baseUrl === baseUrl ? old.key : undefined), '密钥', 16384);
  const provider: PrivateProvider = { id: old?.id ?? randomUUID(), name, baseUrl, key, protocol, authType, model };
  for (const agent of Object.keys(sharedProviderAgents) as SharedAgent[]) {
    if (store.bindings[agent]?.providerId === id && id && !acceptsProvider(agent, protocol)) throw new Error('请先解除不兼容的 Agent 绑定。');
  }
  if (old) store.providers[store.providers.indexOf(old)] = provider;
  else store.providers.push(provider);
  write(store);
  return publicProvider(provider);
}

export function removeProvider(id: string) {
  const store = read();
  if (Object.values(store.bindings).some(b => b?.providerId === id)) throw new Error('请先解除使用此配置的 Agent。');
  store.providers = store.providers.filter(p => p.id !== id);
  write(store);
}

export function bindProvider(agent: string, providerId: unknown, model: unknown) {
  if (!Object.hasOwn(sharedProviderAgents, agent)) throw new Error('此 Agent 尚未接入共享配置。');
  const id = agent as SharedAgent;
  const store = read();
  if (providerId === null) delete store.bindings[id];
  else {
    const provider = store.providers.find(p => p.id === providerId);
    if (!provider || !acceptsProvider(id, provider.protocol)) throw new Error('该 Agent 与所选配置不兼容。');
    store.bindings[id] = { providerId: provider.id, ...(model ? { model: field(model, '模型') } : {}) };
  }
  write(store);
}

/** Only call in the host. Never serialize the result in an HTTP response. */
export function boundProvider(agent: string): PrivateProvider | undefined {
  if (!Object.hasOwn(sharedProviderAgents, agent)) return;
  const store = read();
  const binding = store.bindings[agent as SharedAgent];
  if (!binding) return;
  const provider = store.providers.find(p => p.id === binding.providerId);
  if (!provider || !acceptsProvider(agent as SharedAgent, provider.protocol)) throw new Error('共享配置不可用，请检查绑定。');
  return { ...provider, model: binding.model || provider.model };
}

/** ZCode reads a native provider file. Give each running child only its selected credential. */
export function zcodeProviderFile(p: PrivateProvider) {
  const dir = path.join(dataDirPath, 'zcode-runtime-providers');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filename = path.join(dir, process.pid + '-' + randomUUID() + '.json');
  const native = { schemaVersion: 1, config: {
    defaultModelSelection: { providerId: p.id, modelId: p.model },
    modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
    providerConfigRules: { providerRules: [{ providerId: p.id, providerName: p.name, enabled: true,
      config: { group: 'standard-personal', access: { type: 'api-key', apiKey: p.key },
        api: { type: p.protocol, baseUrl: p.baseUrl }, personalModelIds: [p.model] } }] },
  } };
  const cleanup = () => { try { fs.rmSync(filename, { force: true }); } catch { /* Retry at host startup. */ } };
  try { fs.writeFileSync(filename, JSON.stringify(native), { mode: 0o600, flag: 'wx' }); }
  catch (e) { cleanup(); throw e; }
  return { filename, cleanup };
}

export function cleanStaleZcodeProviders() {
  const dir = path.join(dataDirPath, 'zcode-runtime-providers');
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir)) {
    const match = /^(\d+)-[a-f0-9-]{36}\.json$/.exec(entry);
    if (!match) continue;
    try { process.kill(Number(match[1]), 0); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ESRCH') fs.rmSync(path.join(dir, entry), { force: true });
    }
  }
}
