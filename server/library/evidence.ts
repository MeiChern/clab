/**
 * 证据检索（RAG 检索层 v1）。
 *
 * 这是 2026-11-27「本地知识与法规库的 RAG 技术选型」那轮讨论的落地版：
 *
 *   查询理解/路由 → 精确查找（DOI/span/标题/条号）→ 混合召回（BM25 + 本地向量）
 *   → RRF 融合 → 特征重排 → 句子级证据 + 可核验引用
 *
 * 约束与边界：
 *   · 向量是**本地字符 n-gram 哈希投影**（复用 kb/embedding.ts），不是神经网络
 *     embedding；零依赖、零联网，能补标点/空白/同义改写造成的词法漏召。
 *   · 重排是**特征重排**（短语命中、词项覆盖、向量相似、章节），不是 cross-encoder；
 *     需要更强精度时可在这一层替换成 bge-reranker / LLM rerank。
 *   · 法规条目需要结构化语料（法名-章-节-条）。本机没有法规库，检测到
 *     「《法名》第 N 条」时只做路由标记 + 降级全文检索，不假装能精确到条。
 *   · 引用核验 = 引文是否在原文中真实存在（确定性）+ 主张与证据的字符级覆盖
 *     （启发式支持度）。NLI/Jev 级别的语义判定留作可选升级点。
 */

import {
  type PaperRow,
  type PaperSpanRow,
  getCitationsForSpans,
  getPaper,
  getPaperRevision,
  getSpan,
  libraryDb,
} from './store.js';
import {
  KB_VECTOR_DIM,
  KB_VECTOR_PROVIDER_ID,
  cosineSimilarity,
  deserializeVector,
  embedText,
  serializeVector,
} from '../kb/embedding.js';
import {
  embeddingProviderId,
  getRagConfig,
  type RagEmbeddingConfig,
} from '../rag/store.js';
import { embedRemote, rerankRemote } from '../rag/remote.js';
import { activeRemoteVectorInfo } from '../rag/indexer.js';

export type EvidenceRoute =
  | 'semantic'
  | 'multi'
  | 'exact-doi'
  | 'exact-title'
  | 'exact-span'
  | 'legal-citation';

export type EvidenceRetrieval = 'bm25' | 'hybrid';

export interface EvidenceCitation {
  citation_id: string;
  marker: string;
  char_start: number | null;
  char_end: number | null;
  block_id: string | null;
  references: Array<{
    ref_key: string;
    raw: string;
    year: number | null;
    doi: string | null;
    url: string | null;
    match_status: 'confirmed' | 'ambiguous' | 'unmatched';
    matched_paper_id: string | null;
  }>;
}

export interface EvidenceHit {
  span_id: string;
  paper_id: string;
  paper_title: string | null;
  year: number | null;
  doi: string | null;
  section: string | null;
  section_kind: string | null;
  anchor: string | null;
  text: string;
  snippet: string;
  score: number;
  vector_similarity: number | null;
  lexical_rank: number | null;
  vector_rank: number | null;
  /** 远程 cross-encoder 的分数；未启用重排时为 null */
  rerank_score: number | null;
  reasons: string[];
  /** 这一段正文里可回链的文末条目；没有识别到引文时为空。 */
  citations: EvidenceCitation[];
}

export interface EvidenceExactPaper {
  paper_id: string;
  title: string | null;
  year: number | null;
  doi: string | null;
  span_count: number;
}

export interface EvidenceSearchResult {
  query: string;
  /** 查询绑定的论文库发布 revision；0 = 还未发布过 */
  revision: number;
  route: EvidenceRoute;
  retrieval: EvidenceRetrieval;
  /** 进入融合的候选数 */
  candidates: number;
  /** 进入融合的向量候选数 */
  vectorCandidates: number;
  /** 实际使用的向量 provider（本地 n-gram 或 remote:<model>:<dim>） */
  vectorProvider: string;
  vectorSource: 'local-ngram' | 'remote' | 'snapshot';
  /** 实际使用的重排器 */
  rerank: 'feature' | 'cross-encoder';
  rerankModel: string | null;
  /** 子查询（多子句时非空） */
  subqueries: string[];
  /** 首次检索时补齐向量的条数 / 耗时（之后为 0） */
  vectorsBackfilled: number;
  backfillMs: number;
  latencyMs: number;
  exactPaper: EvidenceExactPaper | null;
  exactSpan: EvidenceHit | null;
  warning: string | null;
  hits: EvidenceHit[];
}

export interface EvidenceVerifyClaim {
  claim: string;
  /** 可选：被引用的原文摘录；提供时先做确定性存在性检查 */
  quote?: string;
  /** 可选：限定在哪些 span 内核对 */
  spanIds?: string[];
}

export interface EvidenceVerifyResult {
  claim: string;
  quote: string | null;
  status: 'verified' | 'weak' | 'unsupported';
  /** 引文是否在原文中真实存在；未提供 quote 时为 null */
  quoteFound: boolean | null;
  /** 主张与最佳证据的字符 bigram 覆盖率（0–1） */
  supportScore: number;
  method: 'quote+bigram' | 'retrieval+bigram';
  evidence: EvidenceHit[];
  note: string;
}

const MAX_QUERY_CHARS = 400;
const LEX_LIMIT = 80;
const VEC_LIMIT = 80;
/** n-gram 哈希投影的噪声底约 0.15–0.25；低于 0.22 不进入融合。 */
const VEC_MIN_SIMILARITY = 0.22;
const RRF_K = 60;

function normalizeForMatch(text: string): string {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

function charBigrams(text: string): Set<string> {
  const chars = Array.from(normalizeForMatch(text));
  const out = new Set<string>();
  if (chars.length < 2) {
    if (chars.length === 1) out.add(chars[0]!);
    return out;
  }
  for (let i = 0; i + 1 < chars.length; i += 1) out.add(chars[i]! + chars[i + 1]!);
  return out;
}

function coverageOf(claim: string, text: string): number {
  const grams = charBigrams(claim);
  if (grams.size === 0) return 0;
  const target = normalizeForMatch(text);
  let hit = 0;
  for (const g of grams) if (target.includes(g)) hit += 1;
  return hit / grams.size;
}

function makeSnippet(text: string, query: string): string {
  const plain = text.replace(/\s+/g, ' ').trim();
  if (!plain) return '';
  const q = query.trim();
  if (q) {
    const idx = plain.toLowerCase().indexOf(q.toLowerCase());
    if (idx >= 0) {
      const start = Math.max(0, idx - 50);
      return `${start > 0 ? '…' : ''}${plain.slice(start, start + 260)}${plain.length > start + 260 ? '…' : ''}`;
    }
  }
  return plain.length > 260 ? `${plain.slice(0, 260)}…` : plain;
}

interface RouteInfo {
  route: EvidenceRoute;
  doi?: string;
  spanId?: string;
  title?: string;
  legal?: { law: string; article: string };
  subqueries: string[];
}

function routeQuery(query: string): RouteInfo {
  const q = query.trim();
  const doi = /\b(10\.\d{4,9}\/[^\s"'<>]+)/i.exec(q)?.[1];
  const spanId =
    /\b((?:md-block|span)[-_][A-Za-z0-9._-]{4,}|[A-Za-z0-9_-]{6,}\.s\d{3,})\b/.exec(q)?.[1];
  const legal = /(《([^》]{1,80})》)\s*第\s*([0-9一二三四五六七八九十百千零〇两]+)\s*条/.exec(q);
  const quotedTitle = /[“"「]([^”"」]{4,140})[”"」]/.exec(q)?.[1];

  const parts = q
    .split(/[;；\n]+/)
    .map(s => s.trim())
    .filter(s => Array.from(s).length >= 4);
  const subqueries = parts.length > 1 ? parts.slice(0, 4) : [];

  if (doi) return { route: 'exact-doi', doi, subqueries };
  if (spanId) return { route: 'exact-span', spanId, subqueries };
  if (legal) {
    return {
      route: 'legal-citation',
      legal: { law: legal[2]!, article: legal[3]! },
      subqueries,
    };
  }
  if (quotedTitle) return { route: 'exact-title', title: quotedTitle, subqueries };
  if (subqueries.length) return { route: 'multi', subqueries };
  return { route: 'semantic', subqueries };
}

function findPaperByDoi(doi: string): PaperRow | null {
  const d = libraryDb();
  try {
    return (
      (d
        .prepare('SELECT * FROM paper WHERE lower(doi) = lower(?) LIMIT 1')
        .get(doi) as unknown as PaperRow | undefined) ?? null
    );
  } catch {
    return null;
  }
}

function findPaperByTitle(title: string): PaperRow | null {
  const d = libraryDb();
  const needle = normalizeForMatch(title);
  if (!needle) return null;
  try {
    const rows = d
      .prepare('SELECT * FROM paper WHERE title IS NOT NULL LIMIT 500')
      .all() as unknown as PaperRow[];
    let best: PaperRow | null = null;
    for (const row of rows) {
      const t = normalizeForMatch(row.title ?? '');
      if (!t) continue;
      if (t === needle || (needle.length >= 6 && t.includes(needle)) || (t.length >= 6 && needle.includes(t))) {
        if (!best || t.length > normalizeForMatch(best.title ?? '').length) best = row;
      }
    }
    return best;
  } catch {
    return null;
  }
}

function exactPaperOf(paper: PaperRow | null): EvidenceExactPaper | null {
  if (!paper) return null;
  return {
    paper_id: paper.paper_id,
    title: paper.title,
    year: paper.year,
    doi: paper.doi,
    span_count: paper.span_count,
  };
}

function toHit(
  span: PaperSpanRow,
  paper: PaperRow,
  query: string,
  extra: Partial<EvidenceHit> = {}
): EvidenceHit {
  return {
    span_id: span.span_id,
    paper_id: span.paper_id,
    paper_title: paper.title,
    year: paper.year,
    doi: paper.doi,
    section: span.section,
    section_kind: span.section_kind,
    anchor: span.anchor,
    text: span.text,
    snippet: makeSnippet(span.text, query),
    score: 0,
    vector_similarity: null,
    lexical_rank: null,
    vector_rank: null,
    rerank_score: null,
    reasons: [],
    citations: [],
    ...extra,
  };
}

function getPaperSafe(paperId: string): PaperRow | null {
  try {
    return getPaper(paperId).paper;
  } catch {
    return null;
  }
}

function getSpanSafe(spanId: string): PaperSpanRow | null {
  try {
    return getSpan(spanId);
  } catch {
    return null;
  }
}

/**
 * 首次检索时补齐向量。29k 条 span 只在这一步算一次，之后按 provider 复用。
 * 失败不阻断检索：返回已补齐条数，检索继续走 BM25。
 */
function ensureVectors(): { backfilled: number; total: number; elapsedMs: number } {
  const started = Date.now();
  const d = libraryDb();
  try {
    d.exec(`
      CREATE TABLE IF NOT EXISTS paper_span_vec (
        span_id    TEXT PRIMARY KEY,
        provider   TEXT NOT NULL,
        dim        INTEGER NOT NULL,
        vec        BLOB NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_span_vec_provider ON paper_span_vec(provider);
    `);
  } catch {
    return { backfilled: 0, total: 0, elapsedMs: Date.now() - started };
  }

  const total = (d.prepare('SELECT COUNT(*) AS n FROM paper_span').get() as { n: number }).n;
  const have = (
    d
      .prepare('SELECT COUNT(*) AS n FROM paper_span_vec WHERE provider = ?')
      .get(KB_VECTOR_PROVIDER_ID) as { n: number }
  ).n;
  if (have >= total) return { backfilled: 0, total, elapsedMs: Date.now() - started };

  let backfilled = 0;
  try {
    const missing = d
      .prepare(
        `SELECT sp.span_id, sp.text
         FROM paper_span sp
         LEFT JOIN paper_span_vec v
           ON v.span_id = sp.span_id AND v.provider = ?
         WHERE v.span_id IS NULL`
      )
      .all(KB_VECTOR_PROVIDER_ID) as Array<{ span_id: string; text: string }>;
    if (missing.length === 0) return { backfilled: 0, total, elapsedMs: Date.now() - started };
    const ins = d.prepare(
      'INSERT OR REPLACE INTO paper_span_vec(span_id, provider, dim, vec, updated_at) VALUES(?,?,?,?,?)'
    );
    const at = new Date().toISOString();
    d.exec('BEGIN');
    try {
      for (const row of missing) {
        const vec = embedText(row.text ?? '');
        ins.run(row.span_id, KB_VECTOR_PROVIDER_ID, KB_VECTOR_DIM, serializeVector(vec), at);
        backfilled += 1;
      }
      d.exec('COMMIT');
    } catch (err) {
      d.exec('ROLLBACK');
      throw err;
    }
  } catch {
    /* 向量失败时保留已插入的部分；检索会退化为 BM25 */
  }
  return { backfilled, total, elapsedMs: Date.now() - started };
}

interface RankedId {
  span_id: string;
  rank: number;
}

function lexicalSearch(query: string, limit: number, paperId?: string | null): RankedId[] {
  const d = libraryDb();
  const chars = Array.from(query).length;
  if (chars >= 3) {
    try {
      const paperClause = paperId ? 'AND sp.paper_id = ?' : '';
      const args: Array<string | number> = paperId ? [query, paperId, limit] : [query, limit];
      const rows = d
        .prepare(
          `SELECT sp.span_id AS span_id, bm25(paper_span_fts) AS rank
           FROM paper_span_fts f
           JOIN paper_span sp ON sp.text = f.text
           WHERE paper_span_fts MATCH ? ${paperClause}
           ORDER BY rank LIMIT ?`
        )
        .all(...args) as unknown as RankedId[];
      if (rows.length > 0) return rows;
    } catch {
      /* MATCH 语法错误 → LIKE 兜底 */
    }
  }
  try {
    const paperClause = paperId ? 'AND paper_id = ?' : '';
    const args: Array<string | number> = paperId ? [`%${query}%`, paperId, limit] : [`%${query}%`, limit];
    return d
      .prepare(
        `SELECT span_id, 0 AS rank FROM paper_span
         WHERE text LIKE ? ${paperClause} LIMIT ?`
      )
      .all(...args) as unknown as RankedId[];
  } catch {
    return [];
  }
}

interface VectorId {
  span_id: string;
  similarity: number;
}

/**
 * 向量缓存：29k 条 × 512B ≈ 15MB，读一次常驻内存。
 *
 * 每次请求都从 SQLite 读 15MB BLOB 会让单次检索多花 200–500ms；用
 * `(count, max(updated_at))` 做版本戳，重新导入/补齐向量后自动失效。
 */
let vectorCache: {
  provider: string;
  count: number;
  stamp: string;
  rows: Array<{ span_id: string; vec: Float32Array }>;
} | null = null;

function loadVectorRows(): Array<{ span_id: string; vec: Float32Array }> {
  const d = libraryDb();
  const meta = d
    .prepare(
      'SELECT COUNT(*) AS n, COALESCE(MAX(updated_at), \'\') AS stamp FROM paper_span_vec WHERE provider = ?'
    )
    .get(KB_VECTOR_PROVIDER_ID) as { n: number; stamp: string };
  if (
    vectorCache &&
    vectorCache.provider === KB_VECTOR_PROVIDER_ID &&
    vectorCache.count === meta.n &&
    vectorCache.stamp === meta.stamp
  ) {
    return vectorCache.rows;
  }
  const raw = d
    .prepare('SELECT span_id, vec FROM paper_span_vec WHERE provider = ?')
    .all(KB_VECTOR_PROVIDER_ID) as Array<{ span_id: string; vec: unknown }>;
  const rows: Array<{ span_id: string; vec: Float32Array }> = [];
  for (const row of raw) {
    const vec = deserializeVector(row.vec, KB_VECTOR_DIM);
    if (vec) rows.push({ span_id: row.span_id, vec });
  }
  vectorCache = { provider: KB_VECTOR_PROVIDER_ID, count: meta.n, stamp: meta.stamp, rows };
  return rows;
}

function vectorSearch(query: string, limit: number): VectorId[] {
  try {
    const qvec = embedText(query);
    const scored: VectorId[] = [];
    for (const row of loadVectorRows()) {
      const sim = cosineSimilarity(qvec, row.vec);
      if (sim >= VEC_MIN_SIMILARITY) scored.push({ span_id: row.span_id, similarity: sim });
    }
    scored.sort((a, b) => b.similarity - a.similarity);
    return scored.slice(0, limit);
  } catch {
    return [];
  }
}

/**
 * 远程神经向量召回：一次把该 provider 的向量读进来，给所有子查询复用。
 * 29k × 1024 维 float32 ≈ 119MB；只读不缓存，避免常驻内存翻倍。
 */
function remoteVectorSearchMany(
  queryVectors: Float32Array[],
  provider: string,
  limit: number
): VectorId[][] {
  const d = libraryDb();
  let rows: Array<{ span_id: string; vec: unknown }>;
  try {
    rows = d
      .prepare('SELECT span_id, vec FROM paper_span_vec WHERE provider = ?')
      .all(provider) as Array<{ span_id: string; vec: unknown }>;
  } catch {
    return queryVectors.map(() => []);
  }
  const decoded: Array<{ span_id: string; vec: Float32Array }> = [];
  for (const row of rows) {
    const blob = row.vec;
    const bytes =
      blob instanceof Uint8Array
        ? blob.byteLength
        : blob instanceof ArrayBuffer
          ? blob.byteLength
          : 0;
    if (!bytes || bytes % 4 !== 0) continue;
    const vec = deserializeVector(blob, bytes / 4);
    if (vec) decoded.push({ span_id: row.span_id, vec });
  }
  return queryVectors.map(qvec => {
    const scored: VectorId[] = [];
    for (const row of decoded) {
      if (row.vec.length !== qvec.length) continue;
      const sim = cosineSimilarity(qvec, row.vec);
      if (sim >= 0.2) scored.push({ span_id: row.span_id, similarity: sim });
    }
    scored.sort((a, b) => b.similarity - a.similarity);
    return scored.slice(0, limit);
  });
}

export async function searchEvidence(
  rawQuery: string,
  opts: { limit?: number; paperId?: string | null } = {}
): Promise<EvidenceSearchResult> {
  const started = Date.now();
  const query = String(rawQuery ?? '').trim().slice(0, MAX_QUERY_CHARS);
  const limit = Math.min(Math.max(opts.limit ?? 12, 1), 50);
  const vectorState = ensureVectors();
  const routeInfo = routeQuery(query);
  // 用户直接粘贴一条 span id（ScanSci 的 id 形态不统一）：先查库确认存在
  if (!routeInfo.spanId && !routeInfo.doi && !routeInfo.title && !routeInfo.legal) {
    if (getSpanSafe(query)) {
      routeInfo.route = 'exact-span';
      routeInfo.spanId = query;
    }
  }
  const d = libraryDb();

  let exactPaper: PaperRow | null = null;
  let exactSpan: PaperSpanRow | null = null;
  let warning: string | null = null;

  if (routeInfo.doi) {
    exactPaper = findPaperByDoi(routeInfo.doi);
    if (!exactPaper) warning = `没有找到 DOI 为 ${routeInfo.doi} 的本地论文，已退化为全文检索。`;
  } else if (routeInfo.spanId) {
    exactSpan = getSpanSafe(routeInfo.spanId);
    if (exactSpan) exactPaper = getPaperSafe(exactSpan.paper_id);
    else warning = `证据句子 ${routeInfo.spanId} 不存在，已退化为全文检索。`;
  } else if (routeInfo.title) {
    exactPaper = findPaperByTitle(routeInfo.title);
    if (!exactPaper) warning = `没有找到标题匹配「${routeInfo.title}」的本地论文，已退化为全文检索。`;
  } else if (routeInfo.legal) {
    warning = `本地还没有结构化的法规库，无法按「${routeInfo.legal.law}」第 ${routeInfo.legal.article} 条精确到条；已退化为全文检索。`;
  }

  const paperIdForSearch = exactPaper?.paper_id ?? opts.paperId ?? null;
  const subqueries = routeInfo.subqueries.length ? routeInfo.subqueries : [query];
  const addWarning = (msg: string) => {
    warning = warning ? `${warning} ${msg}` : msg;
  };

  /* ── 神经向量：配置了模型服务且索引里已有当前 provider 的向量才启用 ── */
  const rag = getRagConfig();
  const remoteInfo = activeRemoteVectorInfo();
  let useRemoteVectors = false;
  let remoteProvider = '';
  let remoteQueryVectors: Float32Array[] = [];
  if (remoteInfo.provider && remoteInfo.count > 0) {
    try {
      const embedded = await embedRemote(subqueries, rag.embedding);
      if (remoteInfo.dimensions && embedded.dimensions !== remoteInfo.dimensions) {
        addWarning(
          `神经向量维度不一致（配置 ${remoteInfo.dimensions}，服务返回 ${embedded.dimensions}），已回退本地向量；请重建索引。`
        );
      } else {
        useRemoteVectors = true;
        remoteProvider = remoteInfo.provider;
        remoteQueryVectors = embedded.vectors;
      }
    } catch (err) {
      addWarning(
        `神经向量检索失败，已回退本地 n-gram：${(err as Error).message}`
      );
    }
  }
  const remoteVecResults = useRemoteVectors
    ? remoteVectorSearchMany(remoteQueryVectors, remoteProvider, VEC_LIMIT)
    : [];
  const vectorProvider = useRemoteVectors ? remoteProvider : KB_VECTOR_PROVIDER_ID;

  const fused = new Map<
    string,
    { rrf: number; bestSim: number; lexRank: number | null; vecRank: number | null }
  >();
  let candidates = 0;
  let vectorCandidates = 0;

  const add = (
    id: string,
    weight: number,
    lexRank: number | null,
    vecRank: number | null,
    sim: number | null
  ) => {
    if (!id) return;
    const item = fused.get(id) ?? {
      rrf: 0,
      bestSim: 0,
      lexRank: null,
      vecRank: null,
    };
    if (lexRank !== null) {
      item.rrf += weight / (RRF_K + lexRank + 1);
      item.lexRank = item.lexRank === null ? lexRank : Math.min(item.lexRank, lexRank);
    }
    if (vecRank !== null) {
      item.rrf += weight / (RRF_K + vecRank + 1);
      item.vecRank = item.vecRank === null ? vecRank : Math.min(item.vecRank, vecRank);
    }
    if (sim !== null) item.bestSim = Math.max(item.bestSim, sim);
    fused.set(id, item);
  };

  for (let qi = 0; qi < subqueries.length; qi += 1) {
    const q = subqueries[qi]!;
    const weight = qi === 0 ? 1 : 0.8;
    const lex = lexicalSearch(q, LEX_LIMIT, paperIdForSearch);
    const vec = remoteVecResults[qi] ?? vectorSearch(q, VEC_LIMIT);
    candidates += lex.length;
    vectorCandidates += vec.length;
    lex.forEach((row, idx) => add(row.span_id, weight, idx, null, null));
    vec.forEach((row, idx) => add(row.span_id, weight, null, idx, row.similarity));
  }

  if (exactSpan) {
    const item = fused.get(exactSpan.span_id) ?? {
      rrf: 0,
      bestSim: 0,
      lexRank: null,
      vecRank: null,
    };
    item.rrf += 2;
    fused.set(exactSpan.span_id, item);
  }

  const ids = [...fused.keys()].slice(0, 240);
  if (ids.length === 0) {
    return {
      query,
      revision: getPaperRevision(),
      route: routeInfo.route,
      retrieval: vectorCandidates > 0 ? 'hybrid' : 'bm25',
      candidates,
      vectorCandidates,
      vectorProvider,
      vectorSource: useRemoteVectors ? 'remote' : 'local-ngram',
      rerank: 'feature',
      rerankModel: null,
      subqueries: routeInfo.subqueries,
      vectorsBackfilled: vectorState.backfilled,
      backfillMs: vectorState.elapsedMs,
      latencyMs: Date.now() - started,
      exactPaper: exactPaperOf(exactPaper),
      exactSpan: exactSpan && exactPaper ? toHit(exactSpan, exactPaper, query) : null,
      warning,
      hits: [],
    };
  }

  const placeholders = ids.map(() => '?').join(',');
  const rows = d
    .prepare(
      `SELECT sp.*, p.title AS paper_title, p.year AS paper_year, p.doi AS paper_doi
       FROM paper_span sp JOIN paper p ON p.paper_id = sp.paper_id
       WHERE sp.span_id IN (${placeholders})`
    )
    .all(...ids) as unknown as Array<
    PaperSpanRow & { paper_title: string | null; paper_year: number | null; paper_doi: string | null }
  >;

  const qNorm = normalizeForMatch(query);
  const qGrams = charBigrams(query);
  const hits: EvidenceHit[] = [];
  for (const row of rows) {
    const fusedItem = fused.get(row.span_id);
    if (!fusedItem) continue;
    const textNorm = normalizeForMatch(row.text);
    let matched = 0;
    for (const g of qGrams) if (textNorm.includes(g)) matched += 1;
    const coverage = qGrams.size ? matched / qGrams.size : 0;
    const phrase = qNorm.length >= 2 && textNorm.includes(qNorm) ? 1 : 0;
    const sectionBoost =
      /(abstract|summary|conclusion|result)/i.test(`${row.section_kind ?? ''} ${row.section ?? ''}`)
        ? 0.06
        : 0;
    const exactPaperBoost = exactPaper && row.paper_id === exactPaper.paper_id ? 0.35 : 0;
    const exactSpanBoost = exactSpan && row.span_id === exactSpan.span_id ? 1.5 : 0;
    const score =
      fusedItem.rrf * 12 +
      coverage * 0.6 +
      phrase * 0.5 +
      fusedItem.bestSim * 0.3 +
      sectionBoost +
      exactPaperBoost +
      exactSpanBoost;

    const reasons: string[] = [];
    if (phrase) reasons.push('短语命中');
    if (coverage > 0.5) reasons.push(`词项覆盖 ${(coverage * 100).toFixed(0)}%`);
    if (fusedItem.bestSim > 0.35) reasons.push(`向量相似 ${fusedItem.bestSim.toFixed(2)}`);
    if (sectionBoost) reasons.push('摘要/结论段');
    if (exactPaperBoost) reasons.push('精确命中论文');
    if (exactSpanBoost) reasons.push('精确命中句子');

    hits.push({
      span_id: row.span_id,
      paper_id: row.paper_id,
      paper_title: row.paper_title,
      year: row.paper_year,
      doi: row.paper_doi,
      section: row.section,
      section_kind: row.section_kind,
      anchor: row.anchor,
      text: row.text,
      snippet: makeSnippet(row.text, query),
      score,
      vector_similarity: fusedItem.bestSim || null,
      lexical_rank: fusedItem.lexRank,
      vector_rank: fusedItem.vecRank,
      rerank_score: null,
      reasons,
      citations: [],
    });
  }

  hits.sort((a, b) => b.score - a.score);
  const collectLimit = rag.rerank.enabled
    ? Math.max(limit, Math.min(50, rag.rerank.topN))
    : limit;
  const seenText = new Set<string>();
  const deduped: EvidenceHit[] = [];
  for (const hit of hits) {
    const key = normalizeForMatch(hit.text).slice(0, 180);
    if (key && seenText.has(key)) continue;
    if (key) seenText.add(key);
    deduped.push(hit);
    if (deduped.length >= collectLimit) break;
  }

  /* ── 真 cross-encoder：对候选集做一次神经重排 ── */
  let finalHits = deduped;
  let rerank: 'feature' | 'cross-encoder' = 'feature';
  let rerankModel: string | null = null;
  if (rag.rerank.enabled && deduped.length > 1) {
    const topN = Math.min(rag.rerank.topN, deduped.length);
    const candidates = deduped.slice(0, topN);
    try {
      const result = await rerankRemote(
        query,
        candidates.map(h => h.text),
        rag.rerank
      );
      const byIndex = new Map(result.scores.map(s => [s.index, s.score]));
      for (let i = 0; i < candidates.length; i += 1) {
        const hit = candidates[i]!;
        const score = byIndex.get(i);
        if (score === undefined) continue;
        hit.rerank_score = score;
        hit.reasons.push('cross-encoder');
      }
      const reranked = [...candidates].sort(
        (a, b) => (b.rerank_score ?? -Infinity) - (a.rerank_score ?? -Infinity)
      );
      finalHits = [...reranked, ...deduped.slice(topN)];
      rerank = 'cross-encoder';
      rerankModel = rag.rerank.model;
    } catch (err) {
      addWarning(
        `cross-encoder 重排失败，已回退特征重排：${(err as Error).message}`
      );
    }
  }

  // 只为最终返回的命中补引文，避免为 240 个候选逐条查库。
  const returned = finalHits.slice(0, limit);
  try {
    const rows = getCitationsForSpans(returned.map(h => h.span_id));
    const bySpan = new Map<string, EvidenceCitation[]>();
    for (const { citation, references } of rows) {
      const list = bySpan.get(citation.span_id) ?? [];
      list.push({
        citation_id: citation.citation_id,
        marker: citation.marker,
        char_start: citation.char_start,
        char_end: citation.char_end,
        block_id: citation.block_id,
        references: references.map(r => ({
          ref_key: r.ref_key,
          raw: r.raw,
          year: r.year,
          doi: r.doi,
          url: r.url,
          match_status: r.match_status,
          matched_paper_id: r.matched_paper_id,
        })),
      });
      bySpan.set(citation.span_id, list);
    }
    for (const hit of returned) hit.citations = bySpan.get(hit.span_id) ?? [];
  } catch {
    // 引文是增强信息；查询失败不阻断证据检索。
  }

  return {
    query,
    revision: getPaperRevision(),
    route: routeInfo.route,
    retrieval: vectorCandidates > 0 ? 'hybrid' : 'bm25',
    candidates,
    vectorCandidates,
    vectorProvider,
    vectorSource: useRemoteVectors ? 'remote' : 'local-ngram',
    rerank,
    rerankModel,
    subqueries: routeInfo.subqueries,
    vectorsBackfilled: vectorState.backfilled,
    backfillMs: vectorState.elapsedMs,
    latencyMs: Date.now() - started,
    exactPaper: exactPaperOf(exactPaper),
    exactSpan: exactSpan && exactPaper ? toHit(exactSpan, exactPaper, query) : null,
    warning,
    hits: returned,
  };
}

function findSpansByQuote(quote: string, spanIds?: string[]): PaperSpanRow[] {
  const d = libraryDb();
  try {
    if (spanIds && spanIds.length > 0) {
      const placeholders = spanIds.map(() => '?').join(',');
      return d
        .prepare(`SELECT * FROM paper_span WHERE span_id IN (${placeholders}) LIMIT 50`)
        .all(...spanIds) as unknown as PaperSpanRow[];
    }
    const needle = quote.slice(0, 120);
    return d
      .prepare('SELECT * FROM paper_span WHERE text LIKE ? LIMIT 30')
      .all(`%${needle}%`) as unknown as PaperSpanRow[];
  } catch {
    return [];
  }
}

/**
 * 引用核验：先查引文是否真实存在，再看主张与证据的字符覆盖率。
 * 返回的 evidence 里带 paper/section，可直接在 UI 里核对。
 */
export async function verifyEvidenceClaims(
  claims: EvidenceVerifyClaim[]
): Promise<EvidenceVerifyResult[]> {
  const out: EvidenceVerifyResult[] = [];
  for (const input of claims.slice(0, 50)) {
    const claim = String(input.claim ?? '').trim();
    if (!claim) continue;
    const quote = typeof input.quote === 'string' ? input.quote.trim() : '';
    let spans: PaperSpanRow[] = [];
    let hits: EvidenceHit[] = [];
    let quoteFound: boolean | null = null;

    if (quote) {
      spans = findSpansByQuote(quote, input.spanIds);
      const qNorm = normalizeForMatch(quote);
      quoteFound = spans.some(sp => normalizeForMatch(sp.text).includes(qNorm));
      if (!input.spanIds || input.spanIds.length === 0) {
        // 引文可能只截取了原文一部分；LIKE 没命中时再用检索补证据
        if (spans.length === 0) {
          hits = (await searchEvidence(claim, { limit: 5 })).hits;
        }
      }
      hits = spans
        .map(sp => {
          const paper = getPaperSafe(sp.paper_id);
          return paper ? toHit(sp, paper, claim) : null;
        })
        .filter((h): h is EvidenceHit => h !== null);
      if (hits.length === 0) hits = (await searchEvidence(claim, { limit: 5 })).hits;
    } else {
      hits = (await searchEvidence(claim, { limit: 5 })).hits;
    }

    let bestScore = 0;
    for (const hit of hits) {
      bestScore = Math.max(bestScore, coverageOf(claim, hit.text));
    }
    /** 引文造假时，检索到的文本再像也不能算「支持」—— 支持度直接归零。 */
    const support = quoteFound === false ? 0 : bestScore;
    const status: EvidenceVerifyResult['status'] =
      quoteFound === false
        ? 'unsupported'
        : support >= 0.35
          ? 'verified'
          : support >= 0.2
            ? 'weak'
            : 'unsupported';

    out.push({
      claim,
      quote: quote || null,
      status,
      quoteFound,
      supportScore: Number(support.toFixed(3)),
      method: quote ? 'quote+bigram' : 'retrieval+bigram',
      evidence: hits.slice(0, 5),
      note:
        quoteFound === false
          ? '引文在本地证据中没有找到原文，不能作为已核验引用。'
          : status === 'verified'
            ? '引文存在且与主张有足够字符覆盖；仍建议人工复核语义。'
            : '证据相关性偏弱；建议补充更直接的原句或换用更强模型复核。',
    });
  }
  return out;
}

export interface EvidenceEvalCase {
  query: string;
  /** 人工标注为相关的 span id 列表（可多条） */
  relevantSpanIds: string[];
}

export interface EvidenceEvalResult {
  /** 评测绑定的论文库 revision（第一条 case 查询时的发布版本） */
  revision: number;
  k: number;
  caseCount: number;
  recallAtK: number;
  mrr: number;
  avgLatencyMs: number;
  details: Array<{
    query: string;
    route: EvidenceRoute;
    recall: number;
    firstRelevantRank: number | null;
    latencyMs: number;
    hitSpanIds: string[];
  }>;
}

/**
 * 黄金集评测：Recall@k + MRR。
 *
 * 这是「评测闭环」里的最小实现：把人工标注的 query → 相关 span 跑一遍检索，
 * 得到一个可比较的分数。换切分/换向量/调重排参数后重跑同一份 cases，
 * 才能判断改动是变好还是变坏。
 */
export async function evaluateEvidence(
  cases: EvidenceEvalCase[],
  k = 5
): Promise<EvidenceEvalResult> {
  const topK = Math.min(Math.max(k, 1), 50);
  let recallSum = 0;
  let mrrSum = 0;
  let latencySum = 0;
  let revision = 0;
  const details: EvidenceEvalResult['details'] = [];
  for (const item of cases.slice(0, 200)) {
    const query = String(item.query ?? '').trim();
    if (!query) continue;
    const relevant = new Set(item.relevantSpanIds ?? []);
    const result = await searchEvidence(query, { limit: topK });
    if (revision === 0) revision = result.revision;
    const hitIds = result.hits.map(h => h.span_id);
    const found = hitIds.filter(id => relevant.has(id));
    const recall = relevant.size ? found.length / relevant.size : 0;
    const firstIdx = hitIds.findIndex(id => relevant.has(id));
    const rr = firstIdx >= 0 ? 1 / (firstIdx + 1) : 0;
    recallSum += recall;
    mrrSum += rr;
    latencySum += result.latencyMs;
    details.push({
      query,
      route: result.route,
      recall: Number(recall.toFixed(4)),
      firstRelevantRank: firstIdx >= 0 ? firstIdx + 1 : null,
      latencyMs: result.latencyMs,
      hitSpanIds: hitIds,
    });
  }
  const n = details.length || 1;
  return {
    revision,
    k: topK,
    caseCount: details.length,
    recallAtK: Number((recallSum / n).toFixed(4)),
    mrr: Number((mrrSum / n).toFixed(4)),
    avgLatencyMs: Math.round(latencySum / n),
    details,
  };
}
