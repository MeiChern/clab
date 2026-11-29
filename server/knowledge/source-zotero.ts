import { createReadStream, statSync } from 'node:fs';
import path from 'node:path';
import { setImmediate as pause } from 'node:timers/promises';
import { resolveInside } from '../fs.js';
import { readPaperFile } from './paper-file.js';
import { columns, openSourceDb, plainText, splitRecord, stringValue, type SourceRecord, type SourceWarning } from './source-utils.js';

/** SQLite metadata and Zotero's own attachment text cache live together in its data directory. */
export async function* readZotero(fileOrDir: string, signal?: AbortSignal, warn?: SourceWarning): AsyncGenerator<SourceRecord> {
  const file = statSync(fileOrDir).isDirectory() ? path.join(fileOrDir, 'zotero.sqlite') : fileOrDir;
  const storage = path.join(path.dirname(file), 'storage');
  const db = openSourceDb(file);
  try {
    const hasGroups = columns(db, 'groups').includes('libraryID');
    const group = hasGroups ? '(SELECT groupID FROM groups WHERE libraryID=i.libraryID)' : 'NULL';
    const trashed = columns(db, 'deletedItems').includes('itemID');
    const live = (ids: string) => trashed ? ' AND NOT EXISTS (SELECT 1 FROM deletedItems WHERE itemID IN (' + ids + '))' : '';
    const fields = db.prepare(`SELECT f.fieldName AS name, v.value FROM itemData d
      JOIN fields f ON f.fieldID=d.fieldID JOIN itemDataValues v ON v.valueID=d.valueID
      WHERE d.itemID=? AND f.fieldName IN ('title','bookTitle','caseName','subject','nameOfAct','abstractNote',
      'publicationTitle','proceedingsTitle','date','DOI','ISBN','url','shortTitle','reportNumber')`);
    const authors = columns(db, 'creators').length ? db.prepare(`SELECT c.firstName,c.lastName FROM itemCreators ic
      JOIN creators c ON c.creatorID=ic.creatorID WHERE ic.itemID=? ORDER BY ic.orderIndex`) : null;
    const tags = columns(db, 'itemTags').length ? db.prepare(`SELECT t.name FROM itemTags it JOIN tags t ON t.tagID=it.tagID WHERE it.itemID=?`) : null;
    const titleFor = (item: number) => {
      const rows = fields.all(item);
      return stringValue(rows.find(r => ['title','caseName','subject','nameOfAct','bookTitle'].includes(String(r.name)))?.value);
    };
    const refFor = (key: string, groupId: unknown) =>
      (groupId == null ? 'library/' : 'groups/' + groupId + '/') + 'items/' + encodeURIComponent(key);
    let count = 0;
    const entries = db.prepare(`SELECT i.itemID, i.key, ${group} AS groupId FROM items i JOIN itemTypes t ON t.itemTypeID=i.itemTypeID
      WHERE t.typeName NOT IN ('note','attachment','annotation')` + live('i.itemID'));
    for (const row of entries.iterate()) {
      signal?.throwIfAborted();
      if (++count % 128 === 0) await pause();
      const ref = refFor(String(row.key), row.groupId);
      const values = Object.fromEntries(fields.all(row.itemID).map(f => [String(f.name), plainText(f.value)]));
      const title = values.title || values.caseName || values.subject || values.nameOfAct || values.bookTitle || String(row.key);
      const people = authors?.all(row.itemID).map(c => [c.firstName,c.lastName].filter(Boolean).join(' ')).join(', ');
      const keywords = tags?.all(row.itemID).map(t => t.name).join(', ');
      yield* splitRecord({ id: ref, title, text: [title, people, values.date, values.abstractNote, keywords,
        values.publicationTitle, values.proceedingsTitle, values.bookTitle, values.DOI, values.ISBN, values.url]
        .filter(Boolean).join('\n'), locator: 'zotero://select/' + ref });
    }
    if (columns(db, 'itemNotes').length) {
      const notes = db.prepare('SELECT i.key,' + group + ' AS groupId, n.note,n.title,n.parentItemID FROM itemNotes n ' +
        'JOIN items i ON i.itemID=n.itemID WHERE n.note IS NOT NULL' + live('i.itemID,n.parentItemID'));
      for (const row of notes.iterate()) {
        signal?.throwIfAborted();
        const ref = refFor(String(row.key), row.groupId);
        yield* splitRecord({ id: ref, title: titleFor(Number(row.parentItemID)) || plainText(row.title) || 'Zotero 笔记',
          text: plainText(row.note), locator: 'zotero://select/' + ref });
      }
    }
    if (!columns(db, 'itemAttachments').length) return;
    if (columns(db, 'itemAnnotations').length) {
      const annotations = db.prepare('SELECT i.key,' + group + ' AS groupId, a.text,a.comment,a.pageLabel, att.key AS attachmentKey, ' +
        'af.parentItemID FROM itemAnnotations a JOIN items i ON i.itemID=a.itemID JOIN items att ON att.itemID=a.parentItemID ' +
        'JOIN itemAttachments af ON af.itemID=att.itemID WHERE 1' + live('i.itemID,att.itemID,af.parentItemID'));
      for (const row of annotations.iterate()) {
        signal?.throwIfAborted();
        const ref = refFor(String(row.attachmentKey), row.groupId);
        yield* splitRecord({ id: refFor(String(row.key), row.groupId), title: titleFor(Number(row.parentItemID)) || 'Zotero 批注',
          text: [plainText(row.text), plainText(row.comment)].filter(Boolean).join('\n'),
          locator: 'zotero://open-pdf/' + ref + '?annotation=' + encodeURIComponent(String(row.key)) +
            (row.pageLabel ? ' · 页 ' + row.pageLabel : '') });
      }
    }
    const attachments = db.prepare('SELECT i.itemID,i.key,' + group + ' AS groupId, a.parentItemID,a.path AS file ' +
      'FROM itemAttachments a JOIN items i ON i.itemID=a.itemID WHERE 1' + live('i.itemID,a.parentItemID'));
    for (const row of attachments.iterate()) {
      signal?.throwIfAborted();
      const key = String(row.key);
      if (!/^[A-Za-z0-9]+$/.test(key)) continue;
      const ref = refFor(key, row.groupId);
      const locator = 'zotero://select/' + ref;
      const title = titleFor(Number(row.parentItemID)) || titleFor(Number(row.itemID)) || key;
      const name = stringValue(row.file);
      const stored = name.startsWith('storage:') && /\.(pdf|html?|txt|md)$/i.test(name)
        ? resolveInside(storage, key + '/' + name.slice('storage:'.length)) : undefined;
      if (stored && !('error' in stored)) {
        let readAny = false;
        try {
          for await (const part of readPaperFile(stored.abs, signal)) {
            readAny = true;
            yield { ...part, id: ref + ':' + part.id, title, locator: locator + ' · ' + part.locator };
          }
          if (readAny) continue;
        } catch (error) {
          signal?.throwIfAborted();
          warn?.('Zotero 附件 ' + key + ' 未完整读取：' + (error as Error).message);
        }
      }
      // Stored PDFs retain real page boundaries. Zotero's text cache also
      // covers missing attachments and PDFs with only an OCR sidecar.
      const cache = resolveInside(storage, key + '/.zotero-ft-cache');
      try {
        if (!('error' in cache) && statSync(cache.abs).isFile() && statSync(cache.abs).size) {
          let buffer = '', part = 0;
          for await (const chunk of createReadStream(cache.abs, { encoding: 'utf8', highWaterMark: 16_384, signal })) {
            buffer += chunk;
            while (buffer.length >= 8000) {
              ++part;
              yield { id: ref + ':fulltext:' + part, title, text: buffer.slice(0, 8000), locator: locator + ' · 全文段 ' + part };
              buffer = buffer.slice(8000);
            }
          }
          if (buffer.trim()) yield { id: ref + ':fulltext:' + (++part), title, text: buffer, locator: locator + ' · 全文段 ' + part };
        }
      } catch (error) {
        signal?.throwIfAborted();
        warn?.('Zotero 附件 ' + key + ' 未完整读取：' + (error as Error).message);
      }
    }
  } finally { db.close(); }
}
