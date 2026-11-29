import { open } from 'node:fs/promises';
import { extname, posix } from 'node:path';
import { DOMParser, type XmlNode } from '@xmldom/xmldom/lib/index.js';
import { Open } from 'unzipper';
import type { OfficePreview } from '../shared/office-preview.js';
import { resolveInside, type FsErrorCode } from './fs.js';

const formats = { '.docx': 'document', '.xlsx': 'spreadsheet', '.pptx': 'presentation' } as const;
type Format = keyof typeof formats;
const MAX_ARCHIVE = 24 * 1024 * 1024;
const MAX_XML = 6 * 1024 * 1024;
const MAX_XML_TOTAL = 18 * 1024 * 1024;
const MAX_LINES = 400;
const MAX_SECTIONS = 24;
const MAX_ROWS = 150;
const MAX_COLUMNS = 40;

const elements = (node: XmlNode, localName: string) => Array.from(node.getElementsByTagNameNS('*', localName));
const content = (node: XmlNode, tag: string) => elements(node, tag).map(element => element.textContent ?? '').join('');
type FilePreview = { path: string; abs: string; size: number } & ({ kind: 'too-large' } | { kind: 'office'; office: OfficePreview });

export async function readOfficePreview(root: string, relative: string): Promise<FilePreview | { error: FsErrorCode } | { invalid: true } | undefined> {
  const extension = extname(relative).toLowerCase() as Format;
  if (!Object.hasOwn(formats, extension)) return;
  const resolved = resolveInside(root, relative);
  if ('error' in resolved) return resolved;
  const file = await open(resolved.abs, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile()) return { error: 'not-found' } as const;
    const base = { path: relative, abs: resolved.abs, size: stat.size };
    if (stat.size > MAX_ARCHIVE) return { ...base, kind: 'too-large' } as const;
    const buffer = Buffer.alloc(stat.size);
    let filled = 0;
    while (filled < buffer.length) {
      const { bytesRead } = await file.read(buffer, filled, buffer.length - filled, filled);
      if (!bytesRead) throw new Error('文件在读取时发生了变化，请刷新后重试');
      filled += bytesRead;
    }
    return { ...base, kind: 'office', office: await previewOffice(buffer, formats[extension]) } as const;
  } catch {
    return { invalid: true } as const;
  } finally { await file.close(); }
}

async function previewOffice(buffer: Buffer, kind: OfficePreview['kind']): Promise<OfficePreview> {
  const archive = await Open.buffer(buffer);
  if (archive.files.length > 10_000) throw new Error('Too many package entries');
  const files = new Map(archive.files.map(file => [file.path, file]));
  let xmlBytes = 0;
  let textBudget = 180_000;
  const result: OfficePreview = { kind, sections: [], limited: false };
  const previewText = (text: string) => {
    const length = Math.min(2000, textBudget, text.length);
    textBudget -= length;
    if (length < text.length) result.limited = true;
    return text.slice(0, length);
  };
  const subset = <T>(items: T[], count: number) => {
    if (items.length > count) result.limited = true;
    return items.slice(0, count);
  };
  async function xml(path: string, optional = false) {
    const entry = files.get(path);
    if (!entry && optional) return;
    if (!entry || entry.uncompressedSize > MAX_XML) throw new Error('Unsupported Office package entry');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of entry.stream()) {
      size += chunk.length;
      xmlBytes += chunk.length;
      if (size > MAX_XML || xmlBytes > MAX_XML_TOTAL) throw new Error('Office preview exceeds its limit');
      chunks.push(Buffer.from(chunk));
    }
    const bytes = Buffer.concat(chunks);
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
    const xmlSource = new TextDecoder(encoding).decode(bytes);
    if (/<!DOCTYPE|<!ENTITY/i.test(xmlSource)) throw new Error('Unsupported XML declaration');
    return new DOMParser({ errorHandler: { warning() {}, error() {}, fatalError() { throw new Error('Invalid XML'); } } })
      .parseFromString(xmlSource, 'application/xml');
  }
  async function targets(file: string, folder: 'xl' | 'ppt') {
    const relations = await xml(file);
    return new Map(elements(relations!, 'Relationship').flatMap(node => {
      const target = node.getAttribute('Target') ?? '';
      if (node.getAttribute('TargetMode') === 'External' || !target || target.includes('\\') || target.includes(':')) return [];
      const resolved = target.startsWith('/') ? posix.normalize(target).slice(1) : posix.join(folder, target);
      const id = node.getAttribute('Id');
      return id && resolved.startsWith(folder + '/') && resolved.endsWith('.xml') ? [[id, resolved] as const] : [];
    }));
  }
  const relationOf = (element: XmlNode) => Array.from(element.attributes).find(attribute => attribute.localName === 'id' && attribute.prefix)?.value;

  if (kind === 'document') {
    const document = await xml('word/document.xml');
    const lines = elements(document!, 'p').map(node => content(node, 't')).filter(Boolean);
    result.sections.push({ title: '正文', lines: subset(lines, MAX_LINES).map(previewText) });
  } else if (kind === 'spreadsheet') {
    const [workbook, relations, strings] = await Promise.all([
      xml('xl/workbook.xml'), targets('xl/_rels/workbook.xml.rels', 'xl'), xml('xl/sharedStrings.xml', true),
    ]);
    const shared = strings ? elements(strings, 'si').map(node => content(node, 't')) : [];
    for (const sheet of subset(elements(workbook!, 'sheet'), MAX_SECTIONS)) {
      const path = relations.get(relationOf(sheet) ?? '');
      if (!path) continue;
      const data = await xml(path);
      const rowNodes = subset(elements(data!, 'row'), MAX_ROWS);
      const rows = rowNodes.map(node => {
        const row: string[] = [];
        for (const cell of elements(node, 'c')) {
          const column = (cell.getAttribute('r') ?? '').match(/^[A-Z]+/)?.[0];
          const index = column ? [...column].reduce((value, char) => value * 26 + char.charCodeAt(0) - 64, 0) - 1 : row.length;
          if (index >= MAX_COLUMNS) { result.limited = true; continue; }
          const value = content(cell, 'v');
          const type = cell.getAttribute('t');
          const displayed = type === 's' ? shared[Number(value)] ?? '' : type === 'inlineStr' ? content(cell, 't') :
            type === 'b' ? value === '1' ? 'TRUE' : 'FALSE' : value || (content(cell, 'f') ? '=' + content(cell, 'f') : '');
          row[index] = previewText(displayed);
        }
        return Array.from(row, value => value ?? '');
      });
      result.sections.push({ title: previewText(sheet.getAttribute('name') || '工作表'), rows,
        rowNumbers: rowNodes.map((node, index) => Number(node.getAttribute('r')) || index + 1) });
    }
  } else {
    const [presentation, relations] = await Promise.all([xml('ppt/presentation.xml'), targets('ppt/_rels/presentation.xml.rels', 'ppt')]);
    for (const slide of subset(elements(presentation!, 'sldId'), MAX_SECTIONS)) {
      const path = relations.get(relationOf(slide) ?? '');
      if (!path) continue;
      const data = await xml(path);
      const lines = elements(data!, 'p').map(node => content(node, 't')).filter(Boolean);
      result.sections.push({ title: `第 ${result.sections.length + 1} 页`, lines: subset(lines, MAX_LINES).map(previewText) });
    }
  }
  return result;
}
