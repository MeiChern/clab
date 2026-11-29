import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { TurnProviderReceipt } from '../../shared/turn-provider-receipt.js';

/** Read only this invocation's native records. Missing/incompatible history leaves the initial receipt intact. */
export function codexTurnReceipt(threadId: string, started: number, newNativeThread: boolean): Partial<TurnProviderReceipt> | undefined {
  if (!/^[a-f0-9-]{36}$/i.test(threadId)) return;
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  let db: DatabaseSync | undefined;
  let fd: number | undefined;
  try {
    db = new DatabaseSync(path.join(process.env.CODEX_SQLITE_HOME || home, 'state_5.sqlite'), { readOnly: true });
    const row = db.prepare('SELECT rollout_path, model_provider FROM threads WHERE id = ?').get(threadId);
    if (typeof row?.rollout_path !== 'string') return;
    const file = fs.realpathSync(row.rollout_path);
    const relative = path.relative(fs.realpathSync(path.join(home, 'sessions')), file);
    if (relative.startsWith('..' + path.sep) || path.isAbsolute(relative) || !file.endsWith(threadId + '.jsonl')) return;
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, 512 * 1024);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.toString('utf8').split('\n');
    if (size > length) lines.shift(); // A partial first line cannot establish the turn identity.
    let turnId: string | undefined;
    let active = false;
    const receipt: Partial<TurnProviderReceipt> = {};
    for (const line of lines) {
      if (!/"(?:turn_context|token_count|task_complete|turn_aborted)"/.test(line)) continue;
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      const timestamp = Date.parse(record?.timestamp);
      if (!Number.isFinite(timestamp) || timestamp < started) continue;
      const payload = record.payload;
      if (record.type === 'turn_context' && typeof payload?.turn_id === 'string') {
        if (turnId && turnId !== payload.turn_id) return; // Concurrent callers cannot be disambiguated here.
        turnId = payload.turn_id;
        active = true;
        if (typeof payload.model === 'string') receipt.requestedModel = payload.model;
      }
      if (record.type === 'event_msg' && payload?.turn_id === turnId && (payload?.type === 'task_complete' || payload?.type === 'turn_aborted')) active = false;
      if (active && record.type === 'event_msg' && payload?.type === 'token_count') {
        const plan = payload.rate_limits?.plan_type;
        if (typeof plan === 'string' && /^[a-z0-9_ -]{1,64}$/i.test(plan)) receipt.planName = plan;
      }
    }
    if (!turnId) return;
    // The thread-level provider can predate a resumed turn. Only use it on new native threads.
    if (newNativeThread && typeof row.model_provider === 'string') receipt.providerName = row.model_provider;
    return Object.keys(receipt).length ? receipt : undefined;
  } catch { return; }
  finally {
    if (fd !== undefined) fs.closeSync(fd);
    db?.close();
  }
}
