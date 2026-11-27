/**
 * 神经检索（RAG）模型服务配置。
 *
 * 真神经 embedding / cross-encoder 不随 Electron 打包模型：
 * 模型服务走 OpenAI 兼容的 embeddings + Cohere/Jina/SiliconFlow 兼容的 rerank，
 * 应用保持轻量；没配或调用失败时自动回退到本地 n-gram + 特征重排。
 *
 * 密钥独立存放（data/rag-provider.json，0600），不进 chat.db，
 * 接口只返回掩码与「是否已配置」，不回传明文。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { dataDirPath } from '../paths.js';

export interface RagEmbeddingConfig {
  enabled: boolean;
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 首次测试/建索引时探测到的维度；null = 尚未探测 */
  dimensions: number | null;
  batchSize: number;
}

export interface RagRerankConfig {
  enabled: boolean;
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 送给 cross-encoder 的候选数 */
  topN: number;
}

export interface RagConfig {
  embedding: RagEmbeddingConfig;
  rerank: RagRerankConfig;
}

const FILE = 'rag-provider.json';

const DEFAULTS: RagConfig = {
  embedding: {
    enabled: false,
    // SiliconFlow 是 bge-m3 / bge-reranker 的常见托管方；换成任意 OpenAI 兼容服务也可
    baseUrl: 'https://api.siliconflow.cn/v1',
    apiKey: '',
    model: 'BAAI/bge-m3',
    dimensions: null,
    batchSize: 32,
  },
  rerank: {
    enabled: false,
    baseUrl: 'https://api.siliconflow.cn/v1',
    apiKey: '',
    model: 'BAAI/bge-reranker-v2-m3',
    topN: 30,
  },
};

let cache: RagConfig | null = null;

function configPath(): string {
  return path.join(dataDirPath, FILE);
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function normalizeUrl(value: unknown, fallback: string): string {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!s) return fallback;
  return s.replace(/\/+$/, '');
}

function normalizeConfig(raw: unknown): RagConfig {
  const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const emb = (rec.embedding && typeof rec.embedding === 'object'
    ? rec.embedding
    : {}) as Record<string, unknown>;
  const rr = (rec.rerank && typeof rec.rerank === 'object' ? rec.rerank : {}) as Record<
    string,
    unknown
  >;
  const dimensions = Number(emb.dimensions);
  return {
    embedding: {
      enabled: emb.enabled === true,
      baseUrl: normalizeUrl(emb.baseUrl, DEFAULTS.embedding.baseUrl),
      apiKey: typeof emb.apiKey === 'string' ? emb.apiKey.trim() : '',
      model:
        typeof emb.model === 'string' && emb.model.trim()
          ? emb.model.trim()
          : DEFAULTS.embedding.model,
      dimensions: Number.isFinite(dimensions) && dimensions > 0 ? Math.floor(dimensions) : null,
      batchSize: clampInt(emb.batchSize, 1, 128, DEFAULTS.embedding.batchSize),
    },
    rerank: {
      enabled: rr.enabled === true,
      baseUrl: normalizeUrl(rr.baseUrl, DEFAULTS.rerank.baseUrl),
      apiKey: typeof rr.apiKey === 'string' ? rr.apiKey.trim() : '',
      model:
        typeof rr.model === 'string' && rr.model.trim()
          ? rr.model.trim()
          : DEFAULTS.rerank.model,
      topN: clampInt(rr.topN, 1, 100, DEFAULTS.rerank.topN),
    },
  };
}

export function getRagConfig(): RagConfig {
  if (cache) return cache;
  try {
    cache = normalizeConfig(JSON.parse(fs.readFileSync(configPath(), 'utf8')));
  } catch {
    cache = normalizeConfig(DEFAULTS);
  }
  return cache;
}

/**
 * 保存配置。apiKey 传空串 = **保留原值**（UI 不回显明文，留空就是「不改」）；
 * 传 `null` 才是显式清空。
 */
export function saveRagConfig(
  patch: Partial<{
    embedding: Partial<RagEmbeddingConfig> & { apiKey?: string | null };
    rerank: Partial<RagRerankConfig> & { apiKey?: string | null };
  }>
): RagConfig {
  const current = getRagConfig();
  const next = normalizeConfig({
    embedding: { ...current.embedding, ...patch.embedding },
    rerank: { ...current.rerank, ...patch.rerank },
  });
  if (patch.embedding && 'apiKey' in patch.embedding) {
    next.embedding.apiKey =
      patch.embedding.apiKey === null
        ? ''
        : patch.embedding.apiKey === ''
          ? current.embedding.apiKey
          : String(patch.embedding.apiKey).trim();
  }
  if (patch.rerank && 'apiKey' in patch.rerank) {
    next.rerank.apiKey =
      patch.rerank.apiKey === null
        ? ''
        : patch.rerank.apiKey === ''
          ? current.rerank.apiKey
          : String(patch.rerank.apiKey).trim();
  }
  fs.mkdirSync(dataDirPath, { recursive: true });
  const tmp = `${configPath()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, configPath());
  try {
    fs.chmodSync(configPath(), 0o600);
  } catch {
    /* Windows 语义有限 */
  }
  cache = next;
  return next;
}

/** 供前端展示的脱敏配置：不回传密钥明文。 */
export function publicRagConfig(config = getRagConfig()) {
  const mask = (key: string) => (key ? `••••••${key.slice(-4)}` : '');
  return {
    embedding: { ...config.embedding, apiKey: mask(config.embedding.apiKey) },
    rerank: { ...config.rerank, apiKey: mask(config.rerank.apiKey) },
    apiKeyPresent: {
      embedding: !!config.embedding.apiKey,
      rerank: !!config.rerank.apiKey,
    },
  };
}

/**
 * 向量 provider id：模型 + 维度。换模型/维度后旧向量自动失效（不会串用）。
 * 维度未知时返回 null —— 调用方应先用 test/索引探测维度。
 */
export function embeddingProviderId(
  config: RagEmbeddingConfig,
  dimensions?: number | null
): string | null {
  const dim = dimensions ?? config.dimensions;
  if (!dim || dim <= 0) return null;
  return `remote:${config.model}:${dim}`;
}

/** 配置指纹：仅用于日志/诊断，不含密钥。 */
export function ragConfigFingerprint(config = getRagConfig()): string {
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        embedding: { ...config.embedding, apiKey: '' },
        rerank: { ...config.rerank, apiKey: '' },
      })
    )
    .digest('hex')
    .slice(0, 12);
}
