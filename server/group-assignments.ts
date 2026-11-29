import { randomUUID } from 'node:crypto';
import db, { createMessage, type DbSession } from './db.js';
import { assignmentLabels, parseGroupAssignment } from './group-assignment-text.js';
import { conversationAgentLabel } from '../shared/conversation-agent.js';
import { BOOK_ROLE_KEYS, bookStageOwners, type BookStage } from '../shared/research-book.js';
import type { ResearchAssignmentProposal, AssignmentDecision } from '../shared/research-assignment-proposal.js';

type Owners = Record<string, string>;
type Scope = 'default' | 'once';
type Change = { key: string; before: string | null; after: string };
type Pending = { id: string; changes: Change[] };
export type LiveAssignment = (owners: Owners) => string | undefined;
export class AssignmentConflict extends Error {}

db.exec(`
  CREATE TABLE IF NOT EXISTS group_assignments (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    scope TEXT NOT NULL, role TEXT NOT NULL, agent TEXT NOT NULL,
    PRIMARY KEY (session_id, scope, role)
  );
  CREATE TABLE IF NOT EXISTS group_assignment_proposals (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    id TEXT NOT NULL, changes TEXT NOT NULL
  );
`);

function membersOf(session: DbSession): string[] {
  try { const value = JSON.parse(session.agent_ids ?? '[]'); return Array.isArray(value) ? value : []; }
  catch { return []; }
}

function ownersFor(id: string, scope: Scope, book: boolean): Owners {
  const rows = db.prepare('SELECT role, agent FROM group_assignments WHERE session_id = ? AND scope = ? AND (role LIKE \'book%\') = ?')
    .all(id, scope, Number(book)) as {role: string; agent: string}[];
  return Object.fromEntries(rows.map(row => [row.role, row.agent]));
}

function removeOwners(id: string, scope: Scope, book: boolean) {
  db.prepare('DELETE FROM group_assignments WHERE session_id = ? AND scope = ? AND (role LIKE \'book%\') = ?')
    .run(id, scope, Number(book));
}

function setOwners(id: string, scope: Scope, owners: Owners) {
  const upsert = db.prepare(`INSERT INTO group_assignments(session_id, scope, role, agent) VALUES (?, ?, ?, ?)
    ON CONFLICT(session_id, scope, role) DO UPDATE SET agent = excluded.agent`);
  for (const [role, agent] of Object.entries(owners)) upsert.run(id, scope, role, agent);
}

export function clearResearchAssignmentDefaults(id: string): Owners {
  const previous = ownersFor(id, 'default', false);
  removeOwners(id, 'default', false);
  return previous;
}

export function restoreResearchAssignmentDefaults(id: string, previous: Owners) {
  removeOwners(id, 'default', false);
  setOwners(id, 'default', previous);
}

export const getBookAssignmentDefaults = (id: string) => ownersFor(id, 'default', true);

export function replaceBookAssignmentDefaults(id: string, owners: Owners) {
  removeOwners(id, 'default', true);
  setOwners(id, 'default', owners);
}

function effectiveOwners(id: string, book: boolean) {
  return { ...ownersFor(id, 'default', book), ...ownersFor(id, 'once', book) };
}

export const getBookAssignments = (session: DbSession) => effectiveOwners(session.id, true);

function takeOwners(id: string, book: boolean) {
  const owners = effectiveOwners(id, book);
  removeOwners(id, 'once', book);
  return owners;
}

// Call within the transaction that saves the new task's snapshot.
export const takeBookAssignments = (session: DbSession) => takeOwners(session.id, true);
export const takeResearchAssignments = (id: string) => takeOwners(id, false);

function currentDefaults(session: DbSession): Owners {
  const team = db.prepare('SELECT profile FROM research_teams WHERE session_id = ?').get(session.id) as
    { profile: string | null } | undefined;
  const book = bookStageOwners(membersOf(session), ownersFor(session.id, 'default', true));
  return { ...(team?.profile ? JSON.parse(team.profile).roles : {}), ...ownersFor(session.id, 'default', false),
    ...Object.fromEntries(Object.entries(book).map(([stage, agent]) => [BOOK_ROLE_KEYS[stage as BookStage], agent])) };
}

function pending(id: string): Pending | null {
  const row = db.prepare('SELECT id, changes FROM group_assignment_proposals WHERE session_id = ?').get(id) as
    {id: string; changes: string} | undefined;
  return row ? { id: row.id, changes: JSON.parse(row.changes) } : null;
}

export function assignmentProposal(id: string): ResearchAssignmentProposal | null {
  const proposal = pending(id);
  return proposal && { id: proposal.id, changes: proposal.changes.map(change => ({
    label: assignmentLabels[change.key], before: change.before && conversationAgentLabel(change.before),
    after: conversationAgentLabel(change.after),
  })) };
}

export function assignmentState(id: string) {
  const rows = db.prepare('SELECT scope, role AS key, agent FROM group_assignments WHERE session_id=? ORDER BY scope, role')
    .all(id) as { scope: Scope; key: string; agent: string }[];
  return { proposal: assignmentProposal(id), bindings: rows.map(row => ({ ...row,
    label: assignmentLabels[row.key], name: conversationAgentLabel(row.agent) })) };
}

export function removeAssignment(id: string, key: string, scope: Scope, agent: string) {
  return !!db.prepare('DELETE FROM group_assignments WHERE session_id=? AND role=? AND scope=? AND agent=?')
    .run(id, key, scope, agent).changes;
}

function decide(session: DbSession, proposalId: string, decision: AssignmentDecision) {
  const proposal = pending(session.id);
  if (!proposal || proposal.id !== proposalId) throw new AssignmentConflict('这条分工提案已更新，请查看最新提案。');
  if (decision === 'accept') {
    const defaults = currentDefaults(session);
    const members = membersOf(session);
    for (const { key, before, after } of proposal.changes) {
      if (!members.includes(after) || (defaults[key] ?? null) !== before) {
        throw new AssignmentConflict('成员或原分工已变化，请取消这条提案，重新发送分工。');
      }
    }
    setOwners(session.id, 'default', Object.fromEntries(proposal.changes.map(change => [change.key, change.after])));
  }
  db.prepare('DELETE FROM group_assignment_proposals WHERE session_id = ?').run(session.id);
  return decision === 'accept' ? '已设为本群默认分工，从下一项新任务生效。' : '已取消分工变更。';
}

function record(id: string, text: string, reply: string) {
  const created_at = new Date().toISOString();
  const userMessageId = 'group-assignment-' + randomUUID(), replyId = 'group-assignment-' + randomUUID();
  const common = { session_id: id, created_at, model: null, author_agent_id: null, tool_calls: null };
  createMessage({ ...common, id: userMessageId, role: 'user', content: text });
  createMessage({ ...common, id: replyId, role: 'assistant', content: reply,
    blocks: JSON.stringify([{ id: replyId, type: 'note', level: 'info', text: reply, speaker: 'clab' }]) });
  return { text: reply, userMessageId, replyId };
}

function withChange<T>(action: () => T) {
  db.exec('SAVEPOINT assignment_change');
  try { const result = action(); db.exec('RELEASE assignment_change'); return result; }
  catch (error) { db.exec('ROLLBACK TO assignment_change; RELEASE assignment_change'); throw error; }
}

export function decideAssignmentProposal(session: DbSession, proposalId: string, decision: AssignmentDecision) {
  return withChange(() => record(session.id, decision === 'accept' ? '确认本群分工' : '取消分工变更',
    decide(session, proposalId, decision)));
}

function describe(owners: Owners) {
  return Object.entries(owners).map(([key, agent]) => assignmentLabels[key] + '由 ' + conversationAgentLabel(agent) + ' 负责').join('，');
}

export function handleAssignmentMessage(session: DbSession, text: string, applyActive?: LiveAssignment,
  applyActiveBook?: LiveAssignment) {
  if (session.kind !== 'group' || session.orchestration !== 'research') return;
  const parsed = parseGroupAssignment(text, membersOf(session));
  if (!parsed) return;
  const id = session.id;
  return withChange(() => {
    const reply = (value: string) => record(id, text, value);
    if ('error' in parsed) return reply(parsed.error);
    if ('decision' in parsed) {
      const proposal = pending(id);
      if (!proposal) return reply('当前没有待确认的分工变更。');
      let result: string;
      try { result = decide(session, proposal.id, parsed.decision); }
      catch (error) {
        if (!(error instanceof AssignmentConflict)) throw error;
        result = error.message;
      }
      return reply(result);
    }
    if (parsed.scope === 'default') {
      const before = currentDefaults(session);
      const changes = Object.entries(parsed.owners).map(([key, after]) => ({ key, before: before[key] ?? null, after }));
      db.prepare(`INSERT INTO group_assignment_proposals(session_id,id,changes) VALUES (?,?,?)
        ON CONFLICT(session_id) DO UPDATE SET id=excluded.id, changes=excluded.changes`).run(id, randomUUID(), JSON.stringify(changes));
      return reply('分工提案：' + describe(parsed.owners) + '。确认后从下一项新任务生效。');
    }
    const book = Object.keys(parsed.owners).some(key => key.startsWith('book'));
    if (book && Object.keys(parsed.owners).some(key => !key.startsWith('book'))) {
      return reply('本次分工同时包含章节和研究环节，请按任务分成两条发送。');
    }
    if (book && parsed.chapter && !parsed.next) {
      const result = applyActiveBook?.(parsed.owners);
      if (result) return reply(result);
    }
    if (!book && !parsed.next && applyActive) {
      const reason = applyActive(parsed.owners);
      return reply(reason ?? '本次调整从当前任务尚未开始的步骤生效：' + describe(parsed.owners) + '。');
    }
    setOwners(id, 'once', parsed.owners);
    return reply('仅用于下一项' + (book ? '新章节任务' : '新研究任务') + '：' + describe(parsed.owners) + '。');
  });
}
