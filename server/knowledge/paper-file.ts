import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { Parser } from 'htmlparser2';

export interface PaperPassage {
  id: string;
  title: string;
  text: string;
  locator: string;
}

export const paperExtensions = new Set(['.pdf', '.html', '.htm', '.md', '.markdown', '.txt', '.text']);
const MAX_PASSAGE = 1000;
const blockTags = new Set(['article', 'section', 'div', 'p', 'li', 'blockquote', 'pre', 'tr', 'caption', 'figcaption', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const skipTags = new Set(['script', 'style', 'svg', 'noscript', 'nav', 'template']);
const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' });

export function paperPassageId(origin: string, position: string): string {
  return createHash('sha256').update(origin).update('\0').update(position).digest('hex');
}

function* passageText(raw: string): Generator<string> {
  const text = raw.replace(/(\p{Script=Han})[ \t]*\r?\n[ \t]*(?=\p{Script=Han})/gu, '$1')
    .replace(/[\u0000-\u0008\u000b-\u001f]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  if (!text) return;
  if (text.length <= MAX_PASSAGE) { yield text; return; }
  let pending = '';
  for (const { segment } of sentences.segment(text)) {
    if (pending && pending.length + segment.length > MAX_PASSAGE) {
      yield pending.trim();
      pending = '';
    }
    for (const char of segment) {
      if (pending.length + char.length > MAX_PASSAGE) {
        if (pending.trim()) yield pending.trim();
        pending = '';
      }
      pending += char;
    }
  }
  if (pending.trim()) yield pending.trim();
}

interface Paragraph { text: string; section?: string; anchor?: string }

function htmlParagraphs(html: string) {
  const paragraphs: Paragraph[] = [];
  const stack: { tag: string; hidden: boolean; inHead: boolean; anchor?: string }[] = [];
  let headTitle = '', citationTitle = '', firstHeading = '', section = '', buffer = '';
  let heading = false;
  const flush = () => {
    const text = buffer.trim();
    buffer = '';
    if (!text) return;
    if (heading) {
      section = text.replace(/\s+/gu, ' ').slice(0, 180);
      if (!firstHeading) firstHeading = section;
    }
    paragraphs.push({ text, section, anchor: stack.at(-1)?.anchor });
  };
  const parser = new Parser({
    onopentag(tag, attr) {
      const parent = stack.at(-1);
      const hidden = !!parent?.hidden || skipTags.has(tag) || 'hidden' in attr || attr['aria-hidden'] === 'true';
      if (blockTags.has(tag) && !hidden) flush();
      stack.push({ tag, hidden, inHead: tag === 'head' || !!parent?.inHead, anchor: attr.id || parent?.anchor });
      if (hidden) return;
      if (tag === 'meta' && /^(citation_title|dc\.title|og:title)$/i.test(attr.name || attr.property || '')) {
        citationTitle ||= attr.content?.trim() || '';
      }
      if (/^h[1-6]$/u.test(tag)) heading = true;
      if (tag === 'br' || tag === 'td' || tag === 'th') buffer += ' ';
    },
    ontext(text) {
      const frame = stack.at(-1);
      if (frame?.hidden) return;
      if (frame?.tag === 'title') headTitle += text;
      else if (!frame?.inHead) buffer += text;
    },
    onclosetag(tag) {
      if (!stack.at(-1)?.hidden && blockTags.has(tag)) {
        flush();
        if (/^h[1-6]$/u.test(tag)) heading = false;
      }
      stack.pop();
    },
  });
  parser.end(html);
  flush();
  return { title: (citationTitle || firstHeading || headTitle).trim(), paragraphs };
}

function textParagraphs(input: string, markdown: boolean) {
  let title = '', section = '';
  const paragraphs: Paragraph[] = [];
  const text = markdown ? input.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u, '') : input;
  for (const part of text.trim().split(markdown ? /\r?\n\s*\r?\n|\r?\n(?=#{1,6}\s)/u : /\r?\n\s*\r?\n/u)) {
    const heading = markdown && /^(#{1,6})\s+([^\r\n]+)(?:\r?\n|$)/u.exec(part);
    if (heading) {
      section = heading[2]!.trim().replace(/\s+#+$/u, '');
      if (heading[1] === '#' && !title) title = section;
    }
    const body = heading ? part.slice(heading[0].length).trim() || section : part;
    if (body.trim()) paragraphs.push({ text: body, section });
  }
  return { title, paragraphs };
}

function decodeDocument(data: Buffer, html: boolean): string {
  if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder('utf-16le').decode(data);
  if (data[0] === 0xfe && data[1] === 0xff) return new TextDecoder('utf-16be').decode(data);
  const charset = html && /<meta\b[^>]*?\bcharset\s*=\s*["']?\s*([\w.-]+)/i.exec(data.toString('latin1', 0, 4096))?.[1];
  if (charset) return new TextDecoder(charset, { fatal: true }).decode(data);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(data); }
  catch { return new TextDecoder('gb18030', { fatal: true }).decode(data); }
}

/** Read visible text at an exact HTML anchor without sending markup to the renderer. */
export function paperHtmlAnchorText(data: Buffer, anchor: string): string | undefined {
  const stack: Array<{ hidden: boolean; inside: boolean }> = [];
  let matches = 0;
  let text = '';
  const parser = new Parser({
    onopentag(tag, attr) {
      const parent = stack.at(-1);
      const hidden = !!parent?.hidden || tag === 'head' || skipTags.has(tag) || 'hidden' in attr || attr['aria-hidden'] === 'true';
      const match = !hidden && attr.id === anchor;
      if (match) matches++;
      stack.push({ hidden, inside: match || !!parent?.inside });
      if (!hidden && parent?.inside && (blockTags.has(tag) || tag === 'br' || tag === 'td' || tag === 'th')) text += ' ';
    },
    ontext(value) {
      const frame = stack.at(-1);
      if (frame?.inside && !frame.hidden && text.length < 8192) text += value.slice(0, 8192 - text.length);
    },
    onclosetag() { stack.pop(); },
  });
  parser.end(decodeDocument(data, true));
  return matches === 1 ? text.replace(/\s+/gu, ' ').trim() || undefined : undefined;
}

function* passages(file: string, title: string, paragraphs: Paragraph[], page?: number): Generator<PaperPassage> {
  for (const [index, paragraph] of paragraphs.entries()) {
    const local = paragraph.anchor ? file + '#' + paragraph.anchor : file;
    const position = [page && `第 ${page} 页`, paragraph.section, `第 ${index + 1} 段`].filter(Boolean).join(' · ');
    let part = 0;
    for (const text of passageText(paragraph.text)) {
      const locator = `${local} · ${position}${part ? ` · 续 ${part}` : ''}`;
      yield { id: paperPassageId(file, `${page || 0}:${index}:${part++}:${text}`), title, text, locator };
    }
  }
}

/** Extract locally without rendering a page, executing PDF actions, or loading remote resources. */
export async function* readPaperFile(file: string, signal?: AbortSignal): AsyncGenerator<PaperPassage> {
  signal?.throwIfAborted();
  const ext = path.extname(file).toLowerCase();
  if (!paperExtensions.has(ext)) throw new Error(`不支持的论文文件格式：${path.basename(file)}`);
  const maxBytes = (ext === '.pdf' ? 256 : 32) * 1024 * 1024;
  if ((await stat(file)).size > maxBytes) throw new Error(`${path.basename(file)} 超出单文件读取上限 ${maxBytes / 1024 / 1024} MB`);
  const data = await readFile(file, { signal });
  const filename = path.basename(file, path.extname(file));
  let extracted = false;
  if (ext === '.pdf') {
    const { getDocumentProxy } = await import('unpdf');
    const pdf = await getDocumentProxy(new Uint8Array(data.buffer, data.byteOffset, data.length), {
      disableFontFace: true, useWorkerFetch: false, useWasm: false, verbosity: 0,
    });
    try {
      const { info } = await pdf.getMetadata();
      const pdfTitle = (info as { Title?: unknown } | undefined)?.Title;
      const title = typeof pdfTitle === 'string' && pdfTitle.trim() ? pdfTitle.trim() : filename;
      for (let page = 1; page <= pdf.numPages; page++) {
        signal?.throwIfAborted();
        const docPage = await pdf.getPage(page);
        const content = await docPage.getTextContent();
        let pageText = '';
        for (const item of content.items) {
          if ('str' in item) pageText += item.str + (item.hasEOL ? '\n' : '');
        }
        docPage.cleanup();
        for (const hit of passages(file, title, textParagraphs(pageText, false).paragraphs, page)) {
          signal?.throwIfAborted();
          extracted = true;
          yield hit;
        }
      }
    } finally { await pdf.loadingTask.destroy(); }
  } else {
    const html = ext === '.html' || ext === '.htm';
    const text = decodeDocument(data, html);
    const parsed = html ? htmlParagraphs(text) : textParagraphs(text, ext === '.md' || ext === '.markdown');
    for (const hit of passages(file, parsed.title || filename, parsed.paragraphs)) {
      signal?.throwIfAborted();
      extracted = true;
      yield hit;
    }
  }
  if (!extracted) throw new Error(`${path.basename(file)} 没有可提取的正文${ext === '.pdf' ? '，扫描件需先完成 OCR' : ''}`);
}
