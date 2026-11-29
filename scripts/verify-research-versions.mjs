import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';

process.env.CLAB_DATA_DIR = await mkdtemp(join(tmpdir(), 'clab-version-test-'));
const { default: db, createSession, getSession, updateSession } = await import('../server/db.ts');
const { getResearchTeamProfile, registerResearchTeamRoutes } = await import('../server/research-team.ts');
const { restoreResearchAssignmentDefaults, clearResearchAssignmentDefaults, getBookAssignmentDefaults, replaceBookAssignmentDefaults } = await import('../server/group-assignments.ts');
const app = express();
app.use(express.json());
registerResearchTeamRoutes(app);
const server = await new Promise(resolve => {
  const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
});
const models = { codex: 'gpt-test', gemini: 'gemini-test' };
const A = { plan: 'codex', search: 'gemini', review: 'codex', report: 'gemini' };
const B = { ...A, review: 'gemini' };
const now = new Date().toISOString();
for (const id of ['source', 'target', 'single', 'book-peer']) {
  createSession({ id, title: id, model: '', kind: 'group', agent_id: null, sdk_session_id: null,
    agent_ids: JSON.stringify(id === 'single' ? ['codex'] : ['codex', 'gemini']),
    cwd: id + '-folder', orchestration: 'research', created_at: now, updated_at: now });
  updateSession(id, { group_memory: id + '-memory' });
}
// Represents a completed batch saved by earlier Clab versions.
const batch = { id: 'fixture-batch', createdAt: Date.now(), config: { models, variants: { A, B } },
  criteria: 'source-private-criteria', tasks: ['source-private-task'], status: 'complete',
  cells: ['A', 'B'].map(variant => ({ taskIndex: 0, variant, status: 'complete', report: 'source-private-report', elapsedMs: 22, tokens: 12 })) };
db.prepare('INSERT INTO research_batches VALUES (?, ?, ?, ?, ?)').run(batch.id, 'source', batch.createdAt, 'complete', JSON.stringify(batch));
async function api(id, suffix = '', body, expected = 200) {
  const url = `http://127.0.0.1:${server.address().port}/api/research/${id}/team${suffix}`;
  const response = await fetch(url, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const text = await response.text();
  assert.equal(response.status, expected, text);
  return expected === 200 ? JSON.parse(text) : null;
}
try {
  const publish = '/batches/fixture-batch/publish';
  const args = { name: '文献复核', variant: 'A' };
  await api('source', publish, args, 409);
  for (const variant of ['A', 'B']) {
    await api('source', '/batches/fixture-batch/assess', { taskIndex: 0, variant, assessment: variant === 'A' ? 'pass' : 'fail' });
  }
  await api('target', publish, args, 404);
  await api('source', publish, { ...args, variant: 'B' }, 409);
  const published = await api('source', publish, args);
  const version = published.team.versions[0];
  assert.deepEqual(version.profile, { models, roles: A });
  assert.deepEqual([version.passed, version.tasks, version.tokens, version.elapsedMs], [1, 1, 12, 22]);
  assert.equal(published.team.profile, null);
  assert.equal((await api('source', publish, args)).team.versions.length, 1);
  await api('source', '/batches/fixture-batch/assess', { taskIndex: 0, variant: 'A', assessment: 'fail' }, 409);
  const target = await api('target');
  assert.deepEqual(target.versions, [version]);
  assert.equal(target.batches.length, 0);
  assert.doesNotMatch(JSON.stringify(target), /source-private|source-memory|source-folder/);
  const apply = '/versions/' + version.id + '/apply';
  await api('single', apply, {}, 409);
  const oldProfile = { models, roles: B };
  db.prepare('INSERT INTO research_teams(session_id, profile) VALUES (?, ?)').run('target', JSON.stringify(oldProfile));
  restoreResearchAssignmentDefaults('target', { search: 'codex' });
  const adopted = await api('target', apply, {});
  assert.equal(getResearchTeamProfile('target').versionId, version.id);
  assert.equal((await api('target', apply, {})).rollbackId, adopted.rollbackId);
  assert.equal(getSession('target').group_memory, 'target-memory');
  assert.equal(getSession('target').cwd, 'target-folder');
  assert.equal(getResearchTeamProfile('source'), undefined);
  const reverted = await api('target', '/versions/rollback', { rollbackId: adopted.rollbackId });
  assert.deepEqual(reverted.profile, oldProfile);
  assert.deepEqual(clearResearchAssignmentDefaults('target'), { search: 'codex' });
  await api('target', '/versions/rollback', { rollbackId: adopted.rollbackId }, 409);

  // Completed, immutable chapter records use the same schema as the chapter runner.
  const bookA = { gpt: 'codex', zcode: 'gemini', polish: 'gemini', figure: 'codex', review: 'codex' };
  const bookB = { ...bookA, figure: 'gemini' };
  function stageBook(id, group, chapterId, inputHash, owners, totalTokens = 30) {
    const run = { id, title: 'private chapter ' + chapterId, chapterId, inputHash, owners, elapsedMs: 5432,
      totalTokens, completedAt: now, result: 'private book text ' + id, figureSvg: '<svg/>', imageSources: 'private sources' };
    db.prepare('INSERT INTO research_book_completed VALUES (?, ?, ?, ?)').run(id, group, now, JSON.stringify(run));
  }
  stageBook('a1', 'source', 'ch01', 'book input 1', bookA);
  stageBook('a2', 'source', 'ch02', 'book input 2', bookA, null);
  stageBook('b1', 'book-peer', 'ch01', 'book input 1', bookB);
  stageBook('b2', 'book-peer', 'ch02', 'book input 2', bookB);
  stageBook('b3', 'book-peer', 'ch01', 'different input', bookB);
  stageBook('b4', 'book-peer', 'ch01', 'book input 1', bookA);
  stageBook('b5', 'book-peer', 'ch02', 'book input 2', { ...bookB, review: 'gemini' });
  const peers = '/book-comparisons/book-peer';
  const comparison = await api('source', peers);
  assert.equal(comparison.pairs.length, 3);
  assert.doesNotMatch(JSON.stringify(comparison), /private book text|private sources/);
  assert.match((await api('source', peers + '?a=a1&b=b1')).B.result, /private book text b1/);
  await api('source', peers + '?a=a1&b=b3', undefined, 404);
  const evaluation = { name: '书稿示意图校核', criteria: 'private acceptance', winner: 'A',
    rows: [{ a: 'a1', b: 'b1', A: 'pass', B: 'fail' }, { a: 'a2', b: 'b2', A: 'pass', B: 'pass' }] };
  const bookPublish = peers + '/publish';
  for (const wrong of ['b3', 'b4']) await api('source', bookPublish, { ...evaluation, rows: [{ ...evaluation.rows[0], b: wrong }] }, 409);
  await api('source', bookPublish, { ...evaluation, rows: [evaluation.rows[0], { ...evaluation.rows[1], b: 'b5' }] }, 409);
  await api('source', bookPublish, { ...evaluation, rows: [evaluation.rows[0], evaluation.rows[0]] }, 409);
  await api('source', bookPublish, { ...evaluation, rows: [{ ...evaluation.rows[0], B: undefined }] }, 400);
  await api('source', bookPublish, { ...evaluation, rows: [{ ...evaluation.rows[0], A: 'fail' }] }, 409);
  const { id: bookVersion } = await api('source', bookPublish, evaluation);
  assert.deepEqual(await api('source', bookPublish, evaluation), { id: bookVersion });
  const library = await api('target');
  assert.deepEqual(library.versions, [version]);
  assert.equal(library.bookVersions.length, 1);
  const bv = library.bookVersions[0];
  assert.deepEqual([bv.id, bv.kind, bv.owners, bv.tasks, bv.passed, bv.elapsedMs, bv.tokens, bv.usageIncomplete],
    [bookVersion, 'book', bookA, 2, 2, 10864, 30, true]);
  assert.doesNotMatch(JSON.stringify(bv), /private|book input|folder|memory|a1|b2/);
  const bookApply = '/versions/' + bookVersion + '/apply';
  await api('single', bookApply, {}, 409);
  restoreResearchAssignmentDefaults('target', { search: 'gemini' });
  replaceBookAssignmentDefaults('target', { bookAudit: 'gemini' });
  db.prepare('INSERT INTO group_assignments(session_id,scope,role,agent) VALUES (?,?,?,?)').run('target', 'once', 'bookFigure', 'gemini');
  const appliedBook = await api('target', bookApply, {});
  assert.deepEqual(getBookAssignmentDefaults('target'), { bookAudit: 'codex', bookCheck: 'gemini', bookPolish: 'gemini', bookFigure: 'codex', bookReview: 'codex' });
  assert.equal((await api('target', bookApply, {})).bookRollbackId, appliedBook.bookRollbackId);
  assert.deepEqual(appliedBook.profile, oldProfile);
  const undo = { kind: 'book', rollbackId: appliedBook.bookRollbackId };
  await api('target', '/versions/rollback', undo);
  assert.deepEqual(getBookAssignmentDefaults('target'), { bookAudit: 'gemini' });
  assert.deepEqual(clearResearchAssignmentDefaults('target'), { search: 'gemini' });
  assert.equal(db.prepare("SELECT agent FROM group_assignments WHERE session_id='target' AND scope='once'").get().agent, 'gemini');
  assert.equal(getSession('target').cwd, 'target-folder');
  assert.equal(getSession('target').group_memory, 'target-memory');
  await api('target', bookApply, {});
  await api('target', '/versions/rollback', undo, 409);
  db.prepare('DELETE FROM sessions WHERE id = ?').run('source');
  assert.deepEqual((await api('target')).versions, [version]);
  assert.deepEqual((await api('target')).bookVersions, [bv]);
  console.log('Verified research and book versions, matched inputs, same-batch role consistency, human assessments, measured totals, confidentiality, idempotency, and independent per-group rollback.');
} finally {
  server.closeAllConnections();
  server.close();
  db.close();
}
