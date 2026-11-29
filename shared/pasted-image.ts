export const MAX_PASTED_IMAGE_BYTES = 32 * 1024 * 1024;
export const CHAT_ATTACHMENT_IMAGE_DIRECTORY = 'chat-attachments';
export const LEGACY_PASTED_IMAGE_DIRECTORY = 'clab-paste';
export const CHAT_ATTACHMENT_SEPARATOR = '\n\n[附件]\n';
export const CHAT_ATTACHMENT_ONLY_PROMPT = '请查看以下附件';

export const PASTED_IMAGE_EXTENSIONS = new Map([
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/jpg', 'jpg'],
  ['image/gif', 'gif'],
  ['image/webp', 'webp'],
  ['image/bmp', 'bmp'],
]);

export const CHAT_ATTACHMENT_IMAGE_ROUTE = '/api/chat/attachment-image';

export function attachmentImageDirectory(file: string): string | undefined {
  if (/^[a-f0-9]{32}\.(?:png|jpe?g|gif|webp|bmp)$/.test(file)) return CHAT_ATTACHMENT_IMAGE_DIRECTORY;
  if (/^paste-(?:\d{10,16}-[a-z0-9]{1,6}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.(?:png|jpe?g|gif|webp|bmp)$/.test(file)) {
    return LEGACY_PASTED_IMAGE_DIRECTORY;
  }
}

export function splitChatAttachments(content: string) {
  const marker = content.lastIndexOf(CHAT_ATTACHMENT_SEPARATOR);
  if (marker < 0) return undefined;
  const lines = content.slice(marker + CHAT_ATTACHMENT_SEPARATOR.length).split(/\r?\n/);
  if (lines.some(line => !line.startsWith('- ') || !line.slice(2).trim())) return undefined;

  const files = lines.map(line => {
    const path = line.slice(2);
    const parts = path.split(/[\\/]/).filter(Boolean);
    const name = parts.at(-1) ?? path;
    const directory = attachmentImageDirectory(name);
    const imageUrl = directory && parts.at(-2) === directory ? `${CHAT_ATTACHMENT_IMAGE_ROUTE}/${name}` : undefined;
    return { name, imageUrl };
  });
  const text = content.slice(0, marker);
  return { text: text === CHAT_ATTACHMENT_ONLY_PROMPT ? '' : text, files };
}
