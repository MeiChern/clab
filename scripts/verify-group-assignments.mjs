// node --import tsx scripts/verify-group-assignments.mjs
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';

process.env.CLAB_DATA_DIR = await mkdtemp(join(tmpdir(), 'clab-assignments-'));
const { registerChatRoutes } = await import('../server/routes/chat.ts');
const { beginResearch, finishResearch, saveResearchProgress } = await import('../server/research-queue.ts');
const { runOrchestration } = await import('../server/orchestrator.ts');
const { parseGroupAssignment } = await import('../server/group-assignment-text.ts');
const { getBookAssignments, takeBookAssignments } = await import('../server/group-assignments.ts');
const { parseChatInvite } = await import('../shared/chat-invite.ts');
const { default: db, createMessage, getSession } = await import('../server/db.ts');
const app = express();
app.use(express.json());
registerChatRoutes(app, { serverPort: null, port: 0 });
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
const sessionId = 'research-test';
const members = ['gemini', 'codex', 'zcode'];
const base = '/api/research/' + sessionId;
const commonHeaders = { 'Content-Type': 'application/json' };
async function request(path, body, expected = 200) {
  const options = body === undefined ? {} : { method: 'POST', headers: commonHeaders, body: JSON.stringify(body) };
  const response = await fetch(origin + path, options);
  const text = await response.text();
  assert.equal(response.status, expected, text);
  return response.headers.get('Content-Type')?.includes('application/json') ? JSON.parse(text) : text;
}
const chat = message => request('/api/group-chat', { sessionId, message, agentIds: members, orchestration: 'research' });
const follow = (text, mode = 'queue', expected) => request(base + '/follow-up', { text, mode }, expected);
const state = () => request(base + '/assignments');
function begin(id, { resume = false, abort = () => {} } = {}) {
  if (!resume) createMessage({ id, session_id: sessionId, role: 'user', content: '测试任务', created_at: new Date().toISOString() });
  return beginResearch(sessionId, id, '测试任务', abort, null, agent => members.includes(agent));
}

try {
  const agents = [{ id: 'codex', name: 'Codex' }, { id: 'claude', name: 'Claude Code' }];
  assert.deepEqual(parseChatInvite('把 Claude Code 拉进来，帮我复核上面的结果', agents),
    { agentId: 'claude', prompt: '帮我复核上面的结果' });
  assert.deepEqual(parseChatInvite('把 Claude Code 也拉进来继续复核', agents),
    { agentId: 'claude', prompt: '继续复核' });
  assert.equal(parseChatInvite('把 Claude Code 拉进来可以吗？', agents), undefined);
  assert.equal(parseChatInvite('请翻译「把 Codex 拉进来」', agents), undefined);
  assert.equal(parseChatInvite('让我们一起走进来。', agents), undefined);
  for (const input of ['你好', '如果以后让 Codex 找图呢？', '请翻译“以后 Codex 负责检索”']) {
    assert.equal(parseGroupAssignment(input, members), undefined);
  }
  assert.deepEqual(parseGroupAssignment('我让Codex以后负责在网上找图，Gemini负责重绘和书籍的排版、语言润色，然后 ZCODE 负责核对来源', members).owners,
    { bookImageSearch: 'codex', bookFigure: 'gemini', bookLayout: 'gemini', bookPolish: 'gemini', bookCheck: 'zcode' });
  assert.ok(parseGroupAssignment('这次让 Codex 检索，以后让 Gemini 写报告', members).error);
  assert.match(parseGroupAssignment('以后让 Gemini 负责排版', ['codex', 'antigravity']).error, /添加 Gemini/);
  // First-ever group message, followed by a tap from a second client.
  assert.match(await chat('以后让 Gemini 写报告'), /分工提案/);
  assert.match(await chat('这章换 Gemini 润色'), /仅用于下一项新章节任务/);
  assert.deepEqual(getBookAssignments(getSession(sessionId)), { bookPolish: 'gemini' });
  assert.deepEqual(takeBookAssignments(getSession(sessionId)), { bookPolish: 'gemini' });
  assert.deepEqual(getBookAssignments(getSession(sessionId)), {});
  const old = (await state()).proposal.id;
  assert.match(await chat('以后让 Codex 检索'), /分工提案/);
  const { proposal, bindings } = await state();
  assert.equal(bindings.length, 0);
  await request(base + '/assignments/' + old + '/accept', {}, 409);
  await request(base + '/assignments/' + proposal.id + '/accept', {});
  assert.match(await chat('下一项让 ZCode 复核证据'), /下一项新研究任务/);
  assert.match(await chat('你好'), /把想查证的问题发到群里/);
  assert.equal((await state()).bindings.length, 2);
  assert.match(await chat('这次让 Gemini 写报告，Qoder 负责复核'), /请先在群设置中添加/);
  const first = begin('first');
  assert.deepEqual(first.assignments, { search: 'codex', review: 'zcode' });
  first.plan = [{ agentId: 'codex', subtask: '来源一' }, { agentId: 'codex', subtask: '来源二' }];
  const phases = [];
  await runOrchestration({ mode: 'research', members, prompt: '核查测试数据', researchProgress: first,
    researchRoles: first.assignments, saveResearchProgress: (p, outcome) => saveResearchProgress(sessionId, 'first', p, outcome) }, {
    isUsable: () => true, displayName: id => id, note: () => {},
    async runAgent(agent, _prompt, phase) {
      phases.push([phase, agent]);
      let result;
      if (phase === 'research-search') {
        if (phases.length === 1) {
          await follow('这次让 Gemini 检索和写报告', 'steer');
          await follow('下一项让 ZCode 写报告');
          await follow('以后让 Codex 写报告');
          await chat('确认本群分工');
        }
        result = { sources: [{ url: 'https://example.org/source', title: '测试记录', excerpt: '测试值为一', finding: '测试值为一', locator: '1' }] };
      } else if (phase === 'research-review') result = { assessment: '已核对', followUp: '', reason: '' };
      else if (phase === 'research-report') return { status: 'ok', text: '【报告正文】\n测试值为一[[S1]]。', messageId: 'report' };
      else if (phase === 'research-report-check') result = { issues: [] };
      else assert.fail('Unexpected phase ' + phase);
      return { status: 'ok', text: JSON.stringify(result) };
    },
  });
  assert.deepEqual(phases, [['research-search','codex'], ['research-search','gemini'], ['research-review','zcode'],
    ['research-report','gemini'], ['research-report-check','zcode']]);
  assert.equal(first.reportDraft.accepted, true);
  finishResearch(sessionId, true);
  // Restart the interrupted task without consuming a next-task directive. Steering also inherits its snapshot.
  let aborted = false;
  const resumed = begin('first', { resume: true, abort: () => { aborted = true; } });
  assert.deepEqual(resumed.assignments, first.assignments);
  const queue = await follow('把范围缩小到公开记录', 'steer', 201);
  assert.ok(aborted);
  finishResearch(sessionId, false);
  const redirected = begin(queue.items.find(item => item.mode === 'steer').id);
  assert.deepEqual(redirected.assignments, first.assignments);
  finishResearch(sessionId, true);
  assert.deepEqual(begin('next').assignments, { search: 'codex', report: 'zcode' });
  finishResearch(sessionId, true);
  assert.deepEqual(begin('later').assignments, { search: 'codex', report: 'codex' });
  finishResearch(sessionId, true);
  await request(base + '/assignments/remove', { key: 'search', scope: 'default', agent: 'codex' });
  const concurrent = begin('concurrent');
  concurrent.plan = ['codex', 'gemini', 'codex', 'gemini'].map((agentId, i) => ({ agentId, subtask: '方向 ' + i }));
  let bothStarted, resolveSlow;
  const started = new Promise(resolve => { bothStarted = resolve; });
  const slow = new Promise(resolve => { resolveSlow = resolve; });
  const occupied = new Set();
  const searches = [];
  await runOrchestration({ mode: 'research', members, prompt: '并行取证', maxTurns: 5,
    researchRoles: concurrent.assignments, researchProgress: concurrent }, {
    isUsable: () => true, displayName: id => id, note: () => {},
    async runAgent(agent, _prompt, phase) {
      if (phase !== 'research-search') return { status: 'error', text: '' };
      assert.ok(!occupied.has(agent), 'one agent must handle at most one search at a time');
      occupied.add(agent);
      searches.push(agent);
      if (searches.length === 1) {
        await started;
        try { await follow('这次让 Gemini 检索'); } finally { setTimeout(resolveSlow, 15); }
      } else if (searches.length === 2) {
        bothStarted();
        await slow;
      }
      occupied.delete(agent);
      return { status: 'ok', text: '{"sources":[],"gaps":"测试"}' };
    },
  });
  assert.deepEqual(searches, ['codex', 'gemini', 'gemini', 'gemini']);
  finishResearch(sessionId, true);
  console.log('PASS: chat proposals, stale confirmations, live phase dispatch, next task, steering and persisted role snapshots');
} finally {
  await new Promise(resolve => server.close(resolve));
  db.close();
}
