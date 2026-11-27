/**
 * 神经检索（RAG）模型服务接口。
 *
 * 配置与索引分开：
 *   GET/PUT /api/rag/config       读写模型服务配置（密钥只回掩码）
 *   POST    /api/rag/test         真发一次 embedding + rerank
 *   GET     /api/rag/status       索引进度 / 向量数量
 *   POST    /api/rag/index/start  后台建/续建向量索引（body: { force? }）
 *   POST    /api/rag/index/cancel 取消当前索引
 */

import type { Express } from 'express';
import { publicRagConfig, getRagConfig, saveRagConfig } from '../rag/store.js';
import { testRagProvider } from '../rag/remote.js';
import {
  cancelRagIndex,
  ragIndexStatus,
  startRagIndex,
} from '../rag/indexer.js';

export function registerRagRoutes(app: Express): void {
  app.get('/api/rag/config', (_req, res) => {
    res.json(publicRagConfig());
  });

  app.put('/api/rag/config', (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const patch: Record<string, unknown> = {};
      if (body.embedding && typeof body.embedding === 'object') {
        const e = body.embedding as Record<string, unknown>;
        patch.embedding = {
          ...(typeof e.enabled === 'boolean' ? { enabled: e.enabled } : {}),
          ...(typeof e.baseUrl === 'string' ? { baseUrl: e.baseUrl } : {}),
          ...(typeof e.model === 'string' ? { model: e.model } : {}),
          ...(e.apiKey === null || typeof e.apiKey === 'string' ? { apiKey: e.apiKey } : {}),
          ...(typeof e.batchSize === 'number' ? { batchSize: e.batchSize } : {}),
        };
      }
      if (body.rerank && typeof body.rerank === 'object') {
        const r = body.rerank as Record<string, unknown>;
        patch.rerank = {
          ...(typeof r.enabled === 'boolean' ? { enabled: r.enabled } : {}),
          ...(typeof r.baseUrl === 'string' ? { baseUrl: r.baseUrl } : {}),
          ...(typeof r.model === 'string' ? { model: r.model } : {}),
          ...(r.apiKey === null || typeof r.apiKey === 'string' ? { apiKey: r.apiKey } : {}),
          ...(typeof r.topN === 'number' ? { topN: r.topN } : {}),
        };
      }
      saveRagConfig(patch as Parameters<typeof saveRagConfig>[0]);
      res.json(publicRagConfig());
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/rag/test', async (_req, res) => {
    try {
      const config = getRagConfig();
      if (!config.embedding.enabled && !config.rerank.enabled) {
        return res.status(400).json({ error: '先启用 embedding 或 rerank' });
      }
      const result = await testRagProvider(config);
      // 测试成功时把探测到的向量维度落盘，建索引时直接复用
      if (result.embedding.ok && result.embedding.dimensions > 0) {
        saveRagConfig({ embedding: { dimensions: result.embedding.dimensions } });
      }
      res.json({ ...result, config: publicRagConfig() });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/rag/status', (_req, res) => {
    try {
      res.json(ragIndexStatus());
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/rag/index/start', (req, res) => {
    try {
      const force = req.body?.force === true;
      res.json(startRagIndex(force));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/rag/index/cancel', (_req, res) => {
    try {
      res.json(cancelRagIndex());
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });
}
