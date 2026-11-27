/**
 * 会话库 / 项目记忆的 HTTP 路由。
 *
 * 端点：
 *   GET  /api/library/stats                     来源与项目统计
 *   POST /api/library/sync                      触发三源导入，返回导入摘要
 *   GET  /api/library/conversations            列表（source/project/q 过滤 + 分页）
 *   GET  /api/library/conversations/:key       单会话 + 全量消息
 *   GET  /api/library/search                   全文检索（FTS5 trigram，中文子串）
 *   GET  /api/memory/chatmem                   项目长期记忆（ChatMem MCP get_project_context）
 *
 * 所有路由都挂在 /api 下，自动继承 local token 鉴权。
 */

import type { Express } from 'express';
import {
  getConversation,
  getMeta,
  libraryStats,
  listConversations,
  searchLibrary,
} from '../library/store.js';
import { runImportAll } from '../library/importers.js';
import {
  getPaper,
  listPapers,
  kgStats,
  searchKgNodes,
  kgPaperNeighbors,
  kgConceptPapers,
} from '../library/store.js';
import { recallProjectContext } from '../kb/chatmem.js';
import { searchEvidence, verifyEvidenceClaims, evaluateEvidence } from '../library/evidence.js';

export function registerLibraryRoutes(app: Express): void {
  app.get('/api/library/stats', (_req, res) => {
    try {
      const stats = libraryStats();
      let lastImport: unknown = null;
      try {
        const raw = getMeta('lastImport');
        lastImport = raw ? JSON.parse(raw) : null;
      } catch {
        lastImport = null;
      }
      res.json({ ...stats, lastImport });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/library/sync', (_req, res) => {
    try {
      const summary = runImportAll();
      res.json({ ok: true, summary, stats: libraryStats() });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/library/conversations', (req, res) => {
    try {
      const source = typeof req.query.source === 'string' ? req.query.source : undefined;
      const project = typeof req.query.project === 'string' ? req.query.project : undefined;
      const q = typeof req.query.q === 'string' ? req.query.q : undefined;
      const limit = Number(req.query.limit) || 50;
      const offset = Number(req.query.offset) || 0;
      res.json({ conversations: listConversations({ source, project, q, limit, offset }) });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/library/conversations/:key', (req, res) => {
    try {
      const key = decodeURIComponent(req.params.key ?? '');
      const { conv, messages } = getConversation(key);
      if (!conv) return res.status(404).json({ error: '会话不存在' });
      res.json({ conversation: conv, messages });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // S7：论文库（ScanSci 证据库）
  app.get('/api/library/papers', (req, res) => {
    try {
      const q = typeof req.query.q === 'string' ? req.query.q : undefined;
      const limit = Number(req.query.limit) || 50;
      const offset = Number(req.query.offset) || 0;
      res.json({ papers: listPapers({ q, limit, offset }) });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/library/papers/:id', (req, res) => {
    try {
      const { paper, spans, references, citations } = getPaper(req.params.id ?? '');
      if (!paper) return res.status(404).json({ error: '论文不存在' });
      res.json({ paper, spans, references, citations });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /**
   * 句子级证据检索：查询路由 + 精确查找 + BM25/向量混合召回 + 特征重排。
   * body: { q, limit?, paperId? }
   */
  app.post('/api/library/evidence/search', async (req, res) => {
    try {
      const q = typeof req.body?.q === 'string' ? req.body.q.trim() : '';
      if (!q) return res.status(400).json({ error: '缺少查询 q' });
      const limit = Number(req.body?.limit) || 12;
      const paperId = typeof req.body?.paperId === 'string' ? req.body.paperId : null;
      res.json(await searchEvidence(q, { limit, paperId }));
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /**
   * 引用核验：引文存在性 + 主张/证据字符覆盖。
   * body: { claims: [{ claim, quote?, spanIds? }] }
   */
  app.post('/api/library/evidence/verify', async (req, res) => {
    try {
      const claims = Array.isArray(req.body?.claims) ? req.body.claims : [];
      if (claims.length === 0) return res.status(400).json({ error: '缺少 claims 数组' });
      res.json({ results: await verifyEvidenceClaims(claims) });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /**
   * 黄金集评测：body { cases: [{ query, relevantSpanIds }], k? }
   * 返回 Recall@k、MRR 与逐条明细。
   */
  app.post('/api/library/evidence/eval', async (req, res) => {
    try {
      const cases = Array.isArray(req.body?.cases) ? req.body.cases : [];
      if (cases.length === 0) return res.status(400).json({ error: '缺少 cases 数组' });
      const k = Number(req.body?.k) || 5;
      res.json(await evaluateEvidence(cases, k));
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // S8：知识图谱
  app.get('/api/library/kg/stats', (_req, res) => {
    try {
      res.json(kgStats());
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/library/kg/search', (req, res) => {
    try {
      const q = typeof req.query.q === 'string' ? req.query.q : '';
      const limit = Number(req.query.limit) || 30;
      res.json({ nodes: searchKgNodes(q, limit) });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/library/kg/paper/:id', (req, res) => {
    try {
      res.json(kgPaperNeighbors(req.params.id ?? ''));
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/library/kg/concept/:id/papers', (req, res) => {
    try {
      const limit = Number(req.query.limit) || 20;
      res.json({ papers: kgConceptPapers(req.params.id ?? '', limit) });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/library/search', (req, res) => {
    try {
      const q = typeof req.query.q === 'string' ? req.query.q : '';
      const limit = Number(req.query.limit) || 30;
      res.json({ hits: searchLibrary(q, limit) });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/memory/chatmem', async (req, res) => {
    try {
      const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : '';
      const q = typeof req.query.q === 'string' ? req.query.q : '项目记忆';
      if (!cwd) return res.status(400).json({ error: '缺少 cwd 参数' });
      const payload = await recallProjectContext(cwd, q, 5);
      if (!payload) return res.json({ available: false, payload: null });
      res.json({ available: true, payload });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });
}
