import { setImmediate as pause } from 'node:timers/promises';
import { columns, openSourceDb, splitRecord, stringValue, type SourceRecord, type SqlRow } from './source-utils.js';

// Notion's desktop cache can contain revoked or trashed blocks as well as
// multiple accounts' copies of the same block. Walk parents within the account.
const readableRoles = new Set(['reader','editor','read_and_write','read_only','read_and_comment','comment_only','commenter','owner','full_access','read']);
const visible = (row: SqlRow) => row.alive !== 0 && !row.archived_time && !row.moved_to_trash_time && !row.deleted_from_trash_time &&
  (!Object.hasOwn(row, 'meta_role') || readableRoles.has(stringValue(row.meta_role)));

function properties(raw: unknown): { title: string; text: string } {
  try {
    const source = JSON.parse(stringValue(raw));
    if (!source || typeof source !== 'object') return { title: '', text: '' };
    const strings = Object.entries(source).flatMap(([key, value]) => {
      if (!Array.isArray(value)) return [];
      const text = value.map(run => Array.isArray(run) ? stringValue(run[0]) : '').join('').trim();
      return text ? [{ key, text }] : [];
    });
    return { title: strings.find(row => row.key === 'title')?.text || '', text: strings.map(row => row.text).join('\n') };
  } catch { return { title: '', text: '' }; }
}

export async function* readNotion(file: string, signal?: AbortSignal): AsyncGenerator<SourceRecord> {
  const db = openSourceDb(file);
  try {
    const fields = columns(db, 'block');
    if (!['id','properties','parent_id','parent_table','type'].every(name => fields.includes(name))) {
      throw new Error('不支持这个版本的 Notion 缓存，缺少 block 内容字段');
    }
    const selected = ['id','type','parent_id','parent_table','properties','alive','meta_role','meta_user_id','archived_time',
      'moved_to_trash_time','deleted_from_trash_time'].filter(name => fields.includes(name)).join(',');
    const accounts = fields.includes('meta_user_id');
    const byId = db.prepare('SELECT ' + selected + ' FROM block WHERE id=?' + (accounts ? ' AND meta_user_id IS ?' : ''));
    const collections = columns(db, 'collection');
    const collectionById = collections.includes('id') ? db.prepare('SELECT ' + collections.filter(name =>
      ['id','meta_role','alive','archived_time','moved_to_trash_time','deleted_from_trash_time'].includes(name)).join(',') +
      ' FROM collection WHERE id=?' + (collections.includes('meta_user_id') ? ' AND meta_user_id IS ?' : '')) : null;
    type Page = { id: string; title: string };
    const cache = new Map<string, Page | null>();
    function page(row: SqlRow, seen: Set<string>): Page | null {
      const key = String(row.meta_user_id ?? '') + '/' + row.id;
      if (cache.has(key)) return cache.get(key)!;
      if (!visible(row) || seen.has(key) || seen.size >= 128) return null;
      seen.add(key);
      let parent: Page | null = { id: String(row.id), title: '' };
      if (row.parent_table === 'block') {
        const p = byId.get(row.parent_id, ...(accounts ? [row.meta_user_id] : []));
        parent = p ? page(p, seen) : null;
      } else if (row.parent_table === 'collection' && collectionById) {
        const p = collectionById.get(row.parent_id, ...(collections.includes('meta_user_id') ? [row.meta_user_id] : []));
        if (!p || !visible(p)) parent = null;
      }
      const result = parent && (row.type === 'page' || row.type === 'collection_view_page')
        ? { id: String(row.id), title: properties(row.properties).title } : parent;
      if (cache.size > 2048) cache.clear();
      cache.set(key, result);
      return result;
    }
    let count = 0;
    for (const row of db.prepare('SELECT ' + selected + ' FROM block WHERE properties IS NOT NULL').iterate()) {
      signal?.throwIfAborted();
      if (++count % 128 === 0) await pause();
      const p = page(row, new Set());
      if (!p) continue;
      const content = properties(row.properties);
      const block = String(row.id).replaceAll('-', '');
      const locator = 'https://www.notion.so/' + p.id.replaceAll('-', '') + (p.id === row.id ? '' : '#' + block);
      yield* splitRecord({ id: 'block:' + String(row.meta_user_id ?? '') + ':' + row.id,
        title: p.title || content.title.slice(0, 130) || 'Notion', text: content.text, locator });
    }
  } finally { db.close(); }
}
