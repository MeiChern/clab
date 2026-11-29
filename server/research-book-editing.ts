import type { ResearchDecision } from '../shared/research-queue.js';

export interface BookEdit { id: number; text: string }
export interface BookAudit {
  summary: string;
  findings: Array<{ id: number; finding: string; source: string; action: string }>;
}
export interface BookFigure {
  target: number;
  title: string;
  rows: Array<{ heading: string; steps: Array<{ title: string; detail: string }> }>;
}
export interface BookReview {
  accepted: number[];
  figureAccepted: boolean;
  summary: string;
  decision?: Pick<ResearchDecision, 'question' | 'reason' | 'options'>;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('缺少结构化交付。');
  return value as Record<string, unknown>;
}

function line(value: unknown, limit: number) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > limit || /[\r\n]/.test(value)) {
    throw new Error('交付内容缺失或超出长度限制。');
  }
  return value.trim();
}

function list(value: unknown, max: number, min = 0): unknown[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) throw new Error('交付条目数量无效。');
  return value;
}

function entryId(value: unknown, entries: Map<number, string>) {
  if (typeof value !== 'number' || !entries.has(value)) throw new Error('交付引用了无效的段落编号。');
  return value;
}

const structuralLine = /^\s*(?:[-*+]\s|\d+[.)]\s|[|>#<!]|`{3}|~{3}|\$\$|\*{1,2}(?:图|表)\s*\d+[.\-－])/m;

export function readBookJson(raw: string): Record<string, unknown> {
  const candidates = [
    raw.trim(),
    ...Array.from(raw.matchAll(/```(?:json)?\s*([\s\S]*?)\s*```/gi), match => match[1]),
    // Some adapters concatenate commentary and the final answer without a separator.
    ...Array.from(raw.matchAll(/\{\s*(?:"|\})/g), match => raw.slice(match.index).trim()),
  ];
  for (const candidate of candidates.reverse()) {
    try { return record(JSON.parse(candidate)); } catch { /* Continue to the preceding complete object. */ }
  }
  throw new Error('模型没有交付可读取的 JSON，请继续推进以重试这一步。');
}

export function chapterBlocks(markdown: string) {
  const blocks = markdown.trimEnd().replace(/\r\n/g, '\n').split(/(\n[\t ]*\n(?:[\t ]*\n)*)/);
  const prose = new Map<number, string>();
  const figures = new Map<number, string>();
  let references = false;
  let fence: string | undefined;
  for (let i = 0; i < blocks.length; i += 2) {
    const block = blocks[i];
    const wasFenced = !!fence;
    for (const match of block.matchAll(/^[ \t]*(`{3,}|~{3,})([^\n]*)$/gm)) {
      const [marker, tail] = [match[1], match[2]];
      if (!fence) fence = marker;
      else if (fence[0] === marker[0] && marker.length >= fence.length && !tail.trim()) fence = undefined;
    }
    if (wasFenced || fence) continue;
    if (/^#{1,6}\s+参考文献\s*$/m.test(block)) references = true;
    if (references) continue;
    if (/^!\[[^\]]*\]\([^\r\n)]+\)\s*$/.test(block)) figures.set(i, block);
    else if (block && !structuralLine.test(block)) prose.set(i, block);
  }
  return { blocks, prose, figures };
}

export function bookAudit(data: Record<string, unknown>, entries: Map<number, string>): BookAudit {
  return {
    summary: line(data.summary, 1600),
    findings: list(data.findings, 24).map(value => {
      const item = record(value);
      return { id: entryId(item.id, entries), finding: line(item.finding, 600),
        source: line(item.source, 500), action: line(item.action, 700) };
    }),
  };
}

export function bookEdits(data: Record<string, unknown>, entries: Map<number, string>): BookEdit[] {
  const seen = new Set<number>();
  return list(data.edits, 32).map(value => {
    const item = record(value);
    const id = entryId(item.id, entries);
    const replacement = line(item.text, 2200);
    if (seen.has(id) || structuralLine.test(replacement)) throw new Error('替换段落重复或改变了章节结构。');
    seen.add(id);
    return { id, text: replacement };
  }).filter(edit => edit.text !== entries.get(edit.id));
}

/** Place subsection headings in front of existing prose. Bodies, images, math and code stay byte-for-byte intact. */
export function layoutBookDraft(data: Record<string, unknown>, markdown: string): string {
  const { blocks, prose } = chapterBlocks(markdown);
  const seen = new Set<number>();
  for (const value of list(data.headings, 12)) {
    const item = record(value);
    const id = entryId(item.before, prose);
    const heading = line(item.title, 60);
    if (seen.has(id) || /[<>\[\]#*`\\]/.test(heading)) throw new Error('小标题重复或含有 Markdown 控制符。');
    if (item.level !== 2 && item.level !== 3) throw new Error('小标题仅支持二、三级。');
    seen.add(id);
    blocks[id] = '#'.repeat(item.level) + ' ' + heading + '\n\n' + blocks[id];
  }
  return blocks.join('') + '\n';
}

export function bookFigure(data: Record<string, unknown>, entries: Map<number, string>): BookFigure {
  return {
    target: entryId(data.target, entries),
    title: line(data.title, 32),
    rows: list(data.rows, 3, 1).map(value => {
      const row = record(value);
      const heading = line(row.heading, 80);
      if (labelWidth(heading) > 800) throw new Error('图件的行标题超出版面。');
      const steps = list(row.steps, 4, 2);
      const available = bookStepWidth(steps.length) - 24;
      return { heading, steps: steps.map(step => {
        const item = record(step);
        const title = line(item.title, 22);
        const detail = line(item.detail, 48);
        if (labelWidth(title) > available || figureLabelLines(detail, available).some(label => labelWidth(label) > available)) {
          throw new Error('图件说明超出两行版面。');
        }
        return { title, detail };
      }) };
    }),
  };
}

export function bookReview(data: Record<string, unknown>, edits: BookEdit[], figure: BookFigure): BookReview {
  const accepted = list(data.accepted, edits.length).map(id => {
    if (typeof id !== 'number' || !edits.some(edit => edit.id === id)) throw new Error('复核接受了不存在的改稿。');
    return id;
  });
  if (typeof data.figureAccepted !== 'boolean') throw new Error('缺少配图复核结果。');
  const review: BookReview = { accepted, figureAccepted: data.figureAccepted, summary: line(data.summary, 1600) };
  if (data.decision != null) {
    const value = record(data.decision);
    const id = value.id;
    if (id !== figure.target && !edits.some(edit => edit.id === id)) throw new Error('编辑决定缺少受影响的段落或配图。');
    const options = [...new Set(list(value.options, 3, 2).map(option => line(option, 160)))];
    if (options.length < 2) throw new Error('编辑决定缺少可区分的选项。');
    review.decision = { question: line(value.question, 220), reason: line(value.reason, 600), options };
  }
  return review;
}

const xml = (value: string) => value.replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char]!);

const labelWords = new Intl.Segmenter('zh', { granularity: 'word' });
const labelWidth = (value: string) => Array.from(value).reduce((width, char) =>
  width + (/\s/.test(char) ? 5 : /[\x20-\x7e+−÷×]/.test(char) ? 10 : 16), 0);
const BOOK_FIGURE_WIDTH = 1040;
const bookStepWidth = (columns: number) => (BOOK_FIGURE_WIDTH - 56 - 24 * (columns - 1)) / columns;

function figureLabelLines(value: string, available: number) {
  if (labelWidth(value) <= available) return [value];
  const words = new Set(Array.from(labelWords.segment(value), word => word.index));
  const cuts = Array.from(value.matchAll(/./gu), glyph => glyph.index).slice(1).reverse();
  for (const wordBoundary of [true, false]) {
    for (const cut of cuts) {
      if (wordBoundary && !words.has(cut)) continue;
      const first = value.slice(0, cut).trimEnd();
      const last = value.slice(cut).trimStart();
      if (/[（「《【(]$/.test(first) || /^[、，。；：？！）」》】),.%]/.test(last)) continue;
      if (labelWidth(first) <= available && labelWidth(last) <= available) return [first, last];
    }
  }
  const middle = cuts[Math.floor(cuts.length / 2)];
  return [value.slice(0, middle), value.slice(middle)];
}

export function renderBookFigure(figure: BookFigure) {
  const width = BOOK_FIGURE_WIDTH;
  const height = 65 + figure.rows.length * 124;
  const rows = figure.rows.map(({ heading, steps }, i) => {
    const y = 51 + i * 124;
    const stepWidth = bookStepWidth(steps.length);
    return `<text x="28" y="${y}" font-size="19" font-weight="bold">${xml(heading)}</text>` +
      steps.map(({ title, detail }, j) => {
        const x = 28 + j * (stepWidth + 24);
        const labels = figureLabelLines(detail, stepWidth - 24);
        const arrow = j ? `<path d="M${x - 20} ${y + 48}h14m-5 -5 5 5-5 5" fill="none" stroke="#47677c" stroke-width="2"/>` : '';
        return `${arrow}<rect x="${x}" y="${y + 12}" width="${stepWidth}" height="76" rx="4" fill="#f5f9fb" stroke="#7c9aab"/>
<text x="${x + 12}" y="${y + 37}" font-size="16" font-weight="bold">${xml(title)}</text>
${labels.map((label, k) => `<text x="${x + 12}" y="${y + 59 + 18 * k}" font-size="16">${xml(label)}</text>`).join('\n')}`;
      }).join('\n');
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-labelledby="title">
<title id="title">${xml(figure.title)}</title><rect width="100%" height="100%" fill="white"/>
<g font-family="Noto Sans CJK SC, Microsoft YaHei, sans-serif" fill="#152d3d">
<text x="28" y="28" font-size="22" font-weight="bold">${xml(figure.title)}</text>
${rows.join('\n')}
</g></svg>\n`;
}
