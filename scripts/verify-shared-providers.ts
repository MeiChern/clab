import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clab-shared-providers-'));
process.env.CLAB_DATA_DIR = dir;
process.env.HOME = process.env.USERPROFILE = dir;
process.env.CLAUDE_CONFIG_DIR = path.join(dir, '.claude');
try {
  const { saveCredential } = await import('../server/agent-credentials.js');
  const { bindProvider, boundProvider, providerSettings, providerSources, removeProvider, saveProvider, zcodeProviderFile } =
    await import('../server/shared-providers.js');
  const { claudeProfileEnv } = await import('../server/agents/claudeCredentials.js');
  const secret = 'fixture-private-key';
  const address = 'https://fixture.example/anthropic';
  saveCredential('claude', { name: 'source', baseUrl: address, key: secret, model: 'alpha', authType: 'bearer' });
  const [source] = providerSources('claude');
  assert.ok(source);
  fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR!, { recursive: true });
  fs.writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR!, 'settings.json'), JSON.stringify({ env: {
    ANTHROPIC_BASE_URL: address, ANTHROPIC_AUTH_TOKEN: secret, ANTHROPIC_MODEL: 'native' } }));
  const local = providerSources('claude').find(p => p.source === 'claude-local')!;
  assert.ok(local && !JSON.stringify(local).includes(secret));
  const fromLocal = saveProvider({ ...local });
  assert.equal(fromLocal.authType, 'bearer');
  removeProvider(fromLocal.id);
  assert.throws(() => saveProvider({ ...source, baseUrl: 'https://other.example' }));
  const provider = saveProvider({ ...source, name: 'team' });
  assert.equal(boundProvider('claude'), undefined);
  bindProvider('claude', provider.id, 'alpha');
  bindProvider('zcode', provider.id, 'beta');
  assert.equal(claudeProfileEnv({}).ANTHROPIC_AUTH_TOKEN, secret);
  const profile = boundProvider('zcode')!;
  const native = zcodeProviderFile(profile);
  const config = JSON.parse(fs.readFileSync(native.filename, 'utf8')).config;
  assert.equal(config.defaultModelSelection.modelId, 'beta');
  assert.equal(config.providerConfigRules.providerRules[0].config.access.apiKey, secret);
  native.cleanup();
  assert.ok(!fs.existsSync(native.filename));
  assert.ok(!JSON.stringify([source, providerSettings(), provider]).includes(secret));
  assert.throws(() => saveProvider({ ...provider, baseUrl: 'https://other.example' }, provider.id));
  assert.throws(() => saveProvider({ ...provider, protocol: 'openai-responses' }, provider.id));
  assert.throws(() => removeProvider(provider.id));
  assert.throws(() => bindProvider('codex', provider.id, 'x'));
  saveProvider({ ...provider, key: 'fixture-rotated' }, provider.id);
  assert.equal(boundProvider('zcode')?.key, 'fixture-rotated');
  assert.equal(claudeProfileEnv({}).ANTHROPIC_MODEL, 'alpha');
  bindProvider('claude', null, '');
  assert.equal(claudeProfileEnv({}).ANTHROPIC_AUTH_TOKEN, secret);
  bindProvider('zcode', null, '');
  const zdir = path.join(dir, '.zcode', 'v2');
  fs.mkdirSync(zdir, { recursive: true });
  const rule = config.providerConfigRules.providerRules[0];
  rule.config.api.type = 'openai-responses';
  fs.writeFileSync(path.join(zdir, 'provider_config.json'), JSON.stringify({ config: { providerConfigRules: {
    providerRules: [rule, { ...rule, config: { ...rule.config, access: { type: 'zhipu-account' } } }] },
  } }));
  const sources = providerSources('zcode');
  assert.equal(sources.length, 1);
  assert.ok(!JSON.stringify(sources).includes(secret));
  const imported = saveProvider({ ...sources[0] });
  assert.throws(() => bindProvider('claude', imported.id, ''));
  bindProvider('codex', imported.id, 'codex-model');
  assert.equal(boundProvider('codex')?.model, 'codex-model');
  assert.throws(() => saveProvider({ ...imported, protocol: 'openai-chat-completions' }, imported.id));
  bindProvider('codex', null, '');
  bindProvider('zcode', imported.id, '');
  assert.equal(boundProvider('zcode')?.key, secret);
  removeProvider(provider.id);
  assert.equal(providerSettings().providers.length, 1);
  const { codexTurnReceipt } = await import('../server/agents/codexTurnReceipt.js');
  process.env.CODEX_HOME = dir;
  process.env.CODEX_SQLITE_HOME = dir;
  const id = randomUUID();
  const started = Date.now();
  fs.mkdirSync(path.join(dir, 'sessions'));
  const rollout = path.join(dir, 'sessions', 'rollout-' + id + '.jsonl');
  const index = new DatabaseSync(path.join(dir, 'state_5.sqlite'));
  index.exec('CREATE TABLE threads(id TEXT, rollout_path TEXT, model_provider TEXT)');
  index.prepare('INSERT INTO threads VALUES(?,?,?)').run(id, rollout, 'test-native');
  index.close();
  fs.writeFileSync(rollout, [
    { type: 'turn_context', payload: { turn_id: 'one', model: 'asked' } },
    { type: 'event_msg', payload: { type: 'token_count', rate_limits: { plan_type: 'plus' } } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'one' } },
    { type: 'event_msg', payload: { type: 'token_count', rate_limits: { plan_type: 'unrelated' } } },
  ].map(record => JSON.stringify({ timestamp: new Date(started).toISOString(), ...record })).join('\n'));
  assert.deepEqual(codexTurnReceipt(id, started, true), { requestedModel: 'asked', planName: 'plus', providerName: 'test-native' });
  assert.deepEqual(codexTurnReceipt(id, started, false), { requestedModel: 'asked', planName: 'plus' });
  assert.equal(codexTurnReceipt(id, started + 1, true), undefined);
  console.log('通过：双向来源导入、两个 Agent 共用、独立模型、轮换、掩码、协议限制、解除绑定、原账号恢复和临时文件清理。');
} finally {
  (await import('../server/db.js')).default.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
