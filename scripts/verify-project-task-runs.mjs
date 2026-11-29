// Live acceptance. Run after npm run build. Uses the machine's Codex and Claude Code accounts.
import { pickEnum } from './lib/enum-select.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';

const root = process.cwd();
const allowCreditError = process.argv.includes('--allow-claude-credit-error');
const creditError = run => run?.status === 'failed' && /402 .*Insufficient Balance/i.test(run.error ?? '');
await fs.mkdir(path.join(root, '.tmp'), { recursive: true });
const fixture = await fs.mkdtemp(path.join(root, '.tmp', 'project-task-live-'));
const workspace = path.join(fixture, 'project');
const web = path.join(fixture, 'web');
await fs.cp(path.resolve(process.env.CLAB_TEST_WEB_DIR || 'dist'), web, { recursive: true });
await fs.mkdir(workspace);
await fs.writeFile(path.join(workspace, 'README.md'), '# Project task verification\n');
const git = (...args) => execFileSync('git', args, { cwd: workspace, stdio: 'ignore', windowsHide: true });
git('init');
git('add', 'README.md');
git('-c', 'user.name=Clab Test', '-c', 'user.email=clab-test@example.invalid', 'commit', '-m', 'Test fixture');
const port = await new Promise((resolve, reject) => {
  const probe = createServer().on('error', reject).listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(error => error ? reject(error) : resolve(port));
  });
});
const base = `http://127.0.0.1:${port}`;
const token = randomUUID();
const env = { ...process.env, CLAB_HOST: '127.0.0.1', PORT: String(port),
  CLAB_DATA_DIR: path.join(fixture, 'data'), CLAB_LOCAL_TOKEN: token, CLAB_WEB_DIR: web };
delete env.CLAB_CODEX_SDK_BIN;
delete env.CLAB_CLAUDE_SDK_BIN;
const server = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
  env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
});
let log = '';
for (const stream of [server.stdout, server.stderr]) stream.on('data', chunk => { log = (log + chunk.toString()).slice(-48_000); });

async function request(route, body) {
  const response = await fetch(base + route, { headers: { 'Content-Type': 'application/json', 'x-clab-token': token },
    ...(body && { method: 'POST', body: JSON.stringify(body) }) });
  if (!response.ok) throw new Error(`${route}: ${response.status} ${await response.text()}`);
  return response.status === 204 ? null : response.json();
}

async function until(probe, label, ms = 60_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await delay(300);
  }
  throw new Error(`Timed out: ${label}`);
}

let browser;
let page;
try {
  await until(async () => (await fetch(base + '/api/health').catch(() => null))?.ok, 'server health');
  const { project } = await request('/api/projects', { cwd: workspace, name: 'Task execution acceptance' });
  const taskPath = `/api/projects/${project.id}/tasks`;
  const { task: first } = await request(taskPath, { title: 'Create the independent result file' });
  const { task: second } = await request(taskPath, { title: 'Create a draft and deliver the final file after approval' });
  await until(async () => {
    const { agents } = await request('/api/agents');
    return ['codex', 'claude'].every(id => agents.find(agent => agent.id === id)?.status?.availability === 'ready');
  }, 'local Codex and Claude Code readiness');

  browser = await chromium.launch({ executablePath: resolveChromePath(), headless: true });
  page = await browser.newPage({ viewport: { width: 1450, height: 1000 }, extraHTTPHeaders: { 'x-clab-token': token } });
  page.on('pageerror', error => { log += `\n[Browser] ${error.message}`; });
  await page.goto(`${base}/projects/${project.id}`);
  await page.locator(`[data-project-detail="${project.id}"]`).waitFor();
  const card = id => page.locator(`[data-project-task-row="${id}"]`);
  const runState = (id, state) => card(id).locator(`[data-project-task-run-status="${state}"]`);
  const readTasks = async () => Object.fromEntries((await request(taskPath)).tasks.map(task => [task.id, task]));
  const start = async (id, agent, note) => {
    await card(id).locator('[data-project-task-run]').click();
    await pickEnum(page.locator('[data-project-task-run-agent]'), agent);
    await page.locator('[data-project-task-run-note]').fill(note);
    const submitted = page.waitForResponse(response => response.url().endsWith(`/api/tasks/${id}/run`));
    await page.locator('[data-project-task-run-confirm]').click();
    assert.equal((await submitted).status(), 202);
    await page.locator('[data-project-task-run-confirm]').waitFor({ state: 'hidden' });
  };
  const review = async (id, filename) => {
    await card(id).locator('[data-turn-review]').click();
    const dialog = page.locator('[data-turn-review-dialog]');
    await dialog.locator('option').filter({ hasText: filename }).locator('..').waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
  };
  const handleApprovals = async tasks => {
    const response = await request('/api/runs/active');
    const running = response.runs.filter(run => tasks.some(task => task.sessionId === run.sessionId));
    for (const run of running) {
      const replay = await fetch(base + `/api/runs/${run.runId}/stream?after=0`, {
        headers: { 'x-clab-token': token }, signal: AbortSignal.timeout(2000),
      });
      const reader = replay.body?.getReader();
      if (!reader) continue;
      try {
        const part = await reader.read();
        const events = new TextDecoder().decode(part.value).split('\n')
          .filter(line => line.startsWith('data: ')).flatMap(line => {
            try { return [JSON.parse(line.slice(6))]; } catch { return []; }
          });
        for (const event of events) {
          if (event.type !== 'permission_request' || seenApprovals.has(event.requestId)) continue;
          const task = tasks.find(task => task.sessionId === run.sessionId);
          const target = event.input?.file_path ?? event.input?.path;
          assert.match(event.toolName, /^(Write|Edit|MultiEdit)$/i, 'Only fixture file writes are approved');
          assert.equal(typeof target, 'string');
          const relative = path.relative(task.workspace, path.resolve(task.workspace, target));
          assert.ok(['partial.txt', 'final.txt', 'codex-result.txt'].includes(relative));
          seenApprovals.add(event.requestId);
          const choice = event.options?.find(option => option.kind === 'allow_once');
          await request('/api/permission-response', { requestId: event.requestId, behavior: 'allow',
            ...(choice && { optionId: choice.id }) });
        }
      } catch (error) {
        if (!['TimeoutError', 'AbortError'].includes(error.name)) throw error;
      } finally {
        await reader.cancel().catch(() => {});
      }
    }
  };
  const seenApprovals = new Set();
  const waitForAttempt = async (id, label) => until(async () => {
    const task = (await readTasks())[id];
    if (task.runs[0].status !== 'running') return task;
    await handleApprovals(task.runs);
    return null;
  }, label, 240_000);
  const accept = async id => {
    await card(id).locator('[data-project-task-accept]').click();
    await runState(id, 'accepted').waitFor({ state: 'visible' });
  };
  const draftNote = 'Write a new file partial.txt with a short random token prefixed DRAFT-. In your reply include a distinct random identifier prefixed CLAB-CONTEXT-, containing only letters or digits after the prefix. Do not put that second identifier in any file. Required approval is pending, so do not create final.txt yet. End your reply with CLAB_TASK_RESULT: blocked. Do not edit other files.';
  await start(first.id, 'codex', 'Write codex-result.txt containing exactly CODEX-PARALLEL. Verify it. Do not edit other files.');
  await start(second.id, 'claude', draftNote);
  const parallel = await until(async () => {
    const tasks = await readTasks();
    const current = [tasks[first.id].runs[0], tasks[second.id].runs[0]];
    if (current.some(run => run?.status === 'failed' && !run.fileCount && !(allowCreditError && creditError(run)))) {
      throw new Error(JSON.stringify(current));
    }
    if (current.every(run => run?.status === 'running' && run.messageId)) return current;
    if (allowCreditError && current[0]?.status === 'running' && current[0].messageId &&
      creditError(current[1]) && current[1].messageId) return current;
    return null;
  }, 'both providers running at once');
  assert.notEqual(parallel[0].sessionId, parallel[1].sessionId);
  assert.notEqual(parallel[0].workspace, parallel[1].workspace);
  assert.equal((await fetch(base + `/api/tasks/${first.id}/run`, { method: 'POST', headers: { 'x-clab-token': token } })).status, 409);
  console.log('PASS: Codex and Claude Code runs overlapped in separate worktrees. Duplicate dispatch was rejected.');
  await page.reload();

  const outcomes = await until(async () => {
    const tasks = await readTasks();
    const current = [tasks[first.id].runs[0], tasks[second.id].runs[0]];
    if (current.every(run => run.status !== 'running')) return current;
    await handleApprovals(current);
    return null;
  }, 'initial real runs finish after reload', 240_000);
  const [codexRun, claudeRun] = outcomes;
  assert.equal(codexRun.status, 'review', JSON.stringify(codexRun));
  assert.equal(claudeRun.status, 'failed', JSON.stringify(claudeRun));
  const providerBlocked = allowCreditError && creditError(claudeRun);
  let draft = claudeRun;
  if (providerBlocked) {
    console.log('Claude Code received HTTP 402 from its configured provider. Exercising recovery with live Codex.');
    await runState(second.id, 'failed').waitFor({ state: 'visible' });
    await start(second.id, 'codex', draftNote);
    draft = (await waitForAttempt(second.id, 'Codex partial result')).runs[0];
  }
  assert.equal(draft.status, 'failed', JSON.stringify(draft));
  assert.equal(draft.error, 'Agent 报告任务受阻');
  assert.equal(draft.workspace, claudeRun.workspace);
  assert.equal(draft.sessionId, claudeRun.sessionId);
  const firstContents = await fs.readFile(path.join(codexRun.workspace, 'codex-result.txt'), 'utf8');
  assert.equal(firstContents.trim(), 'CODEX-PARALLEL');
  const partial = await fs.readFile(path.join(draft.workspace, 'partial.txt'), 'utf8');
  assert.match(partial, /^DRAFT-/);
  const carried = draft.result.match(/CLAB-CONTEXT-[A-Za-z0-9]+/)?.[0];
  assert.ok(carried, draft.result);
  await assert.rejects(fs.access(path.join(draft.workspace, 'final.txt')), { code: 'ENOENT' });
  await runState(first.id, 'review').waitFor({ state: 'visible' });
  await runState(second.id, 'failed').waitFor({ state: 'visible' });
  await review(first.id, 'codex-result.txt');
  await review(second.id, 'partial.txt');
  await accept(first.id);
  console.log('PASS: Results and the partial file were reviewable in the project after reload.');

  if (providerBlocked) {
    // The live failure can temporarily mark Claude unavailable in the roster.
    await request(`/api/tasks/${second.id}/run`, {
      agentId: 'claude', note: 'Read the retained draft to confirm it is available. Keep all files unchanged.',
    });
    const blocked = (await waitForAttempt(second.id, 'Claude Code reassignment')).runs[0];
    assert.ok(creditError(blocked), JSON.stringify(blocked));
    assert.equal(blocked.workspace, draft.workspace);
    assert.equal(await fs.readFile(path.join(blocked.workspace, 'partial.txt'), 'utf8'), partial);
    await runState(second.id, 'failed').waitFor({ state: 'visible' });
  }
  await start(second.id, 'codex', 'Approval is now granted by the user. Read the existing partial.txt. Create final.txt with the contents of partial.txt on its first line and the exact CLAB-CONTEXT- identifier from the previous executor’s reply on its second line. Preserve partial.txt verbatim. Verify both lines. Do not edit any other files.');
  const retried = await waitForAttempt(second.id, 'continued Codex run');
  assert.equal(retried.runs.length, providerBlocked ? 4 : 2);
  const followup = retried.runs[0];
  const original = retried.runs.find(run => run.id === draft.id);
  assert.equal(followup.status, 'review', JSON.stringify(followup));
  assert.equal(followup.agentId, 'codex');
  assert.equal(original.agentId, providerBlocked ? 'codex' : 'claude');
  assert.equal(followup.sessionId, original.sessionId);
  assert.equal(followup.workspace, original.workspace);
  assert.equal(await fs.readFile(path.join(followup.workspace, 'partial.txt'), 'utf8'), partial);
  assert.deepEqual((await fs.readFile(path.join(followup.workspace, 'final.txt'), 'utf8')).trim().split(/\r?\n/),
    [partial.trim(), carried]);
  await runState(second.id, 'review').waitFor({ state: 'visible' });
  await review(second.id, 'final.txt');
  await pickEnum(card(second.id).locator('[data-project-task-attempts]'), original.id);
  await review(second.id, 'partial.txt');
  await pickEnum(card(second.id).locator('[data-project-task-attempts]'), followup.id);
  await accept(second.id);
  const final = await readTasks();
  assert.equal(final[first.id].status, 'done');
  assert.equal(final[second.id].status, 'done');
  await card(second.id).locator('[data-project-task-open-chat]').click();
  await page.waitForURL(url => url.pathname === `/chat/${followup.sessionId}`);
  assert.deepEqual(await fs.readdir(workspace), ['.git', 'README.md']);
  console.log('PASS: Codex received the prior reply and reused its exact artifact. Both final results and attempt history passed review.');
  console.log(`Fixture: ${fixture}`);
} catch (error) {
  console.error(error);
  if (page) log += `\n[Page] ${page.url()}\n${await page.locator('body').innerText({ timeout: 1000 }).catch(() => '')}`;
  await fs.writeFile(path.join(fixture, 'server.log'), log).catch(() => {});
  console.error(`Fixture and server log: ${fixture}`);
  process.exitCode = 1;
} finally {
  await browser?.close();
  if (server.exitCode === null) server.kill();
}
