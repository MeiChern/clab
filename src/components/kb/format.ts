import type { KbScope, NativeKbSource } from './types';

// Historical replies may carry their original group names.
export const NATIVE_SOURCE_LABEL: Record<NativeKbSource | 'onefind' | 'scansci', string> = {
  materials: '本机资料',
  papers: '论文库',
  onefind: '本机资料',
  scansci: '论文库',
};

export const BINDING_KIND_LABEL: Record<string, string> = {
  papers: '论文原文', zotero: 'Zotero', folder: '文档目录', obsidian: 'Obsidian 笔记库',
  notion: 'Notion', endnote: 'EndNote', mendeley: 'Mendeley', citavi: 'Citavi',
  'paper-archive': '已有论文证据库',
};

export const KB_SCOPE_ORDER: KbScope[] = ['session', 'workspace', 'project', 'all'];

export const KB_SCOPE_LABEL: Record<KbScope, string> = {
  session: '本会话',
  workspace: '本工作区',
  project: '本项目',
  all: '全部',
};

export function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

export function formatTime(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`;
}

/** 状态卡一行只有五个格子，时间用短格式，完整值放 title。 */
export function formatShortTime(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(
    date.getMinutes()
  )}`;
}
