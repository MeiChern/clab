export const CHAT_VIDEO_PATH = '/api/chat/video';

export function chatVideoMime(path: string): string | undefined {
  if (/\.(?:mp4|m4v)$/i.test(path)) return 'video/mp4';
  if (/\.webm$/i.test(path)) return 'video/webm';
  if (/\.ogv$/i.test(path)) return 'video/ogg';
}

export function chatVideoFile(source: string): string | undefined {
  const file = source.length <= 2048 ? chatLocalFile(source) : undefined;
  if (file && chatVideoMime(file)) return file;
}

/** A file link can be the entire line or follow a short deliverable label in a list. */
export function chatVideoLink(line: string): { source: string; label: string; note?: string } | undefined {
  const match = /^[ \t]{0,3}(?:(?:[-+*]|\d{1,3}[.)])[ \t]+)?(?:\*\*[^*\r\n]{1,100}\*\*[ \t]*[:：]?[ \t]*)?!?\[([^\]\r\n]*)\]\(\s*(?:<([^>\r\n]+)>|([^\s()<>]+))(?:\s+["'][^"']*["'])?\s*\)(?:[ \t]*(?:（([^）\r\n]{1,120})）|\(([^()\r\n]{1,120})\)))?[ \t\r]*$/.exec(line);
  if (!match) return;
  const [, label, bracketed, bare, noteZh, noteEn] = match;
  const source = bracketed ?? bare;
  const file = chatVideoFile(source);
  if (file) return { source, label: label.trim() || file.split('/').at(-1) || '', note: (noteZh ?? noteEn)?.trim() };
}
import { chatLocalFile } from './chat-media.js';

