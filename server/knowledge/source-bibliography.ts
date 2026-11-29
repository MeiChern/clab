import { opendir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { setImmediate as pause } from 'node:timers/promises';
import { resolveInside } from '../fs.js';
import { paperExtensions, readPaperFile } from './paper-file.js';
import { columns, openSourceDb, plainText, splitRecord, sqlName, stringValue, type SourceRecord, type SourceWarning } from './source-utils.js';

type Kind = 'endnote' | 'mendeley' | 'citavi';
const documentTables: Record<Kind, string[]> = {
  endnote: ['refs'], mendeley: ['documents'], citavi: ['Reference'],
};
const titleNames = ['title','primarytitle','bibliographictitle'];
const textNames = ['title','abstract','abstractnote','author','authors','keywords','year','yearresolved','date','doi','electronic_resource_num',
  'secondary_title','short_title','journal','source','publication','subtitle','notes','research_notes','label','isbn','isbn13','issn','summary','url'];
const idNames = ['id','uuid','guid','documentid','referenceid','record_number','recnum','recnum1','recordid','_id'];
const jsonNames = ['json','data','document','documentjson','jsondata','metadata','value','jsonblob'];

function actual(fields: string[], names: string[]): string | undefined {
  return names.map(name => fields.find(col => col.toLowerCase() === name)).find(Boolean);
}

function liveSql(fields: string[]): string {
  const deleted = ['intrash','trashed','deleted','isdeleted','is_deleted','is_trashed','istrashed','is_deleted_locally'].flatMap(name => {
    const field = actual(fields, [name]);
    return field ? [`lower(cast(coalesce(${sqlName(field)},0) as text)) not in ('1','true','yes')`] : [];
  });
  return deleted.length ? ' WHERE ' + deleted.join(' AND ') : '';
}

function jsonContent(raw: unknown): Record<string, unknown> {
  try {
    const data = typeof raw === 'string' ? raw : raw instanceof Uint8Array ? Buffer.from(raw).toString('utf8') : '';
    const json = JSON.parse(data);
    return json.document || json.metadata || json;
  } catch { return {}; }
}

function fieldText(value: unknown): string {
  if (Array.isArray(value)) return value.map(v => {
    if (!v || typeof v !== 'object') return stringValue(v);
    return [v.first_name || v.firstName, v.last_name || v.lastName || v.name].filter(Boolean).join(' ');
  }).filter(Boolean).join(', ');
  return plainText(value);
}

async function* attachment(base: string, input: unknown, ref: string, title: string, signal?: AbortSignal, warn?: SourceWarning): AsyncGenerator<SourceRecord> {
  let filename = stringValue(input);
  if (!filename) return;
  try {
    if (/^file:/i.test(filename)) filename = fileURLToPath(filename);
    if (/^internal-pdf:\/\//i.test(filename)) filename = decodeURIComponent(filename.slice('internal-pdf://'.length));
    if (!paperExtensions.has(path.extname(filename).toLowerCase())) return;
    const relative = path.isAbsolute(filename) ? path.relative(base,filename) : filename;
    const resolved = resolveInside(base,relative);
    if ('error' in resolved) return;
    for await (const piece of readPaperFile(resolved.abs,signal)) {
      yield { ...piece, id: ref + ':attachment:' + piece.id, title };
    }
  } catch (error) {
    signal?.throwIfAborted();
    warn?.(path.basename(filename) + ' 附件未完整读取：' + (error as Error).message);
  }
}

async function* readDatabase(db: DatabaseSync, file: string, binding: string, kind: Kind, signal?: AbortSignal, warn?: SourceWarning): AsyncGenerator<SourceRecord> {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => String(r.name));
  const table = actual(tables, documentTables[kind].map(s => s.toLowerCase()));
  if (!table) throw new Error('未找到可识别的 ' + kind + ' 文献表');
  const fields = columns(db, table);
  const id = actual(fields, idNames);
  const titleKey = actual(fields, titleNames);
  const jsonKey = actual(fields, jsonNames);
  if (!id || (!titleKey && !jsonKey)) throw new Error(kind + ' 文献库版本或加密格式暂不支持');
  const pdfKey = kind === 'endnote' ? actual(fields,['link_to_pdf','file_attachments','file_attach']) : undefined;
  const selected = [...new Set([id,jsonKey,pdfKey,...fields.filter(col => textNames.includes(col.toLowerCase()))].filter((f): f is string => !!f))];
  const rows = db.prepare('SELECT ' + selected.map(sqlName).join(',') + ' FROM ' + sqlName(table) + liveSql(fields));
  const notes = kind === 'mendeley' && ['documentid','uuid','page','note'].every(name => columns(db,'FileNotes').some(c => c.toLowerCase() === name))
    ? db.prepare('SELECT uuid, page, note FROM FileNotes WHERE documentId=?') : null;
  const attached = kind === 'mendeley' && ['documentid','hash'].every(name => columns(db,'DocumentFiles').some(c => c.toLowerCase() === name)) &&
    ['hash','localurl'].every(name => columns(db,'Files').some(c => c.toLowerCase() === name))
    ? db.prepare('SELECT DISTINCT f.localUrl FROM DocumentFiles df JOIN Files f ON f.hash=df.hash WHERE df.documentId=?') : null;
  const base = (await stat(binding)).isDirectory() ? binding : path.dirname(binding);
  let count = 0;
  for (const row of rows.iterate()) {
    signal?.throwIfAborted();
    if (++count % 128 === 0) await pause();
    const json = jsonKey ? jsonContent(row[jsonKey]) : {};
    if (json.deleted === true || json.trashed === true || json.inTrash === true) continue;
    const key = String(row[id]);
    const title = plainText(titleKey ? row[titleKey] : json.title) || plainText(json.title);
    if (!title) continue;
    const extra = Object.entries(json).filter(([k]) => textNames.includes(k.toLowerCase())).map(([,v]) => fieldText(v));
    const text = [...new Set([title,...selected.filter(col => col !== id && col !== jsonKey && col !== pdfKey).map(col => fieldText(row[col])),...extra].filter(Boolean))].join('\n');
    const doiKey = actual(fields, ['doi','electronic_resource_num']);
    const doi = stringValue(doiKey ? row[doiKey] : json.doi || (json.identifiers as { doi?: string } | undefined)?.doi);
    const ref = path.relative(base,file).split(path.sep).join('/') + ':ref:' + key;
    const locator = doi ? 'https://doi.org/' + doi.replace(/^https?:\/\/(dx\.)?doi\.org\//i, '') : file + ' · ' + key;
    yield* splitRecord({ id: ref, title, text, locator });
    if (notes) for (const note of notes.iterate(row[id])) {
      yield* splitRecord({ id: ref + ':note:' + note.uuid, title, text: plainText(note.note),
        locator: locator + (note.page != null ? ' · 页 ' + note.page : '') });
    }
    if (attached) for (const entry of attached.iterate(row[id])) {
      yield* attachment(base,entry.localUrl,ref,title,signal,warn);
    }
    if (pdfKey && binding.toLowerCase().endsWith('.enl')) {
      const folder = path.join(binding.slice(0,-4) + '.Data','PDF');
      for (const name of new Set(plainText(row[pdfKey]).split(/[\r\n]+/))) yield* attachment(folder,name,ref,title,signal,warn);
    }
  }
  // Citavi knowledge items, locations and notes are stored separately from references.
  if (kind === 'citavi') {
    for (const name of ['knowledgeitem','quotation','location','note']) {
      const child = actual(tables, [name]);
      if (!child) continue;
      const childFields = columns(db, child);
      const childId = actual(childFields, ['id','knowledgeitemid','locationid','quotationid']);
      const refId = actual(childFields, ['referenceid','reference_id']);
      const content = childFields.filter(c => ['corestatement','text','quotation','notes','pagenumber','pagerange','address','url','location'].includes(c.toLowerCase()));
      if (!childId || !refId || !titleKey || !content.length) continue;
      const refs = db.prepare('SELECT ' + sqlName(titleKey) + ' AS title FROM (SELECT * FROM ' + sqlName(table) + liveSql(fields) + ') WHERE ' + sqlName(id) + '=?');
      for (const row of db.prepare('SELECT ' + [childId,refId,...content].map(sqlName).join(',') + ' FROM ' + sqlName(child) + liveSql(childFields)).iterate()) {
        signal?.throwIfAborted();
        const ref = refs.get(row[refId]);
        if (!ref) continue;
        yield* splitRecord({ id: path.basename(file) + ':' + child + ':' + row[childId], title: plainText(ref.title),
          text: content.map(c => fieldText(row[c])).filter(Boolean).join('\n'), locator: file + ' · ' + child + ' ' + row[childId] });
      }
    }
  }
}

async function* candidates(binding: string, kind: Kind): AsyncGenerator<string> {
  if ((await stat(binding)).isFile()) {
    yield binding;
    if (kind === 'endnote' && path.extname(binding).toLowerCase() === '.enl') {
      const sidecar = binding.slice(0,-4) + '.Data';
      for (const file of ['sdb/sdb.eni','sdb/sdb.sqlite']) {
        const alternate = path.join(sidecar,file);
        if ((await stat(alternate).catch(() => null))?.isFile()) yield alternate;
      }
    }
    return;
  }
  if (kind !== 'mendeley') throw new Error('请选择 EndNote .enl 或 Citavi .ctv6 项目文件');
  for (const dir of [binding,path.join(binding,'userfiles')]) {
    if (!(await stat(dir).catch(() => null))?.isDirectory()) continue;
    for await (const entry of await opendir(dir)) {
      if (entry.isFile() && /\.(sqlite|sqlite3|db)$/i.test(entry.name)) yield path.join(dir,entry.name);
    }
  }
}

export async function* readBibliography(binding: string, kind: Kind, signal?: AbortSignal, warn?: SourceWarning): AsyncGenerator<SourceRecord> {
  let success = false;
  let lastError: unknown;
  for await (const file of candidates(binding,kind)) {
    signal?.throwIfAborted();
    let db: DatabaseSync | undefined;
    let started = false;
    try {
      db = openSourceDb(file);
      for await (const record of readDatabase(db,file,binding,kind,signal,warn)) { started = true; yield record; }
      success = true;
      if (kind !== 'mendeley') return;
    } catch (error) {
      signal?.throwIfAborted();
      if (started) throw error;
      lastError = error;
    } finally { db?.close(); }
  }
  if (!success) throw new Error('未能读取 ' + kind + ' 的本地 SQLite 资料，数据库可能已加密或格式不受支持', { cause: lastError });
}
