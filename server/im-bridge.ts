import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Express, Request, RequestHandler } from 'express';
import db, { getMessage, getProjectTask, getSession } from './db.js';
import { deliverConversationTurn, type TurnServer } from './conversation-turn.js';
import { isSessionWorkActive } from './run-hub.js';
import { isProjectTaskSessionReserved, projectTaskWithRuns } from './project-task-runs.js';
import { CLAB_LOCAL_TOKEN_ENV, CLAB_TOKEN_HEADER } from '../shared/harness-protocol.js';
import { desktopTaskPath } from '../shared/project-task.js';
import { projectTaskConnectUrl } from './project-task-links.js';

type Owner = 'session' | 'task';
type Binding = { id: string; owner: Owner; target_id: string; secret_hash: string; created_at: number };
type Receipt = {
  id: string; binding_id: string; event_id: string; status: string; message_id: string | null;
  task_run_id: string | null; error: string | null;
};
db.exec(`CREATE TABLE IF NOT EXISTS im_bindings (
  id TEXT PRIMARY KEY, owner TEXT NOT NULL, target_id TEXT NOT NULL, secret_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL, UNIQUE(owner, target_id)
);
CREATE TABLE IF NOT EXISTS im_receipts (
  id TEXT PRIMARY KEY, binding_id TEXT NOT NULL REFERENCES im_bindings(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL, status TEXT NOT NULL, message_id TEXT, task_run_id TEXT, error TEXT,
  created_at INTEGER NOT NULL, UNIQUE(binding_id, event_id)
);`);

const waiting = new Set<string>();
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const receiptFor = (binding: Binding, event: string) =>
  db.prepare('SELECT * FROM im_receipts WHERE binding_id=? AND event_id=?').get(binding.id, event) as Receipt | undefined;

function authenticate(req: Request): Binding | undefined {
  const header = req.get('authorization') ?? '';
  if (!/^Bearer [a-zA-Z0-9_-]{43}$/.test(header)) return;
  const binding = db.prepare('SELECT * FROM im_bindings WHERE id=?').get(req.params.bindingId) as Binding | undefined;
  if (binding && timingSafeEqual(Buffer.from(digest(header.slice(7))), Buffer.from(binding.secret_hash))) return binding;
}

function describe(binding: Binding, receipt: Receipt) {
  const task = binding.owner === 'task' ? getProjectTask(binding.target_id) : undefined;
  const run = task && receipt.task_run_id ? projectTaskWithRuns(task).runs.find(row => row.id === receipt.task_run_id) : undefined;
  const link = task && { id: task.id, title: task.title, projectId: task.project_id,
    desktopPath: desktopTaskPath(task.project_id, task.id), url: projectTaskConnectUrl(task.id) };
  if (run) return {
    status: run.status === 'running' ? 'running' : run.status === 'failed' ? 'error' : 'ok',
    sessionId: run.sessionId, messageId: run.messageId, result: run.result, error: run.error,
    task: link, runId: run.id, reviewRequired: run.status === 'review', fileCount: run.fileCount,
  };
  return {
    status: receipt.status === 'running' && !waiting.has(receipt.id) ? 'interrupted' : receipt.status,
    sessionId: binding.owner === 'session' ? binding.target_id : null, messageId: receipt.message_id,
    result: receipt.message_id ? getMessage(receipt.message_id)?.content.slice(0, 6000) : undefined,
    error: receipt.error, ...(link && { task: link }),
  };
}

/** Only these two routes use the scoped connector key. Register before desktop-token middleware. */
export function registerImIngress(app: Express, server: () => TurnServer | undefined) {
  const endpoint = '/api/im/replies/:bindingId';
  app.get(endpoint + '/:eventId', (req, res) => {
    const binding = authenticate(req);
    if (!binding) return res.sendStatus(401);
    const receipt = receiptFor(binding, req.params.eventId);
    if (!receipt) return res.sendStatus(404);
    res.set('Cache-Control', 'no-store').json(describe(binding, receipt));
  });
  app.post(endpoint, (req, res) => {
    const binding = authenticate(req);
    if (!binding) return res.sendStatus(401);
    const { eventId, text, agentId } = req.body ?? {};
    if (typeof eventId !== 'string' || !/^[\w.-]{1,160}$/.test(eventId) ||
        typeof text !== 'string' || text.length > 6000 || (binding.owner === 'session' && !text.trim()) ||
        (agentId !== undefined && (binding.owner !== 'task' || typeof agentId !== 'string' || !/^[\w-]{1,64}$/.test(agentId)))) {
      return res.status(400).json({ error: '消息或事件编号格式无效' });
    }
    const prior = receiptFor(binding, eventId);
    if (prior) return res.json(describe(binding, prior));
    const host = server();
    if (!host) return res.status(503).json({ error: '本机执行服务尚未就绪' });
    const session = binding.owner === 'session' ? getSession(binding.target_id) : undefined;
    const task = binding.owner === 'task' ? getProjectTask(binding.target_id) : undefined;
    if ((!session || session.archived_at) && !task) return res.status(404).json({ error: '目标任务已删除或会话已归档' });
    if (session && (isSessionWorkActive(session.id) || isProjectTaskSessionReserved(session.id))) {
      return res.status(409).json({ error: '该会话正在执行，请稍后再发' });
    }
    if (task && projectTaskWithRuns(task).runs[0]?.status === 'running') {
      return res.status(409).json({ error: '项目任务正在执行，请稍后再发' });
    }
    const id = randomUUID();
    db.prepare('INSERT INTO im_receipts (id,binding_id,event_id,status,created_at) VALUES (?,?,?,?,?)')
      .run(id, binding.id, eventId, 'running', Date.now());
    waiting.add(id);
    res.status(202).json({ status: 'running', eventId });

    const complete = async () => {
      if (session) {
        const result = await deliverConversationTurn(host, session, text.trim());
        db.prepare('UPDATE im_receipts SET status=?,message_id=?,error=? WHERE id=?')
          .run(result.error ? 'error' : 'ok', result.messageId ?? null, result.error ?? null, id);
      } else if (task) {
        const headers = new Headers({ 'Content-Type': 'application/json' });
        const token = process.env[CLAB_LOCAL_TOKEN_ENV];
        if (token) headers.set(CLAB_TOKEN_HEADER, token);
        const address = !host.host || ['0.0.0.0', '::'].includes(host.host) ? '127.0.0.1' : host.host;
        const response = await fetch(`http://${address.includes(':') ? '[' + address + ']' : address}:${host.port}/api/tasks/${encodeURIComponent(task.id)}/run`, {
          method: 'POST', headers, body: JSON.stringify({ agentId, note: text.trim() }), signal: AbortSignal.timeout(15_000),
        });
        const data = await response.json() as { task?: { runs?: Array<{id: string}> }; error?: string };
        const runId = data.task?.runs?.[0]?.id;
        if (!response.ok || !runId) throw new Error(data.error || '任务未开始执行');
        db.prepare("UPDATE im_receipts SET task_run_id=?,status='accepted' WHERE id=?").run(runId, id);
      }
    };
    void complete().catch(error => {
      db.prepare("UPDATE im_receipts SET status='error',error=? WHERE id=?").run((error as Error).message, id);
    }).finally(() => waiting.delete(id));
  });
}

export const requireLocalImManagement: RequestHandler = (req, res, next) => {
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '') ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(req.hostname) ||
      ['cross-site', 'same-site'].includes(req.get('Sec-Fetch-Site') ?? '')) {
    return res.status(403).json({ error: '请在本机管理 IM 接入' });
  }
  res.set('Cache-Control', 'no-store');
  next();
};

export function registerImBindings(app: Express) {
  app.use('/api/im/bindings', requireLocalImManagement);
  app.get('/api/im/bindings', (req, res) => {
    const { owner, id } = req.query;
    if ((owner !== 'session' && owner !== 'task') || typeof id !== 'string') return res.sendStatus(400);
    const existing = db.prepare('SELECT id FROM im_bindings WHERE owner=? AND target_id=?').get(owner, id) as {id: string} | undefined;
    res.json({ id: existing?.id ?? null });
  });
  app.post('/api/im/bindings', (req, res) => {
    const { owner, id } = req.body ?? {};
    if (typeof id !== 'string' || (owner !== 'session' && owner !== 'task')) return res.sendStatus(400);
    const session = owner === 'session' ? getSession(id) : undefined;
    if (owner === 'session' ? !session || session.archived_at : !getProjectTask(id)) return res.status(404).json({ error: '先保存目标任务或会话' });
    const token = randomBytes(32).toString('base64url');
    const bindingId = randomUUID();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM im_bindings WHERE owner=? AND target_id=?').run(owner, id);
      db.prepare('INSERT INTO im_bindings VALUES (?,?,?,?,?)').run(bindingId, owner, id, digest(token), Date.now());
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    res.status(201).json({ id: bindingId, token });
  });
  app.delete('/api/im/bindings/:id', (req, res) => {
    db.prepare('DELETE FROM im_bindings WHERE id=?').run(req.params.id);
    res.sendStatus(204);
  });
}
