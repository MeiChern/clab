/**
 * S7：ScanSci 证据库导入器。
 *
 * 数据源：%LOCALAPPDATA%\ScanSciPi\evidence.libraries\*.sqlite
 *   - source_documents   → paper（标题/DOI/年份/路径）
 *   - document_cards     → summary / keywords
 *   - evidence_spans     → paper_span（句子级证据，FTS 同步）
 *
 * 增量策略：读 library_catalog_revisions.catalog_revision 作为版本号，
 * 与 library.db 的 meta 对比；相同则跳过，不同则整库重导（117 篇量级秒级）。
 *
 * 标题归一化：Zotero 导入的 source_documents.title 常是「第 N 页」这类页码
 * 标签，真实标题在 source_url/PDF 文件名里 —— 形如
 * `1_Adeh 等 - 2018 - Remarkable agrivoltaic influence ....pdf`。
 */

import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  type PaperSpanRow,
  type PaperPublishItem,
  publishPaperLibrary,
  getMeta,
  libraryDb,
  setMeta,
  upsertKgNode,
  upsertKgEdge,
} from './store.js';
import { extractPaperCitations } from './citations.js';
import { writeRevisionSnapshot } from '../knowledge/revisions.js';

type SqliteDb = DatabaseSync;

function openRo(p: string): SqliteDb | null {
  try {
    if (!fs.existsSync(p)) return null;
    return new DatabaseSync(p, { readOnly: true });
  } catch {
    return null;
  }
}

function tableExists(db: SqliteDb, name: string): boolean {
  try {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?")
      .get(name) as { name?: string } | undefined;
    return !!row?.name;
  } catch {
    return false;
  }
}

function columnsOf(db: SqliteDb, table: string): string[] {
  try {
    return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(r => r.name);
  } catch {
    return [];
  }
}

/** 「第 1 页」「第52卷第12期」这类页码/期号标签都不可当标题 */
const PAGE_TITLE_RE = /^第\s*\d+\s*页/;

/**
 * 清洗 PDF 提取文本里的孤立代理字符（不成对的 U+D800–U+DFFF）。
 * 这类字符会让 SQLite/JSON/前端渲染在 UTF-8 编码时抛错（实测控制台直接崩），
 * 必须在入库前剔除。
 */
function cleanText(input: string | null | undefined): string {
  if (!input) return '';
  return String(input)
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
    .trim();
}

function basenameTitle(sourceUrl: string | null, docId: string): string {
  const raw = sourceUrl || '';
  const base = raw.split(/[\\/]/).pop() || '';
  const noExt = base.replace(/\.[a-zA-Z0-9]{2,5}$/i, '');
  // Zotero 存储文件名常是「作者 等 - 2018 - 真标题.pdf」。作者/年份是元数据，
  // 不是标题；去掉它们既能改善列表，也能让文末引文按标题匹配回本地论文。
  const withoutAuthorYear =
    noExt.replace(/^.{1,160}?\s*[-–—]\s*(?:19|20)\d{2}\s*[-–—]\s*(.+)$/u, '$1') || noExt;
  const cleaned = withoutAuthorYear
    .replace(/^\d+[_-]+/, '')
    .replace(/_+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length >= 6) return cleaned;
  return docId.slice(0, 80);
}

function normalizeTitle(title: string | null, sourceUrl: string | null, docId: string): string {
  const t = cleanText(title);
  if (t && !PAGE_TITLE_RE.test(t) && t.length >= 6) return t;
  return cleanText(basenameTitle(sourceUrl, docId));
}

function extractYear(...candidates: Array<string | null>): number | null {
  for (const c of candidates) {
    if (!c) continue;
    const m = c.match(/(19|20)\d{2}/);
    if (m) {
      const y = Number(m[0]);
      if (y >= 1900 && y <= 2035) return y;
    }
  }
  return null;
}

export interface ScansciImportResult {
  source: string;
  imported: number;
  skipped: number;
  error?: string;
}

function evidenceLibraryDir(): string {
  return path.join(process.env.LOCALAPPDATA || os.homedir(), 'ScanSciPi', 'evidence.libraries');
}

export function importScansciPapers(): ScansciImportResult {
  const dir = evidenceLibraryDir();
  let files: string[] = [];
  try {
    files = fs
      .readdirSync(dir)
      .filter(f => f.toLowerCase().endsWith('.sqlite'))
      .map(f => path.join(dir, f));
  } catch {
    return { source: 'scansci', imported: 0, skipped: 0, error: '未找到 ScanSci 证据库目录' };
  }
  if (files.length === 0) {
    return { source: 'scansci', imported: 0, skipped: 0, error: '证据库目录为空' };
  }

  let imported = 0;
  let skipped = 0;
  const errors: string[] = [];
  /** 所有文件先读入内存，最后一次性发布：查询只会看到旧库或完整新库 */
  const pending: PaperPublishItem[] = [];
  const pendingMeta: Array<{ key: string; value: string }> = [];
  const pendingKg: Array<{ file: string; revision: string }> = [];
  /** 发布前再统一抽引文：需要等所有文件读完，才能拿到完整的本地论文身份表。 */
  const pendingCitationSources: Array<{ item: PaperPublishItem; sourcePath: string | null }> = [];
  /** 任一个文件没有完整读入时，不能做整库 replaceAll（会删掉别人的论文） */
  const incompleteFiles = new Set<string>();

  for (const file of files) {
    const src = openRo(file);
    if (!src) {
      incompleteFiles.add(file);
      continue;
    }
    /** 本文件成功解析出的论文；文件级失败时整体丢弃，不污染待发布批次 */
    const fileItems: PaperPublishItem[] = [];
    try {
      if (!tableExists(src, 'source_documents') || !tableExists(src, 'evidence_spans')) {
        skipped += 1;
        incompleteFiles.add(file);
        continue;
      }
      // 版本号：证据库自带的 catalog_revision
      let revision = '';
      if (tableExists(src, 'library_catalog_revisions')) {
        const row = src
          .prepare('SELECT catalog_revision FROM library_catalog_revisions LIMIT 1')
          .get() as { catalog_revision?: number | string } | undefined;
        revision = row?.catalog_revision != null ? String(row.catalog_revision) : '';
      }
      // 有的证据库没有 catalog_revision：退回文件 size+mtime 做版本号，
      // 否则每次同步都会整库重导（并把本地向量全部重建一遍）。
      if (!revision) {
        try {
          const stat = fs.statSync(file);
          revision = `stat:${stat.size}:${Math.floor(stat.mtimeMs)}`;
        } catch {
          revision = '';
        }
      }
      // v2：首次引入正文引文/文末条目。旧 key 不再命中，确保已有论文库
      // 在升级后重建一次关系；之后仍按 catalog_revision 跳过。
      const metaKey = `scansci:v2:${path.basename(file)}`;
      if (revision && getMeta(metaKey) === revision) {
        // 论文已是最新：但知识图谱可能是后加的能力，单独补一次
        importKgForFile(src, file, revision);
        skipped += 1;
        incompleteFiles.add(file);
        continue;
      }

      const cards = new Map<string, { summary: string | null; keywords: string | null }>();
      if (tableExists(src, 'document_cards')) {
        for (const row of src
          .prepare('SELECT doc_id, summary, keywords_json FROM document_cards')
          .all() as Array<{ doc_id: string; summary: string | null; keywords_json: string | null }>) {
          cards.set(row.doc_id, {
            summary: cleanText(row.summary),
            keywords: cleanText(row.keywords_json),
          });
        }
      }

      const docs = src
        .prepare(
          `SELECT doc_id, title, doi, publication_year, source_url,
                  ${columnsOf(src, 'source_documents').includes('html_path') ? 'html_path' : 'NULL'} AS html_path,
                  ${columnsOf(src, 'source_documents').includes('evidence_html_path') ? 'evidence_html_path' : 'NULL'} AS evidence_html_path,
                  ${columnsOf(src, 'source_documents').includes('source_version') ? 'source_version' : 'NULL'} AS source_version,
                  ${columnsOf(src, 'source_documents').includes('content_hash') ? 'content_hash' : 'NULL'} AS content_hash
           FROM source_documents`
        )
        .all() as Array<{
        doc_id: string;
        title: string | null;
        doi: string | null;
        publication_year: number | null;
        source_url: string | null;
        html_path: string | null;
        evidence_html_path: string | null;
        source_version: string | null;
        content_hash: string | null;
      }>;

      const spanCols = columnsOf(src, 'evidence_spans');
      const has = (c: string) => spanCols.includes(c);
      const spanSql = `SELECT evidence_id, doc_id, section, ${
        has('section_kind') ? 'section_kind' : 'NULL'
      } AS section_kind,
        ${has('section_path') ? 'section_path' : 'NULL'} AS section_path,
        ${has('html_anchor') ? 'html_anchor' : 'NULL'} AS anchor,
        ${has('sentence_index') ? 'sentence_index' : 'NULL'} AS sentence_index,
        ${has('char_start') ? 'char_start' : 'NULL'} AS char_start,
        ${has('char_end') ? 'char_end' : 'NULL'} AS char_end,
        ${has('source_locator') ? 'source_locator' : 'NULL'} AS source_locator,
        ${has('block_id') ? 'block_id' : 'NULL'} AS block_id,
        ${has('block_type') ? 'block_type' : 'NULL'} AS block_type,
        ${has('section_id') ? 'section_id' : 'NULL'} AS section_id,
        ${has('parent_section_id') ? 'parent_section_id' : 'NULL'} AS parent_section_id,
        ${has('section_level') ? 'section_level' : 'NULL'} AS section_level,
        text
        FROM evidence_spans WHERE doc_id = ? ORDER BY ${
          has('sentence_index') ? 'coalesce(sentence_index,0), ' : ''
        }${has('char_start') ? 'coalesce(char_start,0)' : 'rowid'}`;
      const spanStmt = src.prepare(spanSql);

      for (const d of docs) {
        const paperId = d.doc_id;
        const card = cards.get(paperId);
        const spans = (
          spanStmt.all(paperId) as Array<{
            evidence_id: string;
            doc_id: string;
            section: string | null;
            section_kind: string | null;
            section_path: string | null;
            anchor: string | null;
            sentence_index: number | null;
            char_start: number | null;
            char_end: number | null;
            source_locator: string | null;
            block_id: string | null;
            block_type: string | null;
            section_id: string | null;
            parent_section_id: string | null;
            section_level: number | null;
            text: string;
          }>
        )
          .map(s => ({
            ...s,
            text: cleanText(s.text),
            section: cleanText(s.section),
            section_path: cleanText(s.section_path),
          }))
          .filter(s => s.text && s.text.trim());

        const title = normalizeTitle(d.title, d.source_url, d.doc_id);
        fileItems.push({
          paper: {
            paperId,
            title,
            doi: d.doi ?? null,
            year: d.publication_year ?? extractYear(d.doc_id, d.source_url, title),
            sourcePath: d.source_url ?? null,
            summary: card?.summary ?? null,
            keywords: card?.keywords ?? null,
            spanCount: spans.length,
            sourceVersion: d.source_version ?? null,
            contentHash: d.content_hash ?? null,
            sourceKind: /\.pdf$/i.test(d.source_url ?? '')
              ? 'pdf'
              : /\.html?$/i.test(d.html_path ?? '')
                ? 'html'
                : 'markdown',
            license: null,
          },
          spans: spans.map<PaperSpanRow>(s => ({
            span_id: s.evidence_id,
            paper_id: paperId,
            section: s.section ?? null,
            section_kind: s.section_kind ?? null,
            section_path: s.section_path ?? null,
            anchor: s.anchor ?? null,
            sentence_index: s.sentence_index ?? null,
            char_start: s.char_start ?? null,
            char_end: s.char_end ?? null,
            source_locator: s.source_locator ?? null,
            block_id: s.block_id ?? null,
            block_type: s.block_type ?? null,
            metadata_json:
              s.section_id || s.parent_section_id || s.section_level != null
                ? JSON.stringify({
                    section_id: s.section_id,
                    parent_section_id: s.parent_section_id,
                    section_level: s.section_level,
                    block_type: s.block_type,
                  })
                : null,
            text: s.text,
          })),
        });
        pendingCitationSources.push({
          item: fileItems[fileItems.length - 1]!,
          sourcePath: d.html_path || d.evidence_html_path || null,
        });
      }
      pending.push(...fileItems);
      if (revision && fileItems.length > 0) {
        pendingMeta.push({ key: metaKey, value: revision });
        pendingKg.push({ file, revision });
      }
    } catch (err) {
      incompleteFiles.add(file);
      errors.push(`${path.basename(file)}: ${(err as Error).message}`);
    } finally {
      try {
        src.close();
      } catch {
        /* ignore */
      }
    }
  }

  // 引文抽取放在所有文件读完之后：跨论文匹配需要完整的本地论文身份表
  // （pending 里的新论文 + 库里已有、但本次没有重导的论文）。
  if (pendingCitationSources.length > 0) {
    const identities = new Map<
      string,
      { paperId: string; doi: string | null; title: string | null; year: number | null }
    >();
    try {
      const rows = libraryDb()
        .prepare('SELECT paper_id, doi, title, year FROM paper')
        .all() as Array<{
        paper_id: string;
        doi: string | null;
        title: string | null;
        year: number | null;
      }>;
      for (const row of rows) {
        identities.set(row.paper_id, {
          paperId: row.paper_id,
          doi: row.doi,
          title: row.title,
          year: row.year,
        });
      }
    } catch (err) {
      errors.push(`读取本地论文身份表失败：${(err as Error).message}`);
    }
    for (const item of pending) {
      identities.set(item.paper.paperId, {
        paperId: item.paper.paperId,
        doi: item.paper.doi ?? null,
        title: item.paper.title ?? null,
        year: item.paper.year ?? null,
      });
    }
    const identityList = [...identities.values()];
    let referenceTotal = 0;
    let citationTotal = 0;
    for (const source of pendingCitationSources) {
      try {
        const extracted = extractPaperCitations(
          source.item.paper.paperId,
          source.sourcePath,
          source.item.spans,
          identityList
        );
        source.item.references = extracted.references;
        source.item.citations = extracted.citations;
        referenceTotal += extracted.references.length;
        citationTotal += extracted.citations.length;
      } catch (err) {
        errors.push(
          `${source.item.paper.paperId} (citations): ${(err as Error).message}`
        );
      }
    }
    console.log(
      `[ScanSci] 引文抽取：${referenceTotal} 条文末条目，${citationTotal} 处正文引文`
    );
  }

  // 一个事务发布所有文件；导入中途失败不会让查询看到半套论文
  if (pending.length > 0) {
    try {
      const published = publishPaperLibrary(pending, {
        replaceAll: incompleteFiles.size === 0,
      });
      imported = published.papers;
      writeRevisionSnapshot(published.revision);
      for (const meta of pendingMeta) setMeta(meta.key, meta.value);
      for (const kg of pendingKg) {
        const src = openRo(kg.file);
        if (!src) continue;
        try {
          importKgForFile(src, kg.file, kg.revision);
        } catch (err) {
          errors.push(`${path.basename(kg.file)} (kg): ${(err as Error).message}`);
        } finally {
          try {
            src.close();
          } catch {
            /* ignore */
          }
        }
      }
    } catch (err) {
      errors.push(`发布论文库失败：${(err as Error).message}`);
      imported = 0;
    }
  }

  return {
    source: 'scansci',
    imported,
    skipped,
    error: errors.length ? errors.join(' | ') : undefined,
  };
}


// ============= S8：知识图谱导入 =============

function docIdFromNode(nodeId: string, nodeType: string, metaJson: string | null): string | null {
  if (nodeType === 'document' && nodeId.startsWith('document:')) {
    return nodeId.slice('document:'.length);
  }
  if (nodeType === 'section' && nodeId.startsWith('section:')) {
    const rest = nodeId.slice('section:'.length);
    const idx = rest.indexOf('.sec.');
    if (idx > 0) return rest.slice(0, idx);
  }
  if (metaJson) {
    try {
      const meta = JSON.parse(metaJson) as { doc_id?: string };
      if (typeof meta.doc_id === 'string' && meta.doc_id) return meta.doc_id;
    } catch {
      /* ignore */
    }
  }
  return null;
}

/**
 * 导入单个证据库的知识图谱（节点/边）。
 * 独立 meta key：论文库已最新时也能补导图谱（新增能力上线后的第一次同步）。
 */
function importKgForFile(src: SqliteDb, file: string, revision: string): void {
  const kgKey = `scansci-kg:${path.basename(file)}`;
  if (revision && getMeta(kgKey) === revision) return;
  if (!tableExists(src, 'knowledge_graph_nodes') || !tableExists(src, 'knowledge_graph_edges')) {
    return;
  }
  const nodes = src
    .prepare('SELECT node_id, node_type, label, metadata_json FROM knowledge_graph_nodes')
    .all() as Array<{ node_id: string; node_type: string; label: string | null; metadata_json: string | null }>;
  for (const n of nodes) {
    upsertKgNode({
      node_id: n.node_id,
      node_type: n.node_type,
      label: cleanText(n.label),
      paper_id: docIdFromNode(n.node_id, n.node_type, n.metadata_json),
      meta: n.metadata_json ? cleanText(n.metadata_json) : null,
    });
  }
  const edges = src
    .prepare(
      `SELECT edge_id, source_node_id, target_node_id, edge_type, weight, anchor_evidence_ids_json, metadata_json
       FROM knowledge_graph_edges`
    )
    .all() as Array<{
    edge_id: string;
    source_node_id: string;
    target_node_id: string;
    edge_type: string;
    weight: number | null;
    anchor_evidence_ids_json: string | null;
    metadata_json: string | null;
  }>;
  for (const e of edges) {
    const srcType = e.source_node_id.startsWith('section:')
      ? 'section'
      : e.source_node_id.startsWith('document:')
        ? 'document'
        : 'concept';
    upsertKgEdge({
      edge_id: e.edge_id,
      source_node_id: e.source_node_id,
      target_node_id: e.target_node_id,
      edge_type: e.edge_type,
      weight: e.weight ?? 1,
      paper_id: docIdFromNode(e.source_node_id, srcType, null),
      anchors: e.anchor_evidence_ids_json ? cleanText(e.anchor_evidence_ids_json) : null,
      meta: e.metadata_json ? cleanText(e.metadata_json) : null,
    });
  }
  if (revision) setMeta(kgKey, revision);
}
