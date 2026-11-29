import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';

export interface ConnectedSource { kind: string; path: string; id: string; label: string }
export interface SourceRecord { id: string; title: string; text: string; locator: string }
export type SourceWarning = (message: string) => void;
export type SqlRow = Record<string, SQLOutputValue>;

export function openSourceDb(file: string): DatabaseSync {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA busy_timeout=1500');
    return db;
  } catch (error) { db.close(); throw error; }
}

export function columns(db: DatabaseSync, table: string): string[] {
  return db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(row => String(row.name));
}

export function sqlName(value: string): string { return '"' + value.replaceAll('"', '""') + '"'; }
export function stringValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
}

export function plainText(value: unknown): string {
  const text = stringValue(value);
  if (!text.includes('<') && !text.includes('&')) return text;
  return text.replace(/<(?:br\s*\/?|\/p|\/div|\/li)>/gi, '\n').replace(/<[^>]{1,1000}>/g, '')
    .replace(/&(nbsp|amp|lt|gt|quot|apos|#39);/g, (_, key: string) => ({
      nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'",
    }[key] || '')).trim();
}

// The owner of each source prepends its source ID. Readers keep record keys
// deterministic and bounded even when one source contains millions of rows.
export function* splitRecord(record: SourceRecord): Generator<SourceRecord> {
  const text = record.text.trim();
  if (!text) return;
  const blockSize = 8000;
  if (text.length <= blockSize) { yield { ...record, text }; return; }
  for (let pos = 0; pos < text.length; pos += blockSize) {
    const section = Math.floor(pos / blockSize) + 1;
    yield { ...record, id: record.id + ':part:' + section, text: text.slice(pos, pos + blockSize),
      locator: record.locator + ' · 段 ' + section };
  }
}
