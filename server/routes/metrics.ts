/**
 * S6：评估指标接口。
 *
 *   GET /api/metrics/overview   一次返回全部指标（只读、零模型调用）
 *
 * 前端评估面板按需拉取；数据量级都是本地 SQL 聚合，毫秒级。
 */

import type { Express } from 'express';
import { computeMetrics } from '../metrics.js';

export function registerMetricsRoutes(app: Express): void {
  app.get('/api/metrics/overview', (_req, res) => {
    try {
      res.json(computeMetrics());
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });
}
