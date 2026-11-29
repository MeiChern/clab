import { opendir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { resolveInside } from '../fs.js';
import { readOfficePreview } from '../office-preview.js';
import { paperExtensions, readPaperFile } from './paper-file.js';
import { splitRecord, type SourceRecord, type SourceWarning } from './source-utils.js';

const office = new Set(['.docx','.xlsx','.pptx']);
const legacyOffice = new Set(['.doc','.xls','.ppt']);
const skipped = new Set(['node_modules','__pycache__','$RECYCLE.BIN','System Volume Information']);

export async function* readSourceFolder(root: string, obsidian: boolean, signal?: AbortSignal, warn?: SourceWarning): AsyncGenerator<SourceRecord> {
  const base = await realpath(root);
  async function* walk(dir: string): AsyncGenerator<SourceRecord> {
    const entries = await opendir(dir);
    for await (const entry of entries) {
      signal?.throwIfAborted();
      if (entry.name.startsWith('.') || skipped.has(entry.name) || entry.isSymbolicLink()) continue;
      const relative = path.relative(base, path.join(dir, entry.name)).split(path.sep).join('/');
      const resolved = resolveInside(base, relative);
      if ('error' in resolved) {
        if (resolved.error === 'escape') continue;
        throw new Error('资料文件在读取时发生变化：' + relative);
      }
      const file = resolved.abs;
      if (entry.isDirectory()) {
        try { yield* walk(file); }
        catch (error) {
          signal?.throwIfAborted();
          // An unreadable subtree cannot be safely considered a deleted subtree.
          throw new Error('无法完整读取已连接目录 ' + file, { cause: error });
        }
        continue;
      }
      const ext = path.extname(file).toLowerCase();
      if (!entry.isFile() || (obsidian && ext !== '.md' && ext !== '.markdown')) continue;
      if (!paperExtensions.has(ext) && !office.has(ext) && !legacyOffice.has(ext)) continue;
      try {
        if (paperExtensions.has(ext)) {
          yield* readPaperFile(file, signal);
          continue;
        }
        if (legacyOffice.has(ext)) throw new Error('旧版 Office 二进制文档仅索引文件名');
        const preview = await readOfficePreview(base, relative);
        if (!preview || !('kind' in preview) || preview.kind !== 'office') throw new Error('超出 Office 读取限制或文档不可解析');
        for (const [index, section] of preview.office.sections.entries()) {
          const text = [...(section.lines || []), ...(section.rows || []).map(cells => cells.join('\t'))].join('\n');
          yield* splitRecord({ id: relative + ':section:' + (index + 1), title: entry.name, text,
            locator: file + ' · ' + section.title });
        }
        if (preview.office.limited) warn?.(relative + ' 超出 Office 预览上限，已收录可读取的正文');
      } catch (error) {
        signal?.throwIfAborted();
        warn?.(relative + '：' + (error as Error).message);
        yield { id: relative + ':file', title: entry.name, text: entry.name, locator: file };
      }
    }
  }
  yield* walk(base);
}
