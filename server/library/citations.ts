/**
 * 论文正文引文 → 文末参考文献 的抽取（P0）。
 *
 * ScanSci 当前把 PDF/HTML 转成可检索的 span，但没有把「正文里的 [12]」和
 * 「文末第 12 条」连起来。这里从原始转换稿（Markdown/HTML/纯文本）里抽取
 * 文末条目，再用 span 文本里的数字标记或 author-year 标记建立局部关系。
 *
 * 边界：
 *   · 只做论文版本内的局部回链；跨论文身份只按 DOI / 标题做保守匹配。
 *   · 识别不到条目或标记时返回空数组，不猜；空关系比错关系好。
 *   · 引文标记的位置以 span 文本为基准；有 span.char_start 时加上偏移，
 *     便于和原文锚点对齐。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import type {
  PaperCitationRow,
  PaperReferenceRow,
  PaperRow,
  PaperSpanRow,
} from './store.js';

export interface CitationExtraction {
  references: PaperReferenceRow[];
  citations: PaperCitationRow[];
  /** 抽取失败/跳过的原因，供导入摘要显示；不影响论文入库。 */
  note?: string;
}

interface LocalPaperIdentity {
  paperId: string;
  doi: string | null;
  title: string | null;
  year: number | null;
}

const REF_HEADING_RE =
  /^\s*(references|bibliography|literature\s+cited|works\s+cited|参考文献)\s*$/i;

const PAGE_NOISE_RE = [
  /^#\s*第\s*\d+\s*页\s*$/i,
  /^\s*\d+\s*\/\s*\d+\s*$/,
  /^\s*\d+\s*$/,
  /^\s*第\s*\d+\s*页\s*$/,
  /\|\s*https?:\/\//i,
  /^(january|february|march|april|may|june|july|august|september|october|november|december)\b/i,
];

function isNoise(line: string): boolean {
  const s = line.trim();
  if (!s) return false;
  if (PAGE_NOISE_RE.some(re => re.test(s))) return true;
  // 页眉/页脚常见的「期刊名 | 日期」或「作者等 - 年 - 标题」不在这里过滤，
  // 它们可能落在条目中间；只在条目边界判断。
  return false;
}

function cleanText(input: string | null | undefined): string {
  if (!input) return '';
  return String(input)
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
    .replace(/\u00a0/g, ' ')
    .trim();
}

function stripFrontmatter(text: string): string {
  if (!text.startsWith('---')) return text;
  const end = text.indexOf('\n---', 3);
  return end >= 0 ? text.slice(end + 4) : text;
}

function htmlToText(input: string): string {
  return input
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/\r\n?/g, '\n');
}

function readDocumentText(filePath: string | null | undefined): { text: string; note?: string } {
  if (!filePath) return { text: '', note: '没有原始转换稿路径' };
  try {
    if (!fs.existsSync(filePath)) return { text: '', note: '原始转换稿不存在' };
    const raw = fs.readFileSync(filePath, 'utf8');
    const text = /\.html?$/i.test(filePath) ? htmlToText(raw) : stripFrontmatter(raw);
    return { text };
  } catch (err) {
    return { text: '', note: `读取原始转换稿失败：${(err as Error).message}` };
  }
}

interface ParsedEntry {
  key: string;
  raw: string;
}

function parseReferenceEntries(text: string): ParsedEntry[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let heading = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (REF_HEADING_RE.test(lines[i] ?? '')) {
      heading = i;
      break;
    }
  }
  let start = heading >= 0 ? heading + 1 : -1;
  if (start < 0) {
    // 没有 References 标题时，找文档后半段第一个纯编号行，且后面至少还有
    // 两个编号条目——PDF 转换稿经常把标题吃掉，只留下编号。
    const from = Math.floor(lines.length * 0.55);
    let numbered = 0;
    for (let i = from; i < lines.length; i += 1) {
      if (/^\s*(?:\[1\]|1\.)\s*(?:\S|$)/.test(lines[i] ?? '')) {
        if (start < 0) start = i;
        numbered += 1;
      } else if (/^\s*(?:\[\d{1,3}\]|\d{1,3}\.)\s*$/.test(lines[i] ?? '')) {
        numbered += 1;
      }
    }
    if (numbered < 3) start = -1;
  }
  if (start < 0) return [];

  const entries: ParsedEntry[] = [];
  let current: { key: string; parts: string[] } | null = null;
  const flush = () => {
    if (!current) return;
    const raw = cleanText(current.parts.join(' ').replace(/\s+/g, ' '));
    if (raw.length >= 15 && !/^https?:\/\//i.test(raw)) {
      entries.push({ key: current.key, raw });
    }
    current = null;
  };

  for (let i = start; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (isNoise(line)) continue;
    const m = /^\s*(?:\[(\d{1,3})\]|(\d{1,3})\.)\s*(.*)$/.exec(line);
    if (m) {
      flush();
      const key = String(Number(m[1] ?? m[2]));
      const rest = cleanText(m[3] ?? '');
      current = { key, parts: rest ? [rest] : [] };
      continue;
    }
    if (/^\s*#\s*第\s*\d+\s*页/.test(line)) continue;
    if (current) current.parts.push(line.trim());
  }
  flush();
  if (entries.length === 0 && heading >= 0) {
    // 没有编号、只有作者-年份的参考表：按空行切块，保留顺序作为稳定局部 key。
    return lines
      .slice(start)
      .join('\n')
      .split(/\n\s*\n/)
      .map(block => cleanText(block.replace(/\s+/g, ' ')))
      .filter(raw => raw.length >= 20 && !/^https?:\/\//i.test(raw))
      .map((raw, index) => ({ key: `a${index + 1}`, raw }));
  }
  return entries.filter((e, i, arr) => arr.findIndex(x => x.key === e.key) === i);
}

function doiOf(text: string): string | null {
  const m = /\b(10\.\d{4,9}\/[^\s"'<>]+)/i.exec(text);
  if (!m) return null;
  return m[1]!.replace(/[),.;，。；）]+$/, '');
}

function urlOf(text: string): string | null {
  const m = /\bhttps?:\/\/[^\s<>"'）)]+/i.exec(text);
  return m ? m[0].replace(/[),.;，。；）]+$/, '') : null;
}

function yearOf(text: string): number | null {
  const m = /\b(19|20)\d{2}\b/.exec(text);
  if (!m) return null;
  const y = Number(m[0]);
  return y >= 1900 && y <= 2035 ? y : null;
}

function normalize(text: string): string {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

const TITLE_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'into', 'over', 'under', 'between',
  'using', 'based', 'study', 'analysis', 'effect', 'effects', 'role',
]);

function titleWords(text: string | null | undefined): Set<string> {
  return new Set(
    String(text ?? '')
      .toLowerCase()
      .split(/[^a-z0-9\u00c0-\u024f\u4e00-\u9fff]+/u)
      .filter(w => w.length >= 3 && !TITLE_STOPWORDS.has(w))
  );
}

function matchReference(
  ref: ParsedEntry,
  papers: LocalPaperIdentity[]
): { status: PaperReferenceRow['match_status']; paperId: string | null } {
  const doi = doiOf(ref.raw);
  if (doi) {
    const hit = papers.find(p => p.doi && p.doi.toLowerCase() === doi.toLowerCase());
    if (hit) return { status: 'confirmed', paperId: hit.paperId };
  }
  const rawNorm = normalize(ref.raw);
  const rawWords = titleWords(ref.raw);
  let partial: LocalPaperIdentity | null = null;
  let bestOverlap = 0;
  let bestPaper: LocalPaperIdentity | null = null;
  for (const p of papers) {
    const t = normalize(p.title ?? '');
    if (!t || t.length < 12) continue;
    if (rawNorm.includes(t)) return { status: 'confirmed', paperId: p.paperId };
    // 标题的后半段常被截断；只把足够长的匹配当作 ambiguity，避免把
    // 「Introduction」这种通用词当成同一篇论文。
    if (t.length >= 28) {
      const head = t.slice(0, Math.min(60, Math.max(24, Math.floor(t.length * 0.55))));
      if (rawNorm.includes(head)) {
        if (!partial) partial = p;
        else if (partial.paperId !== p.paperId) partial = null;
      }
    }
    const titleTokens = titleWords(p.title);
    if (titleTokens.size < 4 || rawWords.size === 0) continue;
    let hit = 0;
    for (const token of titleTokens) if (rawWords.has(token)) hit += 1;
    const overlap = hit / titleTokens.size;
    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      bestPaper = p;
    }
  }
  // 标题词项重合是保守兜底：≥78% 视为同一篇，55%–78% 只记为可能匹配。
  if (bestPaper && bestOverlap >= 0.78) {
    return { status: 'confirmed', paperId: bestPaper.paperId };
  }
  if (partial) return { status: 'ambiguous', paperId: partial.paperId };
  if (bestPaper && bestOverlap >= 0.55) {
    return { status: 'ambiguous', paperId: bestPaper.paperId };
  }
  return { status: 'unmatched', paperId: null };
}

function numericRefs(content: string, valid: Set<string>): string[] {
  const out: string[] = [];
  for (const token of content.split(/[,;，；]/)) {
    const t = token.trim();
    const range = /^(\d{1,3})\s*[-–—]\s*(\d{1,3})$/.exec(t);
    if (range) {
      const a = Number(range[1]);
      const b = Number(range[2]);
      if (a <= b && b - a <= 50) {
        for (let n = a; n <= b; n += 1) if (valid.has(String(n))) out.push(String(n));
      }
      continue;
    }
    if (/^\d{1,3}$/.test(t) && valid.has(t)) out.push(t);
  }
  return [...new Set(out)];
}

function extractCitationRows(
  paperId: string,
  spans: PaperSpanRow[],
  refs: PaperReferenceRow[]
): PaperCitationRow[] {
  const valid = new Set(refs.map(r => r.ref_key));
  if (valid.size === 0) return [];
  const refByAuthorYear = new Map<string, string[]>();
  for (const r of refs) {
    const y = r.year;
    if (!y) continue;
    const first = (r.raw.split(/[,.;]/)[0] ?? '').trim().split(/\s+/)[0] ?? '';
    const key = `${normalize(first)}::${y}`;
    const list = refByAuthorYear.get(key) ?? [];
    list.push(r.ref_key);
    refByAuthorYear.set(key, list);
  }

  const citations: PaperCitationRow[] = [];
  const seen = new Set<string>();
  for (const span of spans) {
    const text = span.text ?? '';
    if (!text) continue;

    const push = (marker: string, start: number, keys: string[]) => {
      if (keys.length === 0) return;
      const citationId = crypto
        .createHash('sha1')
        .update(`${paperId}|${span.span_id}|${start}|${marker}`)
        .digest('hex');
      if (seen.has(citationId)) return;
      seen.add(citationId);
      const absoluteStart =
        span.char_start != null ? Number(span.char_start) + start : start;
      citations.push({
        citation_id: citationId,
        paper_id: paperId,
        span_id: span.span_id,
        block_id: span.block_id ?? null,
        section: span.section ?? null,
        marker,
        char_start: absoluteStart,
        char_end: absoluteStart + marker.length,
        ref_keys_json: JSON.stringify(keys),
        context: text.slice(Math.max(0, start - 90), Math.min(text.length, start + marker.length + 120)),
      });
    };

    // [1]、[1,2]、[1-3]、[1, 2]；只接受方括号内全是数字/分隔符的内容。
    const numericRe = /\[([0-9][0-9\s,;，；\-–—]*)\]/g;
    for (const m of text.matchAll(numericRe)) {
      const keys = numericRefs(m[1] ?? '', valid);
      if (keys.length) push(m[0], m.index ?? 0, keys);
    }

    // (Smith et al., 2018) / (Smith and Jones, 2018)
    const authorYearRe =
      /\(([A-Z][A-Za-zÀ-ÿ'’\-]{2,})(?:\s+(?:et\s+al\.?|and\s+[A-Z][A-Za-zÀ-ÿ'’\-]{2,}))?,\s*((?:19|20)\d{2})\)/g;
    for (const m of text.matchAll(authorYearRe)) {
      const surname = normalize(m[1] ?? '');
      const year = m[2] ?? '';
      const keys = refByAuthorYear.get(`${surname}::${year}`) ?? [];
      if (keys.length) push(m[0], m.index ?? 0, keys);
    }

    // Smith et al. (2018) / Smith (2018)
    const narrativeRe =
      /\b([A-Z][A-Za-zÀ-ÿ'’\-]{2,})(?:\s+(?:et\s+al\.?|and\s+[A-Z][A-Za-zÀ-ÿ'’\-]{2,}))?\s*\(((?:19|20)\d{2})\)/g;
    for (const m of text.matchAll(narrativeRe)) {
      const surname = normalize(m[1] ?? '');
      const year = m[2] ?? '';
      const keys = refByAuthorYear.get(`${surname}::${year}`) ?? [];
      if (keys.length) push(m[0], m.index ?? 0, keys);
    }
  }
  return citations;
}

/**
 * 从原始转换稿 + span 文本抽取文末条目与正文引文。
 * 返回的行可以直接放进 PaperPublishItem。
 */
export function extractPaperCitations(
  paperId: string,
  sourcePath: string | null | undefined,
  spans: PaperSpanRow[],
  papers: LocalPaperIdentity[]
): CitationExtraction {
  const { text, note } = readDocumentText(sourcePath);
  if (!text) return { references: [], citations: [], note };
  const entries = parseReferenceEntries(text);
  if (entries.length === 0) {
    return { references: [], citations: [], note: '未识别到文末参考文献条目' };
  }
  const references: PaperReferenceRow[] = entries.map((entry, index) => {
    const match = matchReference(entry, papers);
    return {
      paper_id: paperId,
      ref_key: entry.key,
      ordinal: index + 1,
      raw: entry.raw,
      authors: null,
      title: null,
      year: yearOf(entry.raw),
      doi: doiOf(entry.raw),
      url: urlOf(entry.raw),
      source_anchor: `ref:${entry.key}`,
      match_status: match.status,
      matched_paper_id: match.paperId,
      metadata_json: null,
    };
  });
  const citations = extractCitationRows(paperId, spans, references);
  return {
    references,
    citations,
    note: citations.length === 0 ? '识别到文末条目，但正文没有可回链的标记' : undefined,
  };
}
