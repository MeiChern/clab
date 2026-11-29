import { chatLocalFile } from './chat-media.js';

export const CHAT_IMAGE_PATH = '/api/chat/image';

export const MARKDOWN_IMAGE_LINE = /^[ \t]{0,3}!\[([^\]\r\n]*)\]\(\s*(?:<([^>\r\n]+)>|([^\s()<>]+))(?:\s+"[^"\r\n]*")?\s*\)[ \t\r]*$/;

export function chatImageFile(source: string): string | undefined {
  const file = chatLocalFile(source);
  if (file && /\.(?:png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i.test(file)) return file;
}

/** Recognize local Markdown links and image embeds while skipping inline code. */
export function localImageReferences(line: string) {
  if (/^(?: {4}|\t)/.test(line)) return [];
  const references: { source: string; alt: string; from: number; to: number }[] = [];
  const links = /(`+)(.*?)\1|(?<!\\)!?\[([^\]\r\n]*)\]\(\s*(?:<([^>\r\n]+)>|([^\s()<>]+))(?:\s+["'][^"'\r\n]*["'])?\s*\)/g;
  for (const match of line.matchAll(links)) {
    const source = match[4] ?? match[5];
    const file = source && chatImageFile(source);
    if (source && file) references.push({
      source, alt: match[3].trim() || file.split('/').at(-1) || '', from: match.index, to: match.index + match[0].length,
    });
  }
  return references;
}

export function codexImageTags() {
  return /<image\b[^>]*\bpath="([^"\r\n]+)"[^>]*>[ \t\r\n]*<\/image>/gi;
}
