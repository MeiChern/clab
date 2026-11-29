/**
 * Browser regression for execution activity embedded in each reply.
 * Run after building the frontend with npm run verify:process-panel-ui.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';

const dist = resolve(process.env.CLAB_UI_CHECK_DIST || 'dist');
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };
const now = new Date().toISOString();
const cwd = 'D:/example/project';
const agent = { id: 'codex', name: 'Codex', kind: 'sdk', icon: 'codex', capabilities: ['chat'], status: { availability: 'ready' } };
const session = { id: 's1', title: '消息内执行记录', agent_id: agent.id, kind: 'direct', model: 'm1', cwd, created_at: now, updated_at: now };
const command = 'node sample.js';
const output = 'Sample command exited with code 1';
const tool = (id, status, details = {}) => ({
  id, type: 'tool', toolId: id, name: 'bash', input: { command: id === 'running-step' ? 'npm test' : command },
  status, startedAt: Date.now() - 2000, ...details,
});
const answer = (id, text) => ({ id, type: 'text', text, state: 'done' });
const messages = [
  { id: 'u1', role: 'user', content: '检查示例脚本', created_at: now },
  { id: 'first', role: 'assistant', content: '第一次检查结束。', created_at: now, blocks: [
    tool('failed-step', 'failed', { output, endedAt: Date.now() - 1000, outputTruncated: true }),
    answer('first-answer', '第一次检查结束。'),
  ] },
  { id: 'u2', role: 'user', content: '再检查一次', created_at: now },
  { id: 'second', role: 'assistant', content: '第二次检查结束。', created_at: now, blocks: [
    tool('missing-step', 'interrupted'),
    answer('second-answer', '第二次检查结束。'),
  ] },
];
const responses = {
  '/api/agents': { agents: [agent] },
  '/api/agents/probe': { agents: [agent] },
  '/api/models': { models: [{ modelId: 'm1', name: 'Sample Model' }] },
  '/api/sessions': { sessions: [session] },
  '/api/sessions/s1': { session, messages },
  '/api/runs/active': { runs: [] },
  '/api/fs/list': { root: cwd, entries: [] },
};

let finishRun;
const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://127.0.0.1');
  if (pathname === '/api/chat' && req.method === 'POST') {
    for await (const _ of req) { /* Drain the request. */ }
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
    const runId = 'live-run';
    let seq = 0;
    const send = frame => res.write('data: ' + JSON.stringify({ ...frame, runId, seq: ++seq }) + '\n\n');
    send({ type: 'run_start', sessionId: session.id, messageId: 'live', agentId: agent.id });
    send({ type: 'block_open', block: tool('running-step', 'running') });
    finishRun = () => {
      send({ type: 'block_patch', blockId: 'running-step', patch: { output: 'All checks passed' } });
      send({ type: 'block_close', blockId: 'running-step', state: 'done' });
      send({ type: 'block_open', block: answer('live-answer', '示例测试通过。') });
      send({ type: 'run_end', status: 'ok', durationMs: 2800 });
      res.end();
    };
    return;
  }
  if (pathname.startsWith('/api/')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(responses[pathname] ?? {}));
    return;
  }
  const filename = pathname.startsWith('/assets/') ? join(dist, pathname) : join(dist, 'index.html');
  try {
    const contents = await readFile(filename);
    res.writeHead(200, { 'Content-Type': mime[extname(filename)] ?? 'application/octet-stream' });
    res.end(contents);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = 'http://127.0.0.1:' + server.address().port + '/chat/s1';
const browser = await chromium.launch({ executablePath: resolveChromePath() });
const detached = '[data-process-panel], [data-panel-mode-menu], [data-turn-chips]';
const workspace = '[data-tc-column="workspace"]';
const errors = [];

async function open(width, mode) {
  const page = await browser.newPage({ viewport: { width, height: 820 } });
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(mode => {
    window.__CLAB_PREFS__ = { interfaceLanguage: 'zh', workspaceOpen: false, processPanel: { mode, x: 100, y: 100 } };
  }, mode);
  await page.goto(url);
  await page.locator('#msg-second [data-flow-summary]').waitFor();
  return page;
}

try {
  for (const [width, mode] of [[1400, 'right'], [1400, 'floating'], [900, 'minimized'], [900, 'top']]) {
    const page = await open(width, mode);
    const first = page.locator('#msg-first');
    const second = page.locator('#msg-second');
    const summary = first.locator('[data-flow-summary]');
    const otherSummary = second.locator('[data-flow-summary]');
    assert.equal(await page.locator(detached).count(), 0);
    assert.equal(await page.locator('[data-bg-tasks]').count(), 0);
    assert.equal(await summary.getAttribute('aria-expanded'), 'false');
    assert.match(await summary.innerText(), /失败/);
    assert.match(await otherSummary.innerText(), /结果未回传/);
    await first.locator('[data-flow-answer]').getByText('第一次检查结束。', { exact: true }).waitFor();

    await summary.press('Enter');
    const step = first.locator('[data-flow-row="failed-step"] button');
    await step.press('Space');
    assert.equal(await first.locator('[data-flow-command]').innerText(), command);
    assert.equal(await first.locator('[data-flow-output]').innerText(), output);
    assert.equal(await second.locator('[data-flow-row]').count(), 0);
    assert.equal(await first.locator('[data-flow-row-state="error"]').count(), 1);

    await page.locator('[data-workspace-toggle="expand"]').click();
    await page.locator(workspace + ' [data-detail-empty-state]').waitFor();
    await page.locator(workspace + ' [data-workspace-toggle="collapse"]').click();
    await page.locator(workspace).waitFor({ state: 'detached' });
    assert.equal(await first.locator('[data-flow-output]').innerText(), output);
    assert.equal(await page.locator(detached).count(), 0);

    await summary.click();
    assert.equal(await first.locator('[data-flow-detail]').count(), 0);
    await page.close();
    console.log('PASS historical replies and workspace with legacy ' + mode + ' setting, ' + width + 'px');
  }

  const page = await open(1400, 'right');
  const composer = page.locator('t-chat-sender textarea').last();
  await composer.fill('运行一次示例测试');
  await composer.press('Enter');
  const live = page.locator('[data-flow-state="running"]');
  const liveSummary = live.locator('[data-flow-summary]');
  const liveStep = live.locator('[data-flow-row="running-step"]');
  await liveStep.waitFor();
  assert.match(await liveStep.innerText(), /执行中/);
  await liveSummary.click();
  assert.match(await liveSummary.innerText(), /正在执行.*运行测试/);
  assert.equal(await liveStep.count(), 0);
  await liveSummary.click();
  await liveStep.getByRole('button').press('Enter');
  await liveStep.getByText('输出中', { exact: true }).waitFor();
  assert.equal(await page.locator(detached).count(), 0);
  finishRun();
  const reply = page.locator('[data-flow]').filter({ hasText: '示例测试通过。' });
  await reply.locator('[data-flow-output]').waitFor();
  assert.equal(await reply.locator('[data-flow-output]').innerText(), 'All checks passed');
  assert.equal(await reply.locator('[data-flow-clock]').count(), 1);
  assert.equal(await reply.locator('[data-flow-row-state="running"]').count(), 0);
  assert.equal(await page.locator(detached).count(), 0);
  await page.close();
  assert.deepEqual(errors, []);
  console.log('PASS live steps, inline output, completion, and manually opened detail');
} finally {
  await browser.close();
  server.closeAllConnections();
  server.close();
}
