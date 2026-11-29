import type { ConnectAttachment } from './connect-attachments.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
export const connectId = /^[a-f0-9]{32}$/;
export const connectSecret = /^[a-f0-9]{64}$/;
export type ConnectAction = 'overview' | 'session' | 'send' | 'follow-up';

export function hex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function unhex(value: string) {
  const bytes = new Uint8Array(value.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(value.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

export function connectRandom(bytes = 16) {
  return hex(crypto.getRandomValues(new Uint8Array(bytes)));
}

export function connectKey(secret: string) {
  if (!connectSecret.test(secret)) throw new Error('Invalid key');
  return crypto.subtle.importKey('raw', unhex(secret), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export type ConnectCipherKey = Awaited<ReturnType<typeof connectKey>>;

export async function connectSessionKey(secret: string, client: string, challenge: string) {
  const key = await crypto.subtle.importKey('raw', unhex(secret), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({
    name: 'HKDF', hash: 'SHA-256', salt: unhex(client + challenge), info: encoder.encode('clab-connect:v1/session'),
  }, key, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export interface ConnectBox {
  iv: string;
  data: string;
}

export async function sealConnect(key: ConnectCipherKey, context: string, payload: unknown): Promise<ConnectBox> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({
    name: 'AES-GCM', iv, additionalData: encoder.encode(context),
  }, key, encoder.encode(JSON.stringify(payload)));
  const bytes = new Uint8Array(data);
  let encoded = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) encoded += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return { iv: hex(iv), data: btoa(encoded) };
}

export async function openConnect(key: ConnectCipherKey, context: string, box: ConnectBox): Promise<unknown> {
  if (!box || !/^[a-f0-9]{24}$/.test(box.iv) || typeof box.data !== 'string' || box.data.length > 330_000) throw new Error('Invalid frame');
  const data = await crypto.subtle.decrypt({
    name: 'AES-GCM', iv: unhex(box.iv), additionalData: encoder.encode(context),
  }, key, Uint8Array.from(atob(box.data), char => char.charCodeAt(0)));
  return JSON.parse(decoder.decode(data));
}

export const connectContext = (host: string, peer: string, identity: string) =>
  `clab-connect:v1:${host}:${peer}:${identity}`;

export interface ConnectFrame {
  type: 'hello' | 'challenge' | 'call' | 'result';
  identity?: string;
  sequence?: number;
  box: ConnectBox;
}

export interface ConnectDeviceKey {
  id: string;
  secret: string;
}

export interface ConnectUserProfile {
  nickname: string;
  avatar: string;
  image?: ConnectAttachment;
}
