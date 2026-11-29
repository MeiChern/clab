// Two layers of base64 must fit in the existing encrypted WebSocket frame.
export const CONNECT_ATTACHMENT_CHUNK_BYTES = 160 * 1024;
export const CONNECT_ATTACHMENT_MAX_BYTES = 64 * 1024 * 1024;

export interface ConnectAttachment {
  id: string;
  name: string;
  source?: string;
  bytes: number;
  mime: string;
  preview: 'image' | 'audio' | 'video' | 'pdf' | 'text' | 'file';
}
