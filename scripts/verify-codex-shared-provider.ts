import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { AgentEvent, SendContext } from '../server/agents/types.js';

// Use a disposable Codex profile and a loopback Responses server. A pre-existing
// user config selects the wrong provider so an accidentally ignored binding fails.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clab-codex-provider-'));
const nativeDir = path.join(dir, 'native');
fs.mkdirSync(nativeDir);
const childTemp = path.join(dir, 'temp');
fs.mkdirSync(childTemp);
Object.assign(process.env, {
  CLAB_DATA_DIR: dir, CODEX_HOME: nativeDir, HOME: dir, USERPROFILE: dir, TEMP: childTemp, TMP: childTemp, TMPDIR: childTemp,
  HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9',
  NO_PROXY: 'localhost,127.0.0.1,::1', OPENAI_API_KEY: 'wrong-fixture-key', OPENAI_BASE_URL: 'http://127.0.0.1:1/v1',
});
fs.writeFileSync(path.join(nativeDir, 'config.toml'), [
  'model_provider="original"', 'model="original-model"', 'check_for_update_on_startup=false',
  '[model_providers.original]', 'name="Local fixture"', 'base_url="http://127.0.0.1:1/v1"',
  'env_key="OPENAI_API_KEY"', 'wire_api="responses"',
].join('\n'));

const secret = 'loopback-' + randomUUID();
const seen: { path: string; model: string; matchedKey: boolean }[] = [];
let rejectStatus = 0;
const server = http.createServer(async (req, res) => {
  if (req.method !== 'POST' || !req.url?.endsWith('/responses')) { res.writeHead(404).end(); return; }
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  seen.push({ path: req.url, model: body.model, matchedKey: req.headers.authorization === 'Bearer ' + secret });
  if (rejectStatus) {
    const code = rejectStatus === 402 ? 'insufficient_balance' : 'permission_denied';
    res.writeHead(rejectStatus, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code, message: code } }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const output = { type: 'message', role: 'assistant', id: 'msg_fixture', status: 'completed', content: [{ type: 'output_text', text: 'LOOPBACK_OK', annotations: [] }] };
  const response = { id: 'resp_fixture', object: 'response', model: 'backend-test-id', output: [output], status: 'completed', usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 } };
  for (const event of [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...output, status: 'in_progress', content: [] } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: output.id, delta: 'LOOPBACK_OK' },
    { type: 'response.output_item.done', output_index: 0, item: output },
    { type: 'response.completed', response },
  ]) res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
  res.end();
});

server.listen(0, '127.0.0.1');
await once(server, 'listening');
try {
  const { bindProvider, saveProvider } = await import('../server/shared-providers.js');
  const { CodexSdkAdapter, resolveCodexBinary } = await import('../server/agents/adapters/codex-sdk.js');
  const { codexTurnReceipt } = await import('../server/agents/codexTurnReceipt.js');
  const { findDef } = await import('../server/agents/definitions.js');
  const { classifyProviderFailure } = await import('../shared/turn-provider-receipt.js');
  const binary = await resolveCodexBinary();
  assert.ok(binary, '安装 Codex CLI 或 SDK 运行组件后可运行本机回环验证。');
  const adapter = new CodexSdkAdapter(findDef('codex')!, async () => binary);
  const baseUrl = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  const a = saveProvider({ name: 'First fixture', protocol: 'openai-responses', model: 'first-model', key: secret, baseUrl: baseUrl + '/first/v1' });
  const b = saveProvider({ name: 'Second fixture', protocol: 'openai-responses', model: 'second-model', key: secret, baseUrl: baseUrl + '/second/v1' });
  async function send(extra: Partial<SendContext> = {}) {
    const events: AgentEvent[] = [];
    const signal = AbortSignal.timeout(40_000);
    for await (const e of adapter.send({ sessionId: randomUUID(), cwd: dir, prompt: 'Reply OK.', permissionMode: 'plan', conversationOnly: true, model: 'stale', signal, ...extra })) events.push(e);
    assert.ok(!JSON.stringify(events).includes(secret));
    assert.ok(!signal.aborted, 'Codex 回环请求超时。');
    return events;
  }
  function checkSuccess(events: AgentEvent[]) {
    const errors = events.filter(e => e.type === 'error').map(e => e.message);
    assert.deepEqual(errors, []);
    assert.ok(events.some(e => e.type === 'text' && e.content.includes('LOOPBACK_OK')));
    assert.equal(events.filter(e => e.type === 'done').length, 1);
  }
  bindProvider('codex', a.id, 'binding-model');
  assert.equal((await adapter.probe()).availability, 'ready');
  const first = await send();
  checkSuccess(first);
  const init = first.find(e => e.type === 'init' && e.receipt);
  assert.ok(init?.type === 'init' && init.receipt?.providerName === a.name && init.receipt.requestedModel === 'binding-model');
  assert.deepEqual(seen.at(-1), { path: '/first/v1/responses', model: 'binding-model', matchedKey: true });
  const thread = first.find(e => e.type === 'init' && e.resumeToken);
  assert.ok(thread?.type === 'init' && thread.resumeToken);
  bindProvider('codex', b.id, '');
  checkSuccess(await send({ resumeToken: thread.resumeToken }));
  assert.deepEqual(seen.at(-1), { path: '/second/v1/responses', model: 'second-model', matchedKey: true });
  checkSuccess(await send({ isolatedReview: true }));
  assert.deepEqual(seen.at(-1), { path: '/second/v1/responses', model: 'second-model', matchedKey: true });
  for (const [status, kind] of [[402, 'balance'], [403, 'permission']] as const) {
    rejectStatus = status;
    const events = await send({ isolatedReview: status === 403 });
    assert.ok(events.some(e => e.type === 'error' && classifyProviderFailure(e.message, e.httpStatus, e.providerCode).kind === kind), JSON.stringify(events.filter(e => e.type === 'error')));
  }
  rejectStatus = 0;
  bindProvider('codex', null, '');
  process.env.OPENAI_API_KEY = secret;
  const configFile = path.join(nativeDir, 'config.toml');
  fs.writeFileSync(configFile, fs.readFileSync(configFile, 'utf8').replace('http://127.0.0.1:1/v1', baseUrl + '/native/v1'));
  const started = Date.now();
  const native = await send({ model: 'native-model' });
  checkSuccess(native);
  assert.deepEqual(seen.at(-1), { path: '/native/v1/responses', model: 'native-model', matchedKey: true });
  const actual = native.find(e => e.type === 'init' && e.receipt?.providerName === 'original');
  assert.ok(actual?.type === 'init' && actual.receipt?.requestedModel === 'native-model', JSON.stringify(native.filter(e => e.type === 'init')));
  assert.equal(actual.receipt.reportedModel, undefined);
  const nativeThread = native.find(e => e.type === 'init' && e.resumeToken);
  assert.ok(nativeThread?.type === 'init' && nativeThread.resumeToken);
  assert.equal(codexTurnReceipt(nativeThread.resumeToken, started + 86_400_000, true), undefined);
  console.log('Codex 回环通过：普通 SDK、切换套餐后的续接、隔离审阅、HTTP 402 和 403。');
} catch (err) {
  console.error('Codex 回环验证失败。', err);
  process.exitCode = 1;
} finally {
  server.closeAllConnections();
  server.close();
  (await import('../server/db.js')).default.close();
  try { await fs.promises.rm(dir, { recursive: true, force: true }); }
  catch (err) {
    if (!['EPERM', 'EBUSY'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
    console.warn('Codex 仍持有隔离临时文件：' + dir);
  }
}
