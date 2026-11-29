import { createHash } from 'node:crypto';
import { statSync, type Stats } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { marked } from 'marked';
import { chatLocalFile } from '../shared/chat-media.js';
import { chatVideoMime } from '../shared/chat-video.js';
import { codexImageTags } from '../shared/markdown-image.js';
import {
  CONNECT_ATTACHMENT_CHUNK_BYTES, CONNECT_ATTACHMENT_MAX_BYTES, type ConnectAttachment,
} from '../shared/connect-attachments.js';
import {
  attachmentImageDirectory, CHAT_ATTACHMENT_SEPARATOR, LEGACY_PASTED_IMAGE_DIRECTORY, splitChatAttachments,
} from '../shared/pasted-image.js';
import type { Block, BlockImage } from '../shared/blocks.js';
import type { DbMessage, DbSession } from './db.js';
import { imageMimeOf, resolveInside } from './fs.js';
import { isSafeImageFile } from './image-store.js';
import { resolveMessageImage } from './library/images.js';
import { avatarFileOfUrl } from './avatar-file.js';
import { MAX_AVATAR_BYTES } from './avatar-store.js';

const audioTypes = new Map([
  ['.mp3', 'audio/mpeg'], ['.m4a', 'audio/mp4'], ['.aac', 'audio/aac'],
  ['.wav', 'audio/wav'], ['.ogg', 'audio/ogg'], ['.oga', 'audio/ogg'], ['.opus', 'audio/ogg'], ['.flac', 'audio/flac'],
]);
const textTypes = /\.(?:txt|md|log|csv|tsv|json|jsonl|xml|ya?ml|srt|vtt)$/i;
const downloadTypes = /\.(?:docx?|xlsx?|pptx?|od[stp]|rtf|zip|gz|tar|7z|parquet|epub|mov|mkv|avi|webm)$/i;
const MAX_FILES_PER_MESSAGE = 8;

type ResolvedAttachment = { info: ConnectAttachment; abs: string };

function storedArray<T>(column: string | null | undefined): T[] {
  try {
    const value: unknown = JSON.parse(column ?? 'null');
    return Array.isArray(value) ? value : [];
  } catch { return []; }
}

function fileId(abs: string, stat: Stats) {
  return createHash('sha256').update(JSON.stringify([abs, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]))
    .digest('hex').slice(0, 32);
}

function describeFile(file: string): Pick<ConnectAttachment, 'preview' | 'mime'> | undefined {
  const image = imageMimeOf(file);
  if (image) return { preview: 'image', mime: image };
  const video = chatVideoMime(file);
  if (video) return { preview: 'video', mime: video };
  const audio = audioTypes.get(path.extname(file).toLowerCase());
  if (audio) return { preview: 'audio', mime: audio };
  if (/\.pdf$/i.test(file)) return { preview: 'pdf', mime: 'application/pdf' };
  if (textTypes.test(file)) return { preview: 'text', mime: 'text/plain' };
  if (downloadTypes.test(file)) return { preview: 'file', mime: 'application/octet-stream' };
}

function workspaceFile(cwd: string | null | undefined, file: string) {
  if (!cwd || !path.isAbsolute(cwd) || /^[\\/]{2}/.test(cwd)) return;
  if (/^[A-Za-z]:\//.test(file) && !path.isAbsolute(file)) return;
  const relative = path.isAbsolute(file) ? path.relative(cwd, file) : path.normalize(file);
  if (relative.split(path.sep).some(part => part.startsWith('.'))) return;
  const result = resolveInside(cwd, relative);
  if (!('error' in result) && !path.relative(result.rootReal, result.abs).split(path.sep).some(part => part.startsWith('.'))) {
    return result.abs;
  }
}

function resolvedAttachment(abs: string, name: string, source?: string): ResolvedAttachment | undefined {
  const type = describeFile(abs);
  if (!type) return;
  try {
    const stat = statSync(abs);
    if (stat.isFile()) return { abs, info: { ...type, id: fileId(abs, stat), name: name.slice(0, 120), bytes: stat.size, source } };
  } catch { /* A message can outlive the file it links to. */ }
}

export function connectProfileAvatar(dataDirectory: string, url: string) {
  const name = avatarFileOfUrl(url);
  if (!name) return;
  const abs = workspaceFile(path.join(dataDirectory, 'avatars'), name);
  const file = abs && resolvedAttachment(abs, name);
  if (file && file.info.preview === 'image' && file.info.bytes > 0 && file.info.bytes <= MAX_AVATAR_BYTES) return file;
}

export function connectMessageAttachments(message: DbMessage, session: DbSession, dataDirectory: string) {
  const { content } = message;
  const files: ResolvedAttachment[] = [];
  const add = (name: string, abs?: string, source?: string) => {
    if (!abs) return;
    const existing = files.find(file => file.abs === abs);
    if (existing) {
      existing.info.source ??= source;
      return;
    }
    if (files.length >= MAX_FILES_PER_MESSAGE) return;
    const file = resolvedAttachment(abs, name, source);
    if (file) files.push(file);
  };
  const addGenerated = (raw: unknown) => {
    if (typeof raw !== 'string' || !raw.startsWith('/api/images/')) return;
    const name = raw.slice('/api/images/'.length);
    if (!isSafeImageFile(name)) return;
    add(name, workspaceFile(path.join(dataDirectory, 'images'), name));
  };
  const codex = (message.author_agent_id ?? session.agent_id) === 'codex';
  const addReference = (source: unknown, artifact = false, markdown = false) => {
    if (typeof source !== 'string' || source.length > 1024) return;
    if (files.length >= MAX_FILES_PER_MESSAGE && files.every(file => file.info.source)) return;
    const file = chatLocalFile(source);
    if (!file || !describeFile(file)) return;
    const name = path.basename(file);
    const local = workspaceFile(session.cwd, file);
    const image = !local && imageMimeOf(file) && resolveMessageImage(null, codex, message, source, artifact);
    add(name, local ?? (image ? image.abs : undefined), markdown ? source : undefined);
  };

  for (const image of storedArray<BlockImage>(message.images)) addGenerated(image?.url);
  if (message.role === 'assistant') {
    for (const block of storedArray<Block>(message.blocks)) {
      if (block?.type === 'artifact') addReference(block.uri, true);
      if (block?.type === 'image') addGenerated(block.image?.url);
    }
  }
  if (message.role === 'user' && splitChatAttachments(message.content)) {
    const footer = message.content.slice(message.content.lastIndexOf(CHAT_ATTACHMENT_SEPARATOR) + CHAT_ATTACHMENT_SEPARATOR.length);
    for (const line of footer.split(/\r?\n/)) {
      const file = chatLocalFile(line.slice(2));
      if (!file) continue;
      const name = path.basename(file);
      const directory = attachmentImageDirectory(name);
      if (directory && path.basename(path.dirname(file)) === directory) {
        const root = directory === LEGACY_PASTED_IMAGE_DIRECTORY ? tmpdir() : dataDirectory;
        add(name, workspaceFile(path.join(root, directory), name));
      } else {
        addReference(line.slice(2));
      }
    }
  }
  if (message.role === 'user' && codex) {
    for (const tag of content.matchAll(codexImageTags())) addReference(tag[1]);
  }
  if (content.includes('[')) {
    marked.walkTokens(marked.lexer(content), token => {
      if (token.type === 'link' || token.type === 'image') addReference(token.href, false, true);
    });
  }
  return files;
}

export async function readConnectAttachment(file: ResolvedAttachment, offset: number) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= file.info.bytes ||
      file.info.bytes > CONNECT_ATTACHMENT_MAX_BYTES) throw new Error('文件大小或读取位置无效。');
  const handle = await open(file.abs, 'r').catch(() => undefined);
  if (!handle) throw new Error('原主机上的文件已不可用。');
  try {
    const unchanged = async () => fileId(file.abs, await handle.stat()) === file.info.id;
    if (!await unchanged()) throw new Error('文件已改变，请重新打开。');
    const bytes = Buffer.alloc(Math.min(CONNECT_ATTACHMENT_CHUNK_BYTES, file.info.bytes - offset));
    let read = 0;
    while (read < bytes.length) {
      const { bytesRead } = await handle.read(bytes, read, bytes.length - read, offset + read);
      if (!bytesRead) throw new Error('文件已改变，请重新打开。');
      read += bytesRead;
    }
    if (!await unchanged()) throw new Error('文件已改变，请重新打开。');
    return { data: bytes.toString('base64') };
  } finally {
    await handle.close();
  }
}
