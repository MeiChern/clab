/**
 * S1：多智能体协议账本的查询与回放接口。
 *
 *   GET /api/agent-messages?sessionId=...&limit=   按时间升序列出信封
 *   GET /api/agent-messages/replay?sessionId=...   回放视图：时间线 + 统计 + 完整性检查
 *
 * 「回放」在 S1 是**只读重建**：按账本还原每一封派活/汇报/交接的因果链，
 * 不重新执行 agent（重新执行属于后续阶段，且必须显式确认）。
 */

import type { Express } from 'express';
import * as db from '../db.js';
import type { AgentMessage } from '../../shared/agent-messages.js';

function summarize(messages: AgentMessage[]): {
  byIntent: Record<string, number>;
  bySender: Record<string, number>;
  first: string | null;
  last: string | null;
} {
  const byIntent: Record<string, number> = {};
  const bySender: Record<string, number> = {};
  for (const m of messages) {
    byIntent[m.intent] = (byIntent[m.intent] ?? 0) + 1;
    bySender[m.sender.id] = (bySender[m.sender.id] ?? 0) + 1;
  }
  return {
    byIntent,
    bySender,
    first: messages[0]?.createdAt ?? null,
    last: messages[messages.length - 1]?.createdAt ?? null,
  };
}

export function registerAgentMessageRoutes(app: Express): void {
  app.get('/api/agent-messages', (req, res) => {
    try {
      const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : '';
      if (!sessionId) return res.status(400).json({ error: '缺少 sessionId' });
      const limit = Math.min(Math.max(Number(req.query.limit) || 500, 1), 2000);
      const messages = db.listAgentMessages(sessionId, limit);
      res.json({ messages });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/agent-messages/replay', (req, res) => {
    try {
      const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : '';
      if (!sessionId) return res.status(400).json({ error: '缺少 sessionId' });
      const messages = db.listAgentMessages(sessionId, 2000);
      const ids = new Set(messages.map(m => m.id));
      const danglingCorrelation = messages
        .filter(m => m.correlationId && !ids.has(m.correlationId))
        .map(m => ({ id: m.id, correlationId: m.correlationId, intent: m.intent }));
      res.json({
        sessionId,
        stats: summarize(messages),
        integrity: {
          danglingCorrelation,
          hasUserDispatch: messages.some(m => m.sender.kind === 'user' && m.intent === 'dispatch'),
          hasDone: messages.some(m => m.intent === 'done' || m.intent === 'escalate'),
        },
        timeline: messages.map(m => ({
          id: m.id,
          at: m.createdAt,
          intent: m.intent,
          from: `${m.sender.kind}:${m.sender.id}`,
          to: m.recipients,
          correlationId: m.correlationId,
          summary: String(
            (m.payload as Record<string, unknown>)?.text ??
              (m.payload as Record<string, unknown>)?.prompt ??
              (m.payload as Record<string, unknown>)?.status ??
              ''
          ).slice(0, 160),
        })),
      });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });
}
