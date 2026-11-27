/**
 * 远程神经 embedding 的后台索引器。
 *
 * 29k 条论文 span 的向量不可能在一次请求里同步算完，所以：
 *   · 索引在后台分批跑，搜索先继续用已有向量（没索引完就回退本地 n-gram）；
 *   · 状态在内存里暴露进度，UI 轮询；
 *   · 失败保留已写入的部分，下次 start 从缺口继续。
 */

import { libraryDb } from '../library/store.js';
import { KB_VECTOR_DIM } from '../kb/embedding.js';
import { embedRemote } from './remote.js';
import {
  embeddingProviderId,
  getRagConfig,
  saveRagConfig,
  type RagEmbeddingConfig,
} from './store.js';

export type RagIndexStateName = 'idle' | 'running' | 'done' | 'error' | 'cancelled';

export interface RagIndexStatus {
  state: RagIndexStateName;
  total: number;
  done: number;
  provider: string | null;
  model: string;
  dimensions: number | null;
  batchSize: number;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  latencyMs: number;
  /** 当前库里的远程向量总数（跨 provider） */
  remoteVectorCount: number;
}

let state: RagIndexStateName = 'idle';
let total = 0;
let done = 0;
let startedAt: string | null = null;
let finishedAt: string | null = null;
let error: string | null = null;
let startedMs = 0;
let running = false;
let cancelled = false;

function countSpans(): number {
  try {
    return (
      libraryDb().prepare('SELECT COUNT(*) AS n FROM paper_span WHERE length(text) > 0').get() as {
        n: number;
      }
    ).n;
  } catch {
    return 0;
  }
}

function countRemoteVectors(): number {
  try {
    return (
      libraryDb()
        .prepare("SELECT COUNT(*) AS n FROM paper_span_vec WHERE provider LIKE 'remote:%'")
        .get() as { n: number }
    ).n;
  } catch {
    return 0;
  }
}

function countVectorsFor(provider: string | null): number {
  if (!provider) return 0;
  try {
    return (
      libraryDb()
        .prepare('SELECT COUNT(*) AS n FROM paper_span_vec WHERE provider = ?')
        .get(provider) as { n: number }
    ).n;
  } catch {
    return 0;
  }
}

export function ragIndexStatus(): RagIndexStatus {
  const cfg = getRagConfig();
  const provider = embeddingProviderId(cfg.embedding);
  const all = countSpans();
  const indexed = countVectorsFor(provider);
  return {
    state: running ? 'running' : state,
    total: running ? total : all,
    done: running ? done : indexed,
    provider,
    model: cfg.embedding.model,
    dimensions: cfg.embedding.dimensions,
    batchSize: cfg.embedding.batchSize,
    startedAt,
    finishedAt,
    error,
    latencyMs: startedMs ? Date.now() - startedMs : 0,
    remoteVectorCount: countRemoteVectors(),
  };
}

/** 取消正在跑的索引（当前批次结束后停止）。 */
export function cancelRagIndex(): RagIndexStatus {
  if (running) {
    cancelled = true;
    state = 'cancelled';
  }
  return ragIndexStatus();
}

function delay(ms = 0): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function runIndex(force: boolean): Promise<void> {
  const cfg = getRagConfig();
  const emb: RagEmbeddingConfig = cfg.embedding;
  if (!emb.enabled) throw new Error('神经向量未启用');
  const d = libraryDb();

  // 维度必须先探测：provider id 由模型 + 维度组成，不能边写边变
  let dimensions = emb.dimensions;
  if (!dimensions) {
    const probe = await embedRemote(['dimension probe'], emb);
    dimensions = probe.dimensions;
    if (!dimensions) throw new Error('embedding 服务没有返回向量维度');
    saveRagConfig({ embedding: { dimensions } });
    emb.dimensions = dimensions;
  }
  const provider = embeddingProviderId(emb, dimensions);
  if (!provider) throw new Error('无法计算 embedding provider id');

  if (force) {
    d.prepare('DELETE FROM paper_span_vec WHERE provider = ?').run(provider);
  }
  const missing = d
    .prepare(
      `SELECT sp.span_id, sp.text
       FROM paper_span sp
       LEFT JOIN paper_span_vec v ON v.span_id = sp.span_id AND v.provider = ?
       WHERE v.span_id IS NULL AND length(sp.text) > 0`
    )
    .all(provider) as Array<{ span_id: string; text: string }>;

  total = missing.length;
  done = 0;
  if (missing.length === 0) {
    state = 'done';
    finishedAt = new Date().toISOString();
    return;
  }

  const insert = d.prepare(
    'INSERT OR REPLACE INTO paper_span_vec(span_id, provider, dim, vec, updated_at) VALUES(?,?,?,?,?)'
  );
  const batchSize = Math.min(128, Math.max(1, emb.batchSize || 32));

  for (let i = 0; i < missing.length; i += batchSize) {
    if (cancelled) {
      state = 'cancelled';
      finishedAt = new Date().toISOString();
      return;
    }
    const batch = missing.slice(i, i + batchSize);
    const result = await embedRemote(
      batch.map(row => row.text),
      emb
    );
    if (result.dimensions !== dimensions) {
      throw new Error(
        `embedding 维度发生变化（${dimensions} → ${result.dimensions}），请清空索引后重建`
      );
    }
    const at = new Date().toISOString();
    d.exec('BEGIN');
    try {
      for (let j = 0; j < batch.length; j += 1) {
        const vec = result.vectors[j];
        if (!vec) continue;
        insert.run(
          batch[j]!.span_id,
          provider,
          result.dimensions,
          Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength),
          at
        );
      }
      d.exec('COMMIT');
    } catch (err) {
      try {
        d.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw err;
    }
    done += batch.length;
    // 让出事件循环，避免长索引把 app 的 HTTP 线程卡死
    await delay(0);
  }
  state = 'done';
  finishedAt = new Date().toISOString();
}

/** 启动（或继续）后台索引。已在跑时直接返回当前状态。 */
export function startRagIndex(force = false): RagIndexStatus {
  if (running) return ragIndexStatus();
  const cfg = getRagConfig();
  if (!cfg.embedding.enabled) throw new Error('神经向量未启用');
  running = true;
  cancelled = false;
  state = 'running';
  error = null;
  startedAt = new Date().toISOString();
  finishedAt = null;
  startedMs = Date.now();
  // provider 未知时进度先按全库算；探测维度后 runIndex 会修正 total
  total = countSpans();
  done = countVectorsFor(embeddingProviderId(cfg.embedding));
  void runIndex(force)
    .catch(err => {
      state = 'error';
      error = (err as Error).message;
      finishedAt = new Date().toISOString();
    })
    .finally(() => {
      running = false;
    });
  return ragIndexStatus();
}

/** 供检索层判断：远程 provider 是否有可用向量。 */
export function activeRemoteVectorInfo(): {
  provider: string | null;
  dimensions: number | null;
  count: number;
} {
  const cfg = getRagConfig();
  const provider = embeddingProviderId(cfg.embedding);
  if (!cfg.embedding.enabled || !provider) {
    return { provider: null, dimensions: cfg.embedding.dimensions, count: 0 };
  }
  return {
    provider,
    dimensions: cfg.embedding.dimensions,
    count: countVectorsFor(provider),
  };
}
