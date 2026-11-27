/**
 * A2A Task 的本地持久化。
 *
 * InMemoryTaskStore 在进程重启后丢任务，导致 `tasks/get` / `tasks/list`
 * 无法复现，也无法给「远程任务历史」提供数据。这里用独立的 a2a.db 存
 * 原始 Task JSON（protobuf 的普通对象形态），按 tenant + owner 隔离。
 *
 * 不把 Task 拆成列：A2A SDK 的 Task 结构随协议版本演进，JSON 原样保存
 * 才能保证 load 回来的对象仍满足 SDK 的反序列化/序列化假设；只把检索
 * 需要的状态、上下文、时间单独提列。
 */

import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { TaskState } from '@a2a-js/sdk';
import type { ListTasksRequest, ListTasksResponse, Task } from '@a2a-js/sdk';
import type { ServerCallContext, TaskStore } from '@a2a-js/sdk/server';
import { dataDirPath } from '../paths.js';

let db: DatabaseSync | null = null;

function open(): DatabaseSync {
  if (db) return db;
  try {
    fs.mkdirSync(dataDirPath, { recursive: true });
  } catch {
    /* ignore */
  }
  db = new DatabaseSync(path.join(dataDirPath, 'a2a.db'));
  try {
    db.exec('PRAGMA journal_mode = WAL;');
  } catch {
    /* ignore */
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS a2a_task (
      task_id         TEXT PRIMARY KEY,
      tenant          TEXT NOT NULL DEFAULT '',
      owner           TEXT NOT NULL DEFAULT 'unknown',
      context_id      TEXT NOT NULL DEFAULT '',
      state           INTEGER NOT NULL DEFAULT 1,
      status_timestamp TEXT,
      updated_at      INTEGER NOT NULL,
      task_json       TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_a2a_task_owner ON a2a_task(owner, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_a2a_task_context ON a2a_task(context_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_a2a_task_state ON a2a_task(state, updated_at DESC);
    CREATE TABLE IF NOT EXISTS a2a_outgoing_task (
      id              TEXT PRIMARY KEY,
      peer_id         TEXT NOT NULL,
      peer_name       TEXT NOT NULL DEFAULT '',
      remote_task_id  TEXT,
      skill           TEXT NOT NULL DEFAULT 'run_agent',
      agent_id        TEXT,
      prompt          TEXT NOT NULL,
      state           TEXT NOT NULL DEFAULT 'submitted',
      artifact_text   TEXT,
      error           TEXT,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_a2a_outgoing_updated ON a2a_outgoing_task(updated_at DESC);
  `);
  return db;
}

function ownerOf(context: ServerCallContext): string {
  return context.user?.userName || 'unknown';
}

function tenantOf(context: ServerCallContext): string {
  return context.tenant || '';
}

function stateOf(task: Task): number {
  return Number(task.status?.state ?? 1);
}

function parseTask(json: string): Task | null {
  try {
    const value = JSON.parse(json);
    return value && typeof value === 'object' ? (value as Task) : null;
  } catch {
    return null;
  }
}

export class SqliteTaskStore implements TaskStore {
  async save(task: Task, context: ServerCallContext): Promise<void> {
    const d = open();
    const stamp = task.status?.timestamp || new Date().toISOString();
    d.prepare(
      `INSERT INTO a2a_task(task_id, tenant, owner, context_id, state, status_timestamp, updated_at, task_json)
       VALUES(?,?,?,?,?,?,?,?)
       ON CONFLICT(task_id) DO UPDATE SET
         tenant=excluded.tenant, owner=excluded.owner, context_id=excluded.context_id,
         state=excluded.state, status_timestamp=excluded.status_timestamp,
         updated_at=excluded.updated_at, task_json=excluded.task_json`
    ).run(
      task.id,
      tenantOf(context),
      ownerOf(context),
      task.contextId || '',
      stateOf(task),
      stamp,
      Date.now(),
      JSON.stringify(task)
    );
  }

  async load(taskId: string, context: ServerCallContext): Promise<Task | undefined> {
    try {
      const row = open()
        .prepare(
          `SELECT task_json FROM a2a_task
           WHERE task_id = ? AND tenant = ? AND owner = ? LIMIT 1`
        )
        .get(taskId, tenantOf(context), ownerOf(context)) as { task_json?: string } | undefined;
      return row?.task_json ? (parseTask(row.task_json) ?? undefined) : undefined;
    } catch {
      return undefined;
    }
  }

  async list(params: ListTasksRequest, context: ServerCallContext): Promise<ListTasksResponse> {
    const d = open();
    const where = ['tenant = ?', 'owner = ?'];
    const args: Array<string | number> = [tenantOf(context), ownerOf(context)];
    if (params.contextId) {
      where.push('context_id = ?');
      args.push(params.contextId);
    }
    if (Number(params.status) > 0) {
      where.push('state = ?');
      args.push(Number(params.status));
    }
    if (params.statusTimestampAfter) {
      where.push('status_timestamp >= ?');
      args.push(params.statusTimestampAfter);
    }
    const pageSize = Math.min(Math.max(Number(params.pageSize) || 50, 1), 100);
    const offset = Math.max(Number(params.pageToken) || 0, 0);
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = (
      d.prepare(`SELECT COUNT(*) AS n FROM a2a_task ${clause}`).get(...args) as { n: number }
    ).n;
    const rows = d
      .prepare(
        `SELECT task_json FROM a2a_task ${clause}
         ORDER BY updated_at DESC LIMIT ? OFFSET ?`
      )
      .all(...args, pageSize, offset) as Array<{ task_json: string }>;
    const tasks: Task[] = [];
    for (const row of rows) {
      const task = parseTask(row.task_json);
      if (!task) continue;
      if (params.historyLength != null) {
        task.history = (task.history ?? []).slice(-Math.max(0, params.historyLength));
      }
      if (params.includeArtifacts !== true) task.artifacts = [];
      tasks.push(task);
    }
    return {
      tasks,
      nextPageToken: offset + pageSize < total ? String(offset + pageSize) : '',
      pageSize,
      totalSize: total,
    };
  }
}

export interface A2ATaskSummary {
  id: string;
  contextId: string;
  state: number;
  stateLabel: string;
  statusTimestamp: string | null;
  updatedAt: number;
  title: string;
  agentId: string | null;
  prompt: string;
  artifactText: string | null;
}

const STATE_LABEL: Record<number, string> = {
  1: '已提交',
  2: '执行中',
  3: '已完成',
  4: '失败',
  5: '已取消',
  6: '需要输入',
  7: '已拒绝',
  8: '需要认证',
};

function textFromTask(task: Task): string {
  const parts = task.status?.message?.parts ?? [];
  return parts
    .map(p => (p.content?.$case === 'text' ? p.content.value : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
}

function promptFromTask(task: Task): string {
  for (const msg of task.history ?? []) {
    if (Number(msg.role) !== 1) continue;
    const text = (msg.parts ?? [])
      .map(p => (p.content?.$case === 'text' ? p.content.value : ''))
      .filter(Boolean)
      .join('\n')
      .trim();
    if (text) return text;
  }
  return '';
}

function artifactFromTask(task: Task): string | null {
  for (const artifact of task.artifacts ?? []) {
    const text = (artifact.parts ?? [])
      .map(p => (p.content?.$case === 'text' ? p.content.value : ''))
      .filter(Boolean)
      .join('\n')
      .trim();
    if (text) return text;
  }
  return null;
}

/** 本机管理 UI 用：不走 A2A 的 owner 上下文，直接读本地任务台账。 */
export function listA2ATasks(limit = 30): A2ATaskSummary[] {
  try {
    const rows = open()
      .prepare('SELECT task_json, updated_at FROM a2a_task ORDER BY updated_at DESC LIMIT ?')
      .all(Math.min(Math.max(limit, 1), 100)) as Array<{ task_json: string; updated_at: number }>;
    const out: A2ATaskSummary[] = [];
    for (const row of rows) {
      const task = parseTask(row.task_json);
      if (!task) continue;
      const metadata = (task.metadata ?? {}) as Record<string, unknown>;
      const agentId =
        typeof metadata.agentId === 'string' ? metadata.agentId : null;
      const title =
        typeof metadata.title === 'string' && metadata.title.trim()
          ? metadata.title.trim()
          : promptFromTask(task).slice(0, 80) || task.id;
      out.push({
        id: task.id,
        contextId: task.contextId || '',
        state: stateOf(task),
        stateLabel: STATE_LABEL[stateOf(task)] ?? String(stateOf(task)),
        statusTimestamp: task.status?.timestamp ?? null,
        updatedAt: row.updated_at,
        title,
        agentId,
        prompt: promptFromTask(task),
        artifactText: artifactFromTask(task),
      });
    }
    return out;
  } catch {
    return [];
  }
}

export interface A2AOutgoingTask {
  id: string;
  peerId: string;
  peerName: string;
  remoteTaskId: string | null;
  skill: string;
  agentId: string | null;
  prompt: string;
  state: string;
  artifactText: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

function outgoingRow(row: Record<string, unknown>): A2AOutgoingTask {
  return {
    id: String(row.id ?? ''),
    peerId: String(row.peer_id ?? ''),
    peerName: String(row.peer_name ?? ''),
    remoteTaskId: row.remote_task_id == null ? null : String(row.remote_task_id),
    skill: String(row.skill ?? 'run_agent'),
    agentId: row.agent_id == null ? null : String(row.agent_id),
    prompt: String(row.prompt ?? ''),
    state: String(row.state ?? 'submitted'),
    artifactText: row.artifact_text == null ? null : String(row.artifact_text),
    error: row.error == null ? null : String(row.error),
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
  };
}

export function createOutgoingTask(input: {
  peerId: string;
  peerName: string;
  skill: string;
  agentId: string | null;
  prompt: string;
}): string {
  const id = randomUUID();
  const now = Date.now();
  open()
    .prepare(
      `INSERT INTO a2a_outgoing_task(
         id, peer_id, peer_name, remote_task_id, skill, agent_id, prompt,
         state, artifact_text, error, created_at, updated_at
       ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`
    )
    .run(
      id,
      input.peerId,
      input.peerName,
      null,
      input.skill,
      input.agentId,
      input.prompt,
      'submitted',
      null,
      null,
      now,
      now
    );
  return id;
}

export function updateOutgoingTask(
  id: string,
  patch: {
    remoteTaskId?: string | null;
    state?: string;
    artifactText?: string | null;
    error?: string | null;
  }
): void {
  const sets: string[] = ['updated_at = ?'];
  const args: Array<string | number | null> = [Date.now()];
  if (patch.remoteTaskId !== undefined) {
    sets.push('remote_task_id = ?');
    args.push(patch.remoteTaskId);
  }
  if (patch.state !== undefined) {
    sets.push('state = ?');
    args.push(patch.state);
  }
  if (patch.artifactText !== undefined) {
    sets.push('artifact_text = ?');
    args.push(patch.artifactText);
  }
  if (patch.error !== undefined) {
    sets.push('error = ?');
    args.push(patch.error);
  }
  args.push(id);
  open()
    .prepare(`UPDATE a2a_outgoing_task SET ${sets.join(', ')} WHERE id = ?`)
    .run(...args);
}

export function listOutgoingTasks(limit = 20): A2AOutgoingTask[] {
  try {
    const rows = open()
      .prepare('SELECT * FROM a2a_outgoing_task ORDER BY updated_at DESC LIMIT ?')
      .all(Math.min(Math.max(limit, 1), 100)) as Array<Record<string, unknown>>;
    return rows.map(outgoingRow);
  } catch {
    return [];
  }
}
/**
 * 节点启动清算：上一进程崩溃/强退时仍在 submitted/working 的任务不可能
 * 还有执行句柄。把 a2a_task 标成 failed、outgoing 标成 interrupted，
 * 避免 GetTask 永远返回 working。
 */
export function sweepInterruptedA2ATasks(): { incoming: number; outgoing: number } {
  let incoming = 0;
  let outgoing = 0;
  try {
    const d = open();
    const rows = d
      .prepare("SELECT task_id, task_json FROM a2a_task WHERE state IN (1, 2)")
      .all() as Array<{ task_id: string; task_json: string }>;
    const now = new Date().toISOString();
    for (const row of rows) {
      const task = parseTask(row.task_json);
      if (!task) continue;
      task.status = {
        state: TaskState.TASK_STATE_FAILED,
        message: undefined,
        timestamp: now,
      };
      d.prepare(
        "UPDATE a2a_task SET state = 5, status_timestamp = ?, updated_at = ?, task_json = ? WHERE task_id = ?"
      ).run(now, Date.now(), JSON.stringify(task), row.task_id);
      incoming += 1;
    }
    outgoing = Number(
      (
        d.prepare(
          "UPDATE a2a_outgoing_task SET state = 'interrupted', error = '节点重启，等待结果丢失', updated_at = ? WHERE state IN ('submitted', 'working')"
        ).run(Date.now()) as { changes?: number }
      ).changes ?? 0
    );
  } catch {
    /* 清算失败不阻断节点启动 */
  }
  return { incoming, outgoing };
}

