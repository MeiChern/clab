/**
 * 统一知识查询网关（只读）。
 *
 * POST /api/knowledge/query
 *   body: { query, sessionId?, scope?: 'all'|'paper'|'session'|'memory', limit?, kbScope? }
 *
 * 管理面（import / approve / rebuild / policy）不在这里；Agent 只接这个只读入口。
 */

import type { Express } from 'express';
import { queryKnowledge, type KnowledgeScope } from '../knowledge/gateway.js';
import { getPaperRevision, libraryStats } from '../library/store.js';
import { knowledgeBaseStatus } from '../kb/indexer.js';
import { listRevisionSnapshots } from '../knowledge/revisions.js';
import { memorySummary } from '../memstore/store.js';
import type { KbScope } from '../kb/search.js';

const SCOPES = new Set<KnowledgeScope>(['all', 'paper', 'session', 'memory']);
const KB_SCOPES = new Set<KbScope>(['session', 'workspace', 'project', 'all']);

export function registerKnowledgeRoutes(app: Express): void {
  app.post('/api/knowledge/query', async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const query = typeof body.query === 'string' ? body.query.trim() : '';
      if (!query) return res.status(400).json({ error: '缺少 query' });
      const rawScope = typeof body.scope === 'string' ? body.scope : 'all';
      if (!SCOPES.has(rawScope as KnowledgeScope)) {
        return res.status(400).json({ error: 'scope 只允许 all / paper / session / memory' });
      }
      const rawKbScope = typeof body.kbScope === 'string' ? body.kbScope : 'workspace';
      if (!KB_SCOPES.has(rawKbScope as KbScope)) {
        return res.status(400).json({ error: 'kbScope 只允许 session / workspace / project / all' });
      }
      const sessionId =
        typeof body.sessionId === 'string' && body.sessionId.trim()
          ? body.sessionId.trim()
          : null;
      const limit = Number(body.limit) || 8;
      const revision = Number(body.revision) || undefined;
      const result = await queryKnowledge({
        query,
        sessionId,
        scope: rawScope as KnowledgeScope,
        limit,
        kbScope: rawKbScope as KbScope,
        revision,
      });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /** 历史 revision 快照列表（最新在前）。 */
  app.get('/api/knowledge/revisions', (_req, res) => {
    try {
      res.json({ revisions: listRevisionSnapshots() });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /** 管理台/诊断用：当前发布 revision 与各来源规模。 */
  app.get('/api/knowledge/status', (_req, res) => {
    try {
      const stats = libraryStats();
      const mem = memorySummary();
      let kb: unknown = null;
      try {
        const status = knowledgeBaseStatus();
        kb = {
          chunkCount: status.chunkCount,
          sessionCount: status.sessionCount,
          vectorCount: status.vectorCount,
          scopePolicy: status.scopePolicy,
        };
      } catch {
        kb = null;
      }
      res.json({
        revision: getPaperRevision(),
        papers: stats.papers,
        spans: stats.spans,
        memories: mem,
        kb,
      });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });
}
