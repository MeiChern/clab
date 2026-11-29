import { createHash } from 'node:crypto';
import type { Express } from 'express';
import db, { getSession } from './db.js';
import { getCompletedBookRuns, type CompletedBookRun } from './research-book.js';
import { getBookAssignmentDefaults, replaceBookAssignmentDefaults } from './group-assignments.js';
import { BOOK_ROLE_KEYS, type BookStage, type BookStageOwners } from '../shared/research-book.js';
import type { BookAssessment, BookCandidate, BookTeamVersion } from '../shared/research-book-comparison.js';
import { conversationAgentLabel } from '../shared/conversation-agent.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS research_book_comparisons (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, record TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS research_book_version_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    version_id INTEGER NOT NULL, previous TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS book_history_by_session ON research_book_version_history(session_id, id DESC);
`);

export function bookHistory(id: string) {
  return db.prepare('SELECT id, previous, version_id FROM research_book_version_history WHERE session_id = ? ORDER BY id DESC LIMIT 1').get(id) as
    { id: number; previous: string; version_id: number } | undefined;
}

export function applyBookVersion(id: string, version: BookTeamVersion): string | undefined {
  const members = JSON.parse(getSession(id)!.agent_ids || '[]') as string[];
  const missing = [...new Set(Object.values(version.owners))].filter(agent => !members.includes(agent));
  if (missing.length) return '请先在群设置中添加 ' + missing.map(conversationAgentLabel).join('、') + '。';
  const previous = getBookAssignmentDefaults(id);
  const next = Object.fromEntries(Object.entries(version.owners).map(([stage, agent]) => [BOOK_ROLE_KEYS[stage as BookStage], agent]));
  if (version.id === bookHistory(id)?.version_id && Object.keys(next).length === Object.keys(previous).length &&
    Object.entries(next).every(([role, agent]) => previous[role] === agent)) return;
  db.exec('BEGIN');
  try {
    db.prepare('INSERT INTO research_book_version_history(session_id, version_id, previous) VALUES (?,?,?)')
      .run(id, version.id, JSON.stringify(previous));
    replaceBookAssignmentDefaults(id, next);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

export function rollbackBookVersion(id: string, rollbackId: unknown): boolean {
  const history = bookHistory(id);
  if (!history || history.id !== rollbackId) return false;
  db.exec('BEGIN');
  try {
    replaceBookAssignmentDefaults(id, JSON.parse(history.previous));
    db.prepare('DELETE FROM research_book_version_history WHERE session_id = ? AND id = ?').run(id, history.id);
    db.exec('COMMIT');
    return true;
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

const ownersKey = (owners: BookStageOwners) => JSON.stringify(
  (Object.keys(BOOK_ROLE_KEYS) as BookStage[]).map(stage => owners[stage] ?? null));

function comparable(a: CompletedBookRun, b: CompletedBookRun) {
  return a.chapterId === b.chapterId && a.inputHash === b.inputHash && ownersKey(a.owners) !== ownersKey(b.owners);
}

function summary(run: CompletedBookRun): BookCandidate {
  const { id, chapterId, title, inputHash, owners, elapsedMs, totalTokens, completedAt } = run;
  return { id, chapterId, title, inputHash, owners, elapsedMs, totalTokens, completedAt };
}

function latest(runs: CompletedBookRun[]) {
  const unique = new Map<string, CompletedBookRun>();
  for (const run of runs) {
    const key = JSON.stringify([run.chapterId, run.inputHash, ownersKey(run.owners)]);
    if (!unique.has(key) || unique.get(key)!.completedAt < run.completedAt) unique.set(key, run);
  }
  return [...unique.values()];
}

function getPair(sessions: { A: CompletedBookRun[]; B: CompletedBookRun[] }, a: unknown, b: unknown) {
  const A = sessions.A.find(run => run.id === a);
  const B = sessions.B.find(run => run.id === b);
  return A && B && comparable(A, B) ? { A, B } : null;
}

export function registerBookComparison(app: Express, base: string) {
  const path = base + '/book-comparisons';
  app.get(path, (req, res) => {
    const groups = db.prepare(`SELECT id, title FROM sessions WHERE kind='group' AND orchestration='research'
      AND id <> ? ORDER BY updated_at DESC`).all(req.params.sessionId);
    res.json({ groups });
  });
  const peerPath = path + '/:peerId';
  app.use(peerPath, (req, res, next) => {
    const peer = getSession(req.params.peerId);
    if (peer?.kind !== 'group' || peer.orchestration !== 'research' || peer.id === req.params.sessionId) return res.sendStatus(404);
    next();
  });
  app.get(peerPath, (req, res) => {
    const A = getCompletedBookRuns(req.params.sessionId);
    const B = getCompletedBookRuns(req.params.peerId);
    if (req.query.a || req.query.b) {
      const pair = getPair({ A, B }, req.query.a, req.query.b);
      if (!pair) return res.status(404).json({ error: '这两份结果不能对照。' });
      const artifacts = ({ result, figureSvg, imageSources }: CompletedBookRun) => ({ result, figureSvg, imageSources });
      return res.json({ A: artifacts(pair.A), B: artifacts(pair.B) });
    }
    const second = latest(B);
    const pairs = latest(A).flatMap(a => second.filter(b => comparable(a, b)).map(b => ({ A: summary(a), B: summary(b) })));
    res.json({ pairs });
  });

  app.post(peerPath + '/publish', (req, res) => {
    const { sessionId, peerId } = req.params;
    const { rows, winner, name, criteria } = req.body ?? {};
    if (!Array.isArray(rows) || rows.length === 0 || rows.length > 99 || !['A', 'B'].includes(winner) ||
      typeof name !== 'string' || !name.trim() || name.trim().length > 60 ||
      typeof criteria !== 'string' || !criteria.trim() || criteria.length > 2000) {
      return res.status(400).json({ error: '请选择章节、采用组合，并填写验收标准和版本名。' });
    }
    const runs = { A: getCompletedBookRuns(sessionId), B: getCompletedBookRuns(peerId) };
    const assessments: Required<BookAssessment>[] = [];
    const chapters = new Set<string>();
    const chosen: CompletedBookRun[] = [];
    let configuration: string | undefined;
    for (const row of rows) {
      if (!row || !['pass', 'fail'].includes(row.A) || !['pass', 'fail'].includes(row.B)) {
        return res.status(400).json({ error: '请逐章验收 A、B 两份产物。' });
      }
      const pair = getPair(runs, row.a, row.b);
      if (!pair || chapters.has(pair.A.chapterId)) return res.status(409).json({ error: '请选择同一输入的两份完成稿，每章限选一对。' });
      const key = JSON.stringify([ownersKey(pair.A.owners), ownersKey(pair.B.owners)]);
      if (configuration && configuration !== key) return res.status(409).json({ error: '同批各章须使用相同的 A、B 分工。' });
      configuration = key;
      chapters.add(pair.A.chapterId);
      assessments.push({ a: row.a, b: row.b, A: row.A, B: row.B });
      chosen.push(pair[winner as 'A' | 'B']);
    }
    const passed = assessments.filter(item => item[winner as 'A' | 'B'] === 'pass').length;
    if (!passed) return res.status(409).json({ error: '所选书稿组合至少要有一章达标。' });
    assessments.sort((a, b) => a.a.localeCompare(b.a));
    const comparison = 'book-' + createHash('sha256').update(JSON.stringify([sessionId, peerId,
      assessments, winner, criteria.trim(), name.trim()])).digest('hex');
    const totals = chosen.flatMap(run => run.totalTokens === null ? [] : [run.totalTokens]);
    const snapshot: Omit<BookTeamVersion, 'id'> = {
      kind: 'book', name: name.trim(), owners: chosen[0].owners, passed, tasks: chosen.length,
      elapsedMs: chosen.reduce((sum, run) => sum + run.elapsedMs, 0),
      tokens: totals.length ? totals.reduce((sum, count) => sum + count, 0) : undefined,
      usageIncomplete: totals.length !== chosen.length,
    };
    db.exec('BEGIN');
    try {
      db.prepare('INSERT OR IGNORE INTO research_book_comparisons(id,session_id,record) VALUES (?,?,?)')
        .run(comparison, sessionId, JSON.stringify({ peerId, criteria: criteria.trim(), winner, assessments }));
      db.prepare('INSERT OR IGNORE INTO research_team_versions(batch_id,variant,snapshot) VALUES (?,?,?)')
        .run(comparison, winner, JSON.stringify(snapshot));
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    const published = db.prepare('SELECT id FROM research_team_versions WHERE batch_id = ? AND variant = ?').get(comparison, winner);
    res.json(published);
  });
}
