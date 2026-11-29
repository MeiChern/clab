import db, { getMessage } from './db.js';
import { scheduledStepError } from '../shared/schedule.js';

// The chat handler writes the receipt before signaling completion to the scheduler.
// It survives a restart between the successful turn and the scheduler's JSON write.
db.exec(`CREATE TABLE IF NOT EXISTS schedule_step_receipts (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  finished_at INTEGER,
  message_id TEXT
)`);

const reservations = new Map<string, string>();

export function reserveScheduleStep(sessionId: string, id: string) {
  db.prepare('INSERT INTO schedule_step_receipts (id, session_id) VALUES (?, ?)').run(id, sessionId);
  reservations.set(sessionId, id);
}

export function setScheduleReservation(sessionId: string, id?: string) {
  if (id) reservations.set(sessionId, id);
  else reservations.delete(sessionId);
}

export function mayEnterScheduleSession(sessionId: unknown, id: unknown) {
  if (typeof sessionId !== 'string') return true;
  const active = reservations.get(sessionId);
  return !active || active === id;
}

export function isScheduledAttempt(sessionId: string, id: unknown): id is string {
  return typeof id === 'string' && reservations.get(sessionId) === id;
}

export function completeScheduleStep(sessionId: string, id: string, messageId: string) {
  if (reservations.get(sessionId) !== id) return;
  if (scheduledStepError(getMessage(messageId)?.content ?? '')) return;
  db.prepare('UPDATE schedule_step_receipts SET finished_at=?, message_id=? WHERE id=? AND session_id=?')
    .run(Date.now(), messageId, id, sessionId);
}

export function writeScheduleStepReply(sessionId: string, id: string, messageId: string, write: () => void) {
  if (reservations.get(sessionId) !== id) return write();
  db.exec('SAVEPOINT clab_schedule_reply');
  try {
    write();
    completeScheduleStep(sessionId, id, messageId);
    db.exec('RELEASE clab_schedule_reply');
  } catch (error) {
    db.exec('ROLLBACK TO clab_schedule_reply; RELEASE clab_schedule_reply');
    throw error;
  }
}

export function readCompletedScheduleStep(sessionId: string, id: string) {
  return db.prepare('SELECT finished_at AS finishedAt, message_id AS messageId FROM schedule_step_receipts WHERE id=? AND session_id=? AND finished_at IS NOT NULL')
    .get(id, sessionId) as { finishedAt: number; messageId: string } | undefined;
}

export function removeScheduleReceipts(ids: string[]) {
  const remove = db.prepare('DELETE FROM schedule_step_receipts WHERE id=?');
  for (const id of ids) remove.run(id);
}

export function pruneScheduleReceipts(active: ReadonlySet<string>) {
  const rows = db.prepare('SELECT id FROM schedule_step_receipts').all() as { id: string }[];
  removeScheduleReceipts(rows.map(row => row.id).filter(id => !active.has(id)));
}
