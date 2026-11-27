/**
 * S5/P3：记忆整理（consolidation）。
 *
 * 当前做三件确定性的清理（零模型调用，可夜间跑）：
 *   1. 过期交接：handoff 类型只对「接着干」有意义，默认 3 天后失效
 *      （status=expired + valid_to，历史仍可查）；
 *   2. 清理孤儿候选：与 active 完全同文（normalized 相同）的候选直接作废；
 *   3. 统计输出：每次整理返回摘要，写日志。
 *
 * 后续可扩展：LLM 合并提案、wiki 重建、跨项目实体归并。
 */

import {
  getMeta,
  listMemories,
  normalizeClaim,
  setMeta,
  invalidateMemory,
} from './store.js';

export interface ConsolidationSummary {
  expiredHandoffs: number;
  dedupedCandidates: number;
  elapsedMs: number;
  ranAt: string;
}

export function runConsolidation(opts?: { handoffTtlDays?: number }): ConsolidationSummary {
  const t0 = Date.now();
  const ttlDays = Math.min(Math.max(opts?.handoffTtlDays ?? 3, 1), 90);
  const cutoff = Date.now() - ttlDays * 24 * 60 * 60 * 1000;
  let expiredHandoffs = 0;

  // 1) 过期交接
  try {
    const handoffs = listMemories({ status: 'active', type: 'handoff', limit: 500 });
    const stale = handoffs.filter(m => (m.recorded_at ?? 0) < cutoff && m.type === 'handoff');
    for (const m of stale) {
      if (invalidateMemory(m.id, 'system:consolidate', `handoff 超过 ${ttlDays} 天，自动失效`)) {
        expiredHandoffs += 1;
      }
    }
  } catch {
    /* 忽略单项失败 */
  }

  // 2) 同文候选清理（与 active 完全同 normalized 的候选）
  let dedupedCandidates = 0;
  try {
    const active = listMemories({ status: 'active', limit: 500 });
    const activeByKey = new Map<string, string>();
    for (const m of active) {
      const key = `${m.scope}|${m.scope_key ?? ''}|${m.type}|${m.normalized_claim}`;
      if (!activeByKey.has(key)) activeByKey.set(key, m.id);
    }
    const candidates = listMemories({ status: 'candidate', limit: 500 });
    for (const c of candidates) {
      const key = `${c.scope}|${c.scope_key ?? ''}|${c.type}|${normalizeClaim(c.claim)}`;
      if (activeByKey.has(key)) {
        invalidateMemory(c.id, 'system:consolidate', '已有同文 active 记忆，候选作废');
        dedupedCandidates += 1;
      }
    }
  } catch {
    /* 忽略 */
  }

  const summary: ConsolidationSummary = {
    expiredHandoffs,
    dedupedCandidates,
    elapsedMs: Date.now() - t0,
    ranAt: new Date().toISOString(),
  };
  try {
    setMeta('lastConsolidation', JSON.stringify(summary));
  } catch {
    /* ignore */
  }
  return summary;
}

export function lastConsolidation(): ConsolidationSummary | null {
  try {
    const raw = getMeta('lastConsolidation');
    return raw ? (JSON.parse(raw) as ConsolidationSummary) : null;
  } catch {
    return null;
  }
}
