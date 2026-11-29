import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { paperExtensions, paperPassageId, readPaperFile, type PaperPassage } from './paper-file.js';
import { normalizePaperTitle } from './paper-title.js';

export { readPaperFile, paperExtensions, type PaperPassage } from './paper-file.js';

type Source = { kind: string; path: string; id: string; label: string };
type Warn = (message: string) => void;

async function* paperFiles(dir: string, warn: Warn, signal?: AbortSignal): AsyncGenerator<string> {
  signal?.throwIfAborted();
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    signal?.throwIfAborted();
    const file = path.join(dir, entry.name);
    if (entry.isDirectory() && !entry.name.startsWith('.')) {
      try { yield* paperFiles(file, warn, signal); }
      catch (error) { signal?.throwIfAborted(); warn(`${file}：${(error as Error).message}`); }
    } else if (entry.isFile() && paperExtensions.has(path.extname(entry.name).toLowerCase())) {
      yield file;
    }
  }
}

async function exists(file: string) {
  try { await stat(file); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function openArchive(file: string): DatabaseSync {
  const db = new DatabaseSync(file, { readOnly: true });
  try { db.exec('PRAGMA temp_store=MEMORY; PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1500'); }
  catch (error) { db.close(); throw error; }
  return db;
}

/** The legacy application registered notebooks in workspace.sqlite. Never crawl
 * unrelated databases or resurrect orphaned notebook files in its collection. */
async function archiveFiles(selected: string, isDirectory: boolean) {
  const leaf = path.basename(selected).toLowerCase();
  if (!isDirectory && leaf !== 'workspace.sqlite') return [selected];
  const base = isDirectory ? selected : path.dirname(selected);
  const collection = leaf === 'evidence.libraries';
  const owner = collection ? path.dirname(base) : base;
  const workspace = await exists(path.join(owner, 'workspace.sqlite')) ? owner
    : path.basename(owner).toLowerCase() === 'html-papers' && await exists(path.join(owner, '..', 'workspace.sqlite'))
      ? path.dirname(owner) : undefined;
  const files = new Set<string>();
  const roots = collection ? [] : [base, path.join(base, 'html-papers')];
  for (const root of roots) {
    const legacy = path.join(root, 'evidence.sqlite');
    if (await exists(legacy)) files.add(legacy);
  }
  let collections = collection ? [base] : roots.map(root => path.join(root, 'evidence.libraries'));
  let registered: string[] | undefined;
  if (workspace) {
    const db = openArchive(path.join(workspace, 'workspace.sqlite'));
    try {
      registered = db.prepare('SELECT notebook_id FROM notebooks').all().map(row =>
        (String(row.notebook_id).replace(/[^\p{L}\p{N}_.-]/gu, '-').replace(/^[.-]+|[.-]+$/g, '').slice(0, 80) || 'library') + '.sqlite');
    } finally { db.close(); }
    const settings = path.join(workspace, '.scansci-notebook.json');
    if (!collection && await exists(settings)) {
      const vectorPath = JSON.parse((await readFile(settings, 'utf8')).replace(/^\uFEFF/u, '')).general?.directories?.vector_index;
      if (typeof vectorPath === 'string' && path.isAbsolute(vectorPath)) collections = [path.join(vectorPath, 'evidence.libraries')];
    }
  }
  for (const dir of collections) {
    if (!await exists(dir)) continue;
    const candidates = registered || (await readdir(dir, { withFileTypes: true })).filter(e => e.isFile() && /\.sqlite$/i.test(e.name)).map(e => e.name);
    for (const name of candidates) {
      const file = path.join(dir, name);
      if (await exists(file)) {
        // A registered notebook may only have an empty placeholder until its
        // first import. Leave real databases (including WAL-backed ones) to SQLite.
        if (registered && (await stat(file)).size === 0 && !await exists(file + '-wal')) continue;
        files.add(file);
      }
    }
  }
  return [...files].sort();
}

function columns(db: DatabaseSync, table: string) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => String(row.name)));
}

async function* archiveSpans(file: string, signal?: AbortSignal): AsyncGenerator<PaperPassage> {
  const db = openArchive(file);
  try {
    const legacy = columns(db, 'evidence_spans');
    const scansci = legacy.has('evidence_id') && legacy.has('text');
    const spans = scansci ? legacy : columns(db, 'paper_span');
    const docTable = scansci ? 'source_documents' : 'paper';
    const spanTable = scansci ? 'evidence_spans' : 'paper_span';
    const docKey = scansci ? 'doc_id' : 'paper_id';
    const spanKey = scansci ? 'evidence_id' : 'span_id';
    if (!spans.has(spanKey) || !spans.has('text')) throw new Error('没有可识别的论文证据表');
    const docs = columns(db, docTable);
    const join = spans.has(docKey) && docs.has(docKey);
    // Only the fixed identifiers above and below enter SQL. Optional columns differ across releases.
    const field = (...names: string[]) => {
      const terms = names.flatMap(name => [
        ...(spans.has(name) ? [`NULLIF(s.${name},'')`] : []),
        ...(join && docs.has(name) ? [`NULLIF(d.${name},'')`] : []),
      ]);
      return terms.length ? `coalesce(${terms.join(',')},'')` : "''";
    };
    const stmt = db.prepare(`SELECT s.${spanKey} AS id, s.text,
      ${field('title')} AS title, ${field(docKey)} AS doc,
      ${field('source_url', 'source_path', 'html_path', 'doi')} AS origin,
      ${field('evidence_html_path', 'html_path')} AS html,
      ${field('html_anchor', 'anchor')} AS anchor, ${field('section_path', 'section')} AS section,
      ${field('source_locator')} AS locator, ${field('sentence_index')} AS sentence
      FROM ${spanTable} s ${join ? `LEFT JOIN ${docTable} d ON d.${docKey}=s.${docKey}` : ''}`);
    let count = 0;
    for (const row of stmt.iterate()) {
      signal?.throwIfAborted();
      const text = String(row.text ?? '').trim();
      if (!text || !row.id) continue;
      const origin = String(row.origin || file);
      const htmlAnchor = row.anchor && (String(row.html || origin) + '#' + String(row.anchor).replace(/^#/u, ''));
      const locator = [...new Set([origin, htmlAnchor, row.section, row.locator,
        row.sentence !== '' && `句 ${row.sentence}`, row.id].filter(Boolean).map(String))].join(' · ');
      yield {
        id: paperPassageId(file, String(row.id)),
        title: normalizePaperTitle(String(row.title), origin, String(row.doc || row.id)),
        text, locator,
      };
      if (++count % 128 === 0) await yieldToEventLoop();
    }
  } finally { db.close(); }
}

export async function* readPaperSource(source: Source, signal?: AbortSignal, onWarning?: Warn): AsyncGenerator<PaperPassage> {
  signal?.throwIfAborted();
  if (source.kind !== 'paper-archive' && source.kind !== 'papers') throw new Error('未知论文来源类型');
  if (!path.isAbsolute(source.path)) throw new Error('请选择论文文件或目录的绝对路径');
  const selected = path.normalize(source.path);
  const info = await stat(selected);
  if (!info.isDirectory() && !info.isFile()) throw new Error('请选择普通文件或目录');
  const archive = source.kind === 'paper-archive';
  let firstError = '', completed = 0;
  const warn = (message: string) => { firstError ||= message; onWarning?.(message); };
  const files = archive ? await archiveFiles(selected, info.isDirectory())
    : info.isDirectory() ? paperFiles(selected, warn, signal) : [selected];
  for await (const file of files) {
    signal?.throwIfAborted();
    try {
      yield* (archive ? archiveSpans(file, signal) : readPaperFile(file, signal));
      completed++;
    } catch (error) {
      signal?.throwIfAborted();
      // A failed SQLite scan may have already emitted rows from this archive.
      // Abort the draft so a partial notebook cannot replace a good snapshot.
      if (archive && (error as NodeJS.ErrnoException).code === 'ERR_SQLITE_ERROR') throw error;
      warn(`${file}：${(error as Error).message}`);
    }
  }
  if (!completed) throw new Error(firstError || (archive ? '没有找到可迁移的论文证据库' : '没有找到可读取的 PDF、HTML、Markdown 或文本论文'));
}
