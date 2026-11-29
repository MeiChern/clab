import type { Express } from 'express';
import db, { getSession, type DbMessage } from './db.js';
import { captureTurnWorkspace, readTurnChange, revertTurnChange, setTurnReviewMark, turnChangeEditorTarget, turnFiles, turnWorkspaceForMessage } from './turn-files.js';
import { readFormulaEvidence } from '../shared/formula-review.js';
import { sumTurnUsage, usageValue, type GroupTurnUsage, type TurnUsageEntry } from '../shared/turn-usage.js';
import type { TurnProviderReceipt } from '../shared/turn-provider-receipt.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS turn_usage (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    round_id TEXT NOT NULL,
    prompt_id TEXT,
    message_id TEXT,
    agent_id TEXT NOT NULL,
    model TEXT,
    status TEXT NOT NULL,
    started INTEGER NOT NULL,
    ended INTEGER,
    duration_ms REAL,
    tokens INTEGER,
    provider_receipt TEXT
  );
  CREATE INDEX IF NOT EXISTS turn_usage_session ON turn_usage(session_id, round_id, started);
  CREATE TABLE IF NOT EXISTS group_turn_timing (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    started INTEGER NOT NULL,
    ended INTEGER,
    status TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS group_turn_timing_session ON group_turn_timing(session_id);
`);

if (!db.prepare('PRAGMA table_info(turn_usage)').all().some(column => column.name === 'provider_receipt')) {
  db.exec('ALTER TABLE turn_usage ADD COLUMN provider_receipt TEXT');
}

function parseProviderReceipt(raw: string | null): TurnProviderReceipt | undefined {
  if (raw === null) return;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
  } catch { return undefined; }
}

export function messageProviderReceipts(sessionId: string) {
  const rows = db.prepare(`SELECT message_id, provider_receipt FROM turn_usage
    WHERE session_id=? AND message_id IS NOT NULL AND provider_receipt IS NOT NULL`).all(sessionId) as
      { message_id: string; provider_receipt: string }[];
  return new Map(rows.map(r => [r.message_id, parseProviderReceipt(r.provider_receipt)]));
}

type Usage = { durationMs?: number; tokens?: number };
type Row = TurnUsageEntry & {
  id: string; roundId: string; promptId?: string; messageId?: string; agentId: string; model?: string;
  providerReceipt?: TurnProviderReceipt;
};
type RoundTiming = { id: string; started: number; ended: number | null; status: string };
type UsageMessage = Pick<DbMessage, 'id' | 'role' | 'created_at' | 'author_agent_id' | 'model' | 'duration_ms' | 'tokens'> & {
  content?: string;
};

export function startGroupTurnTiming(sessionId: string, roundId: string, started: number) {
  try {
    db.prepare("INSERT INTO group_turn_timing (id, session_id, started, status) VALUES (?, ?, ?, 'running')")
      .run(roundId, sessionId, started);
  } catch { /* Usage history must not interrupt a run. */ }
}

export function finishGroupTurnTiming(roundId: string) {
  try {
    db.prepare("UPDATE group_turn_timing SET ended=?, status='complete' WHERE id=? AND status='running'")
      .run(Date.now(), roundId);
  } catch { /* Usage history must not interrupt a run. */ }
}

export function startTurnUsage(input: {
  id: string; sessionId: string; roundId: string; promptId?: string; messageId?: string; agentId: string; model?: string;
}) {
  const { id, sessionId, roundId, promptId, messageId, agentId, model } = input;
  try {
    db.prepare(`INSERT INTO turn_usage (id, session_id, round_id, prompt_id, message_id, agent_id, model, status, started)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?) ON CONFLICT(id) DO NOTHING`)
      .run(id, sessionId, roundId, promptId ?? null, messageId ?? null, agentId, model ?? null, Date.now());
  } catch { /* Usage history must not interrupt a run. */ }
}

export function finishTurnUsage(id: string, status: string, usage?: Usage, receipt?: TurnProviderReceipt) {
  try {
    db.prepare('UPDATE turn_usage SET status=?, ended=?, duration_ms=?, tokens=?, provider_receipt=? WHERE id=? AND ended IS NULL')
      .run(status, Date.now(), usageValue(usage?.durationMs), usageValue(usage?.tokens), receipt ? JSON.stringify(receipt) : null, id);
  } catch { /* Usage history must not interrupt a run. */ }
}

export function reconcileTurnUsage() {
  db.exec("UPDATE turn_usage SET status='interrupted' WHERE status='running';" +
    "UPDATE group_turn_timing SET status='interrupted' WHERE status='running';");
}

function roundsFor(sessionId: string, messages: UsageMessage[], group = false) {
  const storedRows = db.prepare(`SELECT id, round_id AS roundId, prompt_id AS promptId, message_id AS messageId,
    agent_id AS agentId, model, status, started, ended, duration_ms AS durationMs, tokens, provider_receipt
    FROM turn_usage WHERE session_id=? ORDER BY started, rowid`).all(sessionId) as unknown as (Row & { provider_receipt: string | null })[];
  const records: Row[] = storedRows.map(({ provider_receipt, ...row }) => ({ ...row, providerReceipt: parseProviderReceipt(provider_receipt) }));
  const stored = new Set(records.map(record => record.messageId));
  let promptId: string | undefined;
  for (const message of messages) {
    if (message.role === 'user') promptId = message.id;
    if (message.role !== 'assistant' || stored.has(message.id) || !message.author_agent_id) continue;
    records.push({
      id: message.id, messageId: message.id, roundId: promptId ?? message.id, promptId, agentId: message.author_agent_id,
      model: message.model ?? undefined, status: 'history', ended: Date.parse(message.created_at),
      durationMs: message.duration_ms, tokens: message.tokens,
    });
  }
  const titles = new Map(messages.filter(message => message.role === 'user').map(message =>
    [message.id, message.content?.trim().replace(/\s+/g, ' ').slice(0, 110)]));
  const timestamps = new Map(messages.filter(message => message.role === 'user')
    .map(message => [message.id, Date.parse(message.created_at)]));
  const timings = new Map(group ? (db.prepare('SELECT id, started, ended, status FROM group_turn_timing WHERE session_id=?')
    .all(sessionId) as unknown as RoundTiming[]).map(row => [row.id, row]) : []);
  const grouped = new Map<string, Row[]>();
  for (const record of records) {
    const list = grouped.get(record.roundId) ?? [];
    list.push(record);
    grouped.set(record.roundId, list);
  }
  return [...grouped].map(([id, entries]) => {
    const timing = timings.get(id);
    const promptId = entries.find(row => row.promptId)?.promptId;
    const promptTime = promptId ? usageValue(timestamps.get(promptId)) : null;
    const firstCall = Math.min(...entries.map(row => row.started ?? row.ended ?? Date.now()));
    const at = timing?.started ?? (group ? promptTime : null) ?? firstCall;
    const running = timing?.status === 'running' || entries.some(row => row.status === 'running');
    const ends = entries.flatMap(row => row.ended == null ? [] : [row.ended]);
    const hasStart = group && promptTime !== null || entries.every(row => row.started != null);
    const elapsedMs = timing?.ended != null ? usageValue(timing.ended - timing.started)
      : !timing && !running && hasStart && ends.length === entries.length ? usageValue(Math.max(...ends) - at) : null;
    return {
      id, at, elapsedMs: elapsedMs ?? undefined, title: titles.get(promptId ?? ''), entries, promptId, running,
      approximate: group && !timing && elapsedMs !== null,
      history: entries.some(row => row.status === 'history'),
    };
  }).sort((a, b) => b.at - a.at);
}

function groupTurnUsage(sessionId: string): GroupTurnUsage[] {
  const messages = db.prepare(`SELECT id, role, created_at, author_agent_id, model, duration_ms, tokens
    FROM messages WHERE session_id=? ORDER BY created_at, rowid`).all(sessionId) as unknown as UsageMessage[];
  return roundsFor(sessionId, messages, true).map(round => {
    const messageIds = round.entries.flatMap(row => row.messageId ? [row.messageId] : []);
    const byAgent = new Map<string, Row[]>();
    for (const entry of round.entries) {
      const calls = byAgent.get(entry.agentId) ?? [];
      calls.push(entry);
      byAgent.set(entry.agentId, calls);
    }
    return {
      id: round.id, promptId: round.promptId, messageIds, elapsedMs: round.elapsedMs ?? null,
      running: round.running, history: round.history, approximate: round.approximate,
      totals: sumTurnUsage(round.entries), agents: [...byAgent].map(([agentId, calls]) => ({ agentId, ...sumTurnUsage(calls) })),
    };
  });
}

export function getReviewableMessageIds(sessionId: string): string[] {
  const rows = db.prepare(`SELECT DISTINCT usage.message_id AS id
    FROM turn_usage AS usage JOIN messages ON messages.id=usage.message_id AND messages.session_id=usage.session_id
    WHERE usage.session_id=? AND usage.message_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM turn_file_changes WHERE session_id=usage.session_id AND round_id=usage.round_id
    )`).all(sessionId) as { id: string }[];
  return rows.map(row => row.id);
}

export function registerTurnRecordRoutes(app: Express) {
  const base = '/api/sessions/:sessionId/turn-records';
  app.get(base + '/usage', (req, res) => {
    const session = getSession(req.params.sessionId);
    if (session?.kind !== 'group') return res.sendStatus(404);
    res.set('Cache-Control', 'no-store').json({ rounds: groupTurnUsage(session.id) });
  });
  app.get(base, (req, res) => {
    const sessionId = req.params.sessionId;
    const session = getSession(sessionId);
    if (!session) return res.sendStatus(404);
    const messages = db.prepare(`SELECT id, role, created_at, author_agent_id, model, duration_ms, tokens,
      CASE WHEN role='user' THEN substr(content, 1, 512) END AS content
      FROM messages WHERE session_id=? ORDER BY created_at, rowid`).all(sessionId) as unknown as UsageMessage[];
    const rounds = roundsFor(sessionId, messages, session.kind === 'group');
    const messageId = typeof req.query.messageId === 'string' ? req.query.messageId : undefined;
    const roundId = typeof req.query.roundId === 'string' ? req.query.roundId : undefined;
    const round = roundId !== undefined ? rounds.find(entry => entry.id === roundId) :
      messageId !== undefined ? rounds.find(entry => entry.entries.some(row => row.messageId === messageId)) : rounds[0];
    const files = round && turnFiles(sessionId, round.id);
    const roundMessageIds = new Set(round?.entries.map(entry => entry.messageId));
    const changedPaths = new Set(files?.changes.map(change => change.path));
    const readAssistant = db.prepare("SELECT content FROM messages WHERE id=? AND session_id=? AND role='assistant'");
    const formulaEvidence = messageId !== undefined && changedPaths.size > 0 ? messages
      .filter(message => message.role === 'assistant' && roundMessageIds.has(message.id))
      .flatMap(message => readFormulaEvidence((readAssistant.get(message.id, sessionId) as { content: string } | undefined)?.content ?? ''))
      .filter(entry => changedPaths.has(entry.path)).slice(0, 24) : [];
    res.set('Cache-Control', 'no-store').json({
      rounds: rounds.slice(0, 40).map(({ id, title, at }) => ({ id, title, at })),
      round: round && { ...round, files, formulaEvidence },
    });
  });
  app.get(base + '/files/:id', (req, res) => {
    const file = readTurnChange(req.params.sessionId, req.params.id);
    if (!file) return res.sendStatus(404);
    res.set('Cache-Control', 'no-store').json(file);
  });
  app.get(base + '/review-version', async (req, res) => {
    const { sessionId } = req.params;
    const messageId = req.query.messageId;
    if (typeof messageId !== 'string' || !getSession(sessionId)) return res.sendStatus(404);
    const workspace = turnWorkspaceForMessage(sessionId, messageId);
    const anyVersion = db.prepare(`SELECT 1 FROM verifications WHERE session_id=? AND message_id=?
      AND workspace_version IS NOT NULL AND workspace_version <> 'unstable' LIMIT 1`).get(sessionId, messageId);
    const current = workspace && anyVersion ? (await captureTurnWorkspace(workspace.root))?.version ?? null : null;
    res.set('Cache-Control', 'no-store').json({ snapshot: workspace?.version ?? null, current });
  });
  app.post(base + '/files/:id/review-mark', (req, res) => {
    const { key, reviewed } = req.body ?? {};
    if (typeof key !== 'string' || !/^\d{1,7}:\d{1,7}$/.test(key) || typeof reviewed !== 'boolean') return res.sendStatus(400);
    if (!setTurnReviewMark(req.params.sessionId, req.params.id, key, reviewed)) return res.sendStatus(404);
    res.sendStatus(204);
  });
  app.get(base + '/files/:id/editor', (req, res) => {
    const { side } = req.query;
    const line = Number(req.query.line);
    if ((side !== 'before' && side !== 'after') || !Number.isSafeInteger(line) || line < 1) return res.sendStatus(400);
    const target = turnChangeEditorTarget(req.params.sessionId, req.params.id, side, line);
    if (!target) return res.sendStatus(404);
    res.set('Cache-Control', 'no-store').json(target);
  });
  app.post(base + '/files/:id/revert', (req, res) => {
    const { key, confirmation } = req.body ?? {};
    if (key !== undefined && (typeof key !== 'string' || !/^\d{1,7}:\d{1,7}$/.test(key))) return res.sendStatus(400);
    const expected = key === undefined ? req.params.id : `${req.params.id}:${key}`;
    if (confirmation !== expected) return res.status(400).json({ error: '请确认要撤回的改动。' });
    try {
      revertTurnChange(req.params.sessionId, req.params.id, key);
      res.json({ ok: true });
    } catch (error) {
      res.status(409).json({ error: (error as Error).message });
    }
  });
}
