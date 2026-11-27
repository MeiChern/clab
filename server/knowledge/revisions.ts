/**
 * 论文库 revision 快照（P1：历史 revision 查询）。
 *
 * 每次发布把当前 `paper + paper_span` 写成一份 gzip JSON（不是 SQLite 备份，
 * 避免为每个 revision 复制 FTS/向量索引）。历史查询用快照里的原文做稳定的
 * 词法检索；最新 revision 仍走 live DB 的混合检索。
 *
 * 快照只保留最近 N 个（默认 5），每个约 5–15MB gzip（29k spans 量级）。
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { dataDirPath } from '../paths.js';
import {
  type EvidenceCitation,
  type EvidenceHit,
  type EvidenceRoute,
  type EvidenceSearchResult,
  searchEvidence,
} from '../library/evidence.js';
import {
  type PaperCitationRow,
  type PaperReferenceRow,
  type PaperRow,
  type PaperSpanRow,
  getPaperRevision,
  libraryDb,
} from '../library/store.js';

const KEEP_REVISIONS = 5;

interface RevisionSnapshot {
  revision: number;
  createdAt: string;
  papers: PaperRow[];
  spans: PaperSpanRow[];
  references?: PaperReferenceRow[];
  citations?: PaperCitationRow[];
}

interface RevisionMeta {
  revision: number;
  createdAt: string;
  papers: number;
  spans: number;
  references?: number;
  citations?: number;
  bytes: number;
}

function revisionsDir(): string {
  return path.join(dataDirPath, 'library-revisions');
}

function snapshotPath(revision: number): string {
  return path.join(revisionsDir(), `r${revision}.json.gz`);
}

function metaPath(revision: number): string {
  return path.join(revisionsDir(), `r${revision}.meta.json`);
}

function ensureDir(): void {
  fs.mkdirSync(revisionsDir(), { recursive: true });
}

/** 发布成功后调用；失败只警告，不影响已提交的论文库。 */
export function writeRevisionSnapshot(revision: number): RevisionMeta | null {
  try {
    ensureDir();
    const d = libraryDb();
    const papers = d.prepare('SELECT * FROM paper').all() as unknown as PaperRow[];
    const spans = d.prepare('SELECT * FROM paper_span').all() as unknown as PaperSpanRow[];
    let references: PaperReferenceRow[] = [];
    let citations: PaperCitationRow[] = [];
    try {
      references = d.prepare('SELECT * FROM paper_reference').all() as unknown as PaperReferenceRow[];
      citations = d.prepare('SELECT * FROM paper_citation').all() as unknown as PaperCitationRow[];
    } catch {
      /* 老库没有引文表时快照仍可写 */
    }
    const snapshot: RevisionSnapshot = {
      revision,
      createdAt: new Date().toISOString(),
      papers,
      spans,
      references,
      citations,
    };
    const raw = Buffer.from(JSON.stringify(snapshot), 'utf8');
    const gz = zlib.gzipSync(raw, { level: 6 });
    const target = snapshotPath(revision);
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, gz);
    fs.renameSync(tmp, target);
    const meta: RevisionMeta = {
      revision,
      createdAt: snapshot.createdAt,
      papers: papers.length,
      spans: spans.length,
      references: references.length,
      citations: citations.length,
      bytes: gz.byteLength,
    };
    fs.writeFileSync(metaPath(revision), JSON.stringify(meta, null, 2), 'utf8');
    pruneRevisions();
    return meta;
  } catch (err) {
    console.warn('[knowledge] 写 revision 快照失败:', (err as Error).message);
    return null;
  }
}

function listMetaFiles(): RevisionMeta[] {
  try {
    return fs
      .readdirSync(revisionsDir())
      .filter(name => /^r\d+\.meta\.json$/.test(name))
      .map(name => {
        try {
          return JSON.parse(
            fs.readFileSync(path.join(revisionsDir(), name), 'utf8')
          ) as RevisionMeta;
        } catch {
          return null;
        }
      })
      .filter((m): m is RevisionMeta => !!m && Number.isFinite(m.revision))
      .sort((a, b) => b.revision - a.revision);
  } catch {
    return [];
  }
}

function pruneRevisions(): void {
  const metas = listMetaFiles();
  for (const meta of metas.slice(KEEP_REVISIONS)) {
    try {
      fs.unlinkSync(snapshotPath(meta.revision));
    } catch {
      /* ignore */
    }
    try {
      fs.unlinkSync(metaPath(meta.revision));
    } catch {
      /* ignore */
    }
  }
}

export function listRevisionSnapshots(): Array<RevisionMeta & { current: boolean }> {
  const current = getPaperRevision();
  let metas = listMetaFiles();
  // 当前 revision 还没有快照（比如老库第一次升级）→ 立即补一份
  if (current > 0 && !metas.some(m => m.revision === current)) {
    const created = writeRevisionSnapshot(current);
    if (created) metas = listMetaFiles();
  }
  return metas.map(meta => ({ ...meta, current: meta.revision === current }));
}

function loadSnapshot(revision: number): RevisionSnapshot | null {
  try {
    const gz = fs.readFileSync(snapshotPath(revision));
    const raw = zlib.gunzipSync(gz);
    const parsed = JSON.parse(raw.toString('utf8')) as RevisionSnapshot;
    if (!parsed || parsed.revision !== revision || !Array.isArray(parsed.spans)) return null;
    return {
      ...parsed,
      references: Array.isArray(parsed.references) ? parsed.references : [],
      citations: Array.isArray(parsed.citations) ? parsed.citations : [],
    };
  } catch {
    return null;
  }
}

function normalize(text: string): string {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

function bigrams(text: string): Set<string> {
  const chars = Array.from(normalize(text));
  const out = new Set<string>();
  if (chars.length < 2) {
    if (chars.length === 1) out.add(chars[0]!);
    return out;
  }
  for (let i = 0; i + 1 < chars.length; i += 1) out.add(chars[i]! + chars[i + 1]!);
  return out;
}

function coverage(query: string, text: string): number {
  const q = bigrams(query);
  if (q.size === 0) return 0;
  const target = normalize(text);
  let hit = 0;
  for (const gram of q) if (target.includes(gram)) hit += 1;
  return hit / q.size;
}

function snippet(text: string, query: string): string {
  const plain = text.replace(/\s+/g, ' ').trim();
  const idx = plain.toLowerCase().indexOf(query.toLowerCase());
  if (idx >= 0) {
    const start = Math.max(0, idx - 60);
    return `${start > 0 ? '…' : ''}${plain.slice(start, start + 260)}${plain.length > start + 260 ? '…' : ''}`;
  }
  return plain.length > 260 ? `${plain.slice(0, 260)}…` : plain;
}

function routeOf(query: string): {
  route: EvidenceRoute;
  doi?: string;
  spanId?: string;
  title?: string;
  legal?: { law: string; article: string };
  subqueries: string[];
} {
  const q = query.trim();
  const doi = /\b(10\.\d{4,9}\/[^\s"'<>]+)/i.exec(q)?.[1];
  const spanId =
    /\b((?:md-block|span)[-_][A-Za-z0-9._-]{4,}|[A-Za-z0-9_-]{6,}\.s\d{3,})\b/.exec(q)?.[1];
  const legal = /(《([^》]{1,80})》)\s*第\s*([0-9一二三四五六七八九十百千零〇两]+)\s*条/.exec(q);
  const quoted = /[“"「]([^”"」]{4,140})[”"」]/.exec(q)?.[1];
  const parts = q
    .split(/[;；\n]+/)
    .map(s => s.trim())
    .filter(s => Array.from(s).length >= 4);
  const subqueries = parts.length > 1 ? parts.slice(0, 4) : [];
  if (doi) return { route: 'exact-doi', doi, subqueries };
  if (spanId) return { route: 'exact-span', spanId, subqueries };
  if (legal) return { route: 'legal-citation', legal: { law: legal[2]!, article: legal[3]! }, subqueries };
  if (quoted) return { route: 'exact-title', title: quoted, subqueries };
  if (subqueries.length) return { route: 'multi', subqueries };
  return { route: 'semantic', subqueries };
}

function hitOf(
  span: PaperSpanRow,
  paper: PaperRow,
  query: string,
  score: number,
  reasons: string[]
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
    snippet: snippet(span.text, query),
    score,
    vector_similarity: null,
    lexical_rank: null,
    vector_rank: null,
    rerank_score: null,
    reasons,
    citations: [],
  };
}

function citationsBySpan(snapshot: RevisionSnapshot): Map<string, EvidenceCitation[]> {
  const refs = new Map<string, PaperReferenceRow>();
  for (const r of snapshot.references ?? []) {
    refs.set(`${r.paper_id}::${r.ref_key}`, r);
  }
  const out = new Map<string, EvidenceCitation[]>();
  for (const c of snapshot.citations ?? []) {
    let keys: string[] = [];
    try {
      const parsed = JSON.parse(c.ref_keys_json);
      if (Array.isArray(parsed)) keys = parsed.filter((k): k is string => typeof k === 'string');
    } catch {
      /* 坏 JSON 保留空引用列表 */
    }
    const list = out.get(c.span_id) ?? [];
    list.push({
      citation_id: c.citation_id,
      marker: c.marker,
      char_start: c.char_start,
      char_end: c.char_end,
      block_id: c.block_id,
      references: keys
        .map(k => refs.get(`${c.paper_id}::${k}`))
        .filter((r): r is PaperReferenceRow => !!r)
        .map(r => ({
          ref_key: r.ref_key,
          raw: r.raw,
          year: r.year,
          doi: r.doi,
          url: r.url,
          match_status: r.match_status,
          matched_paper_id: r.matched_paper_id,
        })),
    });
    out.set(c.span_id, list);
  }
  return out;
}

/**
 * 历史 revision 检索：稳定、可复现的词法/精确查找。
 * 最新 revision 不要走这里（调用方直接 searchEvidence 即可）。
 */
export async function searchEvidenceAtRevision(
  rawQuery: string,
  revision: number,
  limit = 12
): Promise<EvidenceSearchResult> {
  const query = String(rawQuery ?? '').trim().slice(0, 400);
  const started = Date.now();
  const current = getPaperRevision();
  if (revision === current) return searchEvidence(query, { limit });
  const snapshot = loadSnapshot(revision);
  if (!snapshot) {
    const base = await searchEvidence(query, { limit });
    return {
      ...base,
      revision: current,
      warning: base.warning
        ? `${base.warning} 历史 revision ${revision} 快照不存在，已回退当前版本。`
        : `历史 revision ${revision} 快照不存在，已回退当前版本。`,
    };
  }

  const paperById = new Map(snapshot.papers.map(p => [p.paper_id, p]));
  const citationMap = citationsBySpan(snapshot);
  const route = routeOf(query);
  let exactPaper: PaperRow | null = null;
  let exactSpan: PaperSpanRow | null = null;
  let warning: string | null = null;

  if (route.doi) {
    exactPaper =
      snapshot.papers.find(p => (p.doi ?? '').toLowerCase() === route.doi!.toLowerCase()) ?? null;
    if (!exactPaper) warning = `revision ${revision} 中没有 DOI 为 ${route.doi} 的论文。`;
  } else if (route.spanId) {
    exactSpan = snapshot.spans.find(s => s.span_id === route.spanId) ?? null;
    if (exactSpan) exactPaper = paperById.get(exactSpan.paper_id) ?? null;
    else warning = `revision ${revision} 中没有证据句子 ${route.spanId}。`;
  } else if (route.title) {
    const needle = normalize(route.title);
    exactPaper =
      snapshot.papers.find(p => normalize(p.title ?? '').includes(needle)) ?? null;
    if (!exactPaper) warning = `revision ${revision} 中没有标题匹配「${route.title}」的论文。`;
  } else if (route.legal) {
    warning = `revision ${revision} 没有结构化法规库，无法按「${route.legal.law}」第 ${route.legal.article} 条精确到条。`;
  }

  const queries = route.subqueries.length ? route.subqueries : [query];
  const scored = snapshot.spans.map(span => {
    const text = span.text ?? '';
    let best = 0;
    let phrase = false;
    for (const q of queries) {
      const score = coverage(q, text);
      if (score > best) best = score;
      if (normalize(text).includes(normalize(q))) phrase = true;
    }
    const exactSpanBoost = exactSpan && span.span_id === exactSpan.span_id ? 2 : 0;
    const exactPaperBoost = exactPaper && span.paper_id === exactPaper.paper_id ? 0.35 : 0;
    return { span, score: best + (phrase ? 0.5 : 0) + exactSpanBoost + exactPaperBoost, phrase };
  });
  const hits: EvidenceHit[] = [];
  const seen = new Set<string>();
  for (const item of scored
    .filter(item => item.score >= 0.2)
    .sort((a, b) => b.score - a.score)) {
    const paper = paperById.get(item.span.paper_id);
    if (!paper) continue;
    const key = normalize(item.span.text).slice(0, 180);
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    const reasons: string[] = [];
    if (item.phrase) reasons.push('短语命中');
    if (item.score >= 0.5) reasons.push('词项覆盖');
    const hit = hitOf(item.span, paper, query, item.score, reasons);
    hit.citations = citationMap.get(item.span.span_id) ?? [];
    hits.push(hit);
    if (hits.length >= Math.min(Math.max(limit, 1), 50)) break;
  }

  return {
    query,
    revision,
    route: route.route,
    retrieval: 'bm25',
    candidates: hits.length,
    vectorCandidates: 0,
    vectorProvider: `snapshot:r${revision}`,
    vectorSource: 'snapshot',
    rerank: 'feature',
    rerankModel: null,
    subqueries: route.subqueries,
    vectorsBackfilled: 0,
    backfillMs: 0,
    latencyMs: Date.now() - started,
    exactPaper: exactPaper
      ? {
          paper_id: exactPaper.paper_id,
          title: exactPaper.title,
          year: exactPaper.year,
          doi: exactPaper.doi,
          span_count: exactPaper.span_count,
        }
      : null,
    exactSpan:
      exactSpan && exactPaper
        ? {
            ...hitOf(exactSpan, exactPaper, query, 2, ['精确命中句子']),
            citations: citationMap.get(exactSpan.span_id) ?? [],
          }
        : null,
    warning,
    hits,
  };
}
