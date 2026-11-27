/**
 * S5/P2：Run 检查点 / 时间旅行接口。
 *
 *   GET  /api/run-checkpoints?sessionId=      检查点列表（时间线）
 *   GET  /api/run-checkpoints/:id            单个检查点详情
 *   POST /api/run-checkpoints/:id/fork       从该检查点分叉：新会话 + 截至当时的消息/信封/黑板
 *
 * 分叉是**只读快照的复制**：不重新执行任何模型调用，得到的是一个可继续
 * 对话的新群聊（相当于 git 的 branch）。真正「重放到某步再走别的路」由用户
 * 在新会话里继续发消息完成。
 */

import type { Express } from 'express';
import { randomUUID } from 'node:crypto';
import {
  appendGroupState,
  createMessage,
  createSession,
  getGroupStateVersion,
  getMessagesBySession,
  getRunCheckpoint,
  getSession,
  insertAgentMessage,
  listAgentMessages,
  listRunCheckpoints,
} from '../db.js';

export function registerRunCheckpointRoutes(app: Express): void {
  app.get('/api/run-checkpoints', (req, res) => {
    try {
      const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : '';
      if (!sessionId) return res.status(400).json({ error: '缺少 sessionId' });
      res.json({ checkpoints: listRunCheckpoints(sessionId) });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/run-checkpoints/:id', (req, res) => {
    try {
      const cp = getRunCheckpoint(req.params.id ?? '');
      if (!cp) return res.status(404).json({ error: '检查点不存在' });
      res.json({ checkpoint: cp });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/run-checkpoints/:id/fork', (req, res) => {
    try {
      const cp = getRunCheckpoint(req.params.id ?? '');
      if (!cp) return res.status(404).json({ error: '检查点不存在' });
      const src = getSession(cp.session_id);
      if (!src) return res.status(404).json({ error: '源会话不存在' });

      const newId = randomUUID();
      const now = new Date().toISOString();
      createSession({
        ...src,
        id: newId,
        title: `[分支] ${src.title}`.slice(0, 80),
        pinned: 0,
        created_at: now,
        updated_at: now,
      });

      // 1) 消息：截断到检查点当时的条数
      const copied = getMessagesBySession(cp.session_id).slice(0, cp.message_count);
      for (const m of copied) {
        createMessage({ ...m, id: randomUUID(), session_id: newId });
      }

      // 2) 协议信封：同样截断到当时的条数，保证回放一致
      const envs = listAgentMessages(cp.session_id, cp.envelope_count);
      for (const e of envs) {
        insertAgentMessage({ ...e, id: randomUUID(), sessionId: newId });
      }

      // 3) 黑板：恢复到当时的版本（作为新会话的 v1）
      let boardVersion: number | null = null;
      if (cp.blackboard_version > 0) {
        const gs = getGroupStateVersion(cp.session_id, cp.blackboard_version);
        if (gs) {
          const created = appendGroupState({
            sessionId: newId,
            plan: gs.plan,
            decisions: gs.decisions,
            openQuestions: gs.open_questions,
            artifacts: gs.artifacts,
            notes: gs.notes,
            evidence: gs.evidence,
            progress: gs.progress,
            stallCount: gs.stall_count,
            updatedBy: 'fork',
          });
          boardVersion = created.version;
        }
      }

      res.json({
        ok: true,
        sessionId: newId,
        copiedMessages: copied.length,
        copiedEnvelopes: envs.length,
        blackboardVersion: boardVersion,
        checkpoint: { id: cp.id, label: cp.label, at: cp.created_at },
      });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });
}
