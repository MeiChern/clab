/**
 * A2A 协作节点配置。
 *
 * 两台安装 Clab 的机器通过 A2A v1.0 互相派任务：
 *   · 每台机器可以启动一个 A2A server（默认只绑 127.0.0.1，需手动改 host）；
 *   · 对端用 Bearer pair-token 访问；
 *   · 生产上建议 host 填 Tailscale IP，不要直接暴露公网。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { dataDirPath } from '../paths.js';

export interface A2APeerSkill {
  id: string;
  name: string;
  description?: string;
  tags: string[];
}

/** 对端 Agent Card 的本地缓存（只保留展示需要的字段）。 */
export interface A2APeerCard {
  name: string;
  description?: string;
  version?: string;
  skills: A2APeerSkill[];
}

export interface A2APeer {
  id: string;
  name: string;
  /** 对端 base URL，不带 /a2a */
  url: string;
  /** 访问对端用的 Bearer token；空字符串 = 无鉴权 */
  token: string;
  card: A2APeerCard | null;
  lastProbeAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface A2AConfig {
  enabled: boolean;
  host: string;
  port: number;
  /** 对外可访问的 base URL；留空时按 host/port 推导（0.0.0.0 会退回 127.0.0.1） */
  publicUrl: string;
  /** 对端访问本节点使用的 Bearer token */
  token: string;
  /** 允许远程调用的 Agent id；空数组 = 不限制 */
  allowAgents: string[];
  /** 本机保存的协作对端；令牌与节点配置同文件，权限 0600 */
  peers: A2APeer[];
}

const FILE = 'a2a.json';

function defaults(): A2AConfig {
  return {
    enabled: false,
    host: '127.0.0.1',
    port: 43110,
    publicUrl: '',
    token: crypto.randomBytes(24).toString('base64url'),
    allowAgents: [],
    peers: [],
  };
}

/** 统一对端地址：允许 host:port，去掉末尾 /a2a 或 Agent Card 路径。 */
export function normalizeA2APeerUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let url = raw.trim();
  if (!url) return '';
  if (!/^https?:\/\//i.test(url)) url = `http://${url}`;
  url = url
    .replace(/\/+$/, '')
    .replace(/\/\.well-known\/agent-card\.json$/i, '')
    .replace(/\/a2a$/i, '');
  return url.replace(/\/+$/, '');
}

function normalizePeerCard(raw: unknown): A2APeerCard | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : '';
  if (!name) return null;
  const skills = Array.isArray(rec.skills)
    ? rec.skills
        .map((item): A2APeerSkill | null => {
          if (!item || typeof item !== 'object') return null;
          const s = item as Record<string, unknown>;
          const id = typeof s.id === 'string' ? s.id.trim() : '';
          const skillName = typeof s.name === 'string' ? s.name.trim() : '';
          if (!id && !skillName) return null;
          return {
            id,
            name: skillName || id,
            description: typeof s.description === 'string' ? s.description : undefined,
            tags: Array.isArray(s.tags)
              ? s.tags.filter((t): t is string => typeof t === 'string' && !!t.trim())
              : [],
          };
        })
        .filter((s): s is A2APeerSkill => !!s)
        .slice(0, 24)
    : [];
  return {
    name,
    description: typeof rec.description === 'string' ? rec.description : undefined,
    version: typeof rec.version === 'string' ? rec.version : undefined,
    skills,
  };
}

function normalizePeers(raw: unknown): A2APeer[] {
  if (!Array.isArray(raw)) return [];
  const out: A2APeer[] = [];
  const seenUrls = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const url = normalizeA2APeerUrl(rec.url);
    if (!url || seenUrls.has(url.toLowerCase())) continue;
    seenUrls.add(url.toLowerCase());
    const now = new Date().toISOString();
    const name =
      typeof rec.name === 'string' && rec.name.trim()
        ? rec.name.trim()
        : hostnameOf(url);
    out.push({
      id:
        typeof rec.id === 'string' && /^[a-zA-Z0-9_-]{8,64}$/.test(rec.id)
          ? rec.id
          : crypto.randomUUID(),
      name,
      url,
      token: typeof rec.token === 'string' ? rec.token.trim() : '',
      card: normalizePeerCard(rec.card),
      lastProbeAt: typeof rec.lastProbeAt === 'string' ? rec.lastProbeAt : null,
      lastError: typeof rec.lastError === 'string' ? rec.lastError : null,
      createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : now,
      updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : now,
    });
  }
  return out;
}

function publicPeer(peer: A2APeer): Omit<A2APeer, 'token'> & { hasToken: boolean } {
  const { token, ...rest } = peer;
  return { ...rest, hasToken: !!token };
}

function configPath(): string {
  return path.join(dataDirPath, FILE);
}

let cache: A2AConfig | null = null;

function normalize(raw: unknown): A2AConfig {
  const base = defaults();
  const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const port = Number(rec.port);
  return {
    enabled: rec.enabled === true,
    host:
      typeof rec.host === 'string' && rec.host.trim() ? rec.host.trim() : base.host,
    port: Number.isFinite(port) && port > 0 && port < 65536 ? Math.floor(port) : base.port,
    publicUrl: typeof rec.publicUrl === 'string' ? rec.publicUrl.trim().replace(/\/+$/, '') : '',
    token:
      typeof rec.token === 'string' && rec.token.trim().length >= 16
        ? rec.token.trim()
        : base.token,
    allowAgents: Array.isArray(rec.allowAgents)
      ? rec.allowAgents.filter((v): v is string => typeof v === 'string' && !!v.trim())
      : [],
    peers: normalizePeers(rec.peers),
  };
}

export function getA2AConfig(): A2AConfig {
  if (cache) return cache;
  try {
    cache = normalize(JSON.parse(fs.readFileSync(configPath(), 'utf8')));
  } catch {
    cache = normalize({});
  }
  return cache;
}

export function saveA2AConfig(patch: Partial<A2AConfig>): A2AConfig {
  const current = getA2AConfig();
  const next = normalize({ ...current, ...patch });
  fs.mkdirSync(dataDirPath, { recursive: true });
  const tmp = `${configPath()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, configPath());
  try {
    fs.chmodSync(configPath(), 0o600);
  } catch {
    /* Windows 语义有限 */
  }
  cache = next;
  return next;
}

export function rotateA2AToken(): A2AConfig {
  return saveA2AConfig({ token: crypto.randomBytes(24).toString('base64url') });
}

export interface A2APeerInput {
  /** 更新时必填；新增时省略 */
  id?: string;
  name?: string;
  url: string;
  /**
   * 更新时：undefined = 不动已保存的 token；空字符串 = 清空（对端无鉴权）。
   * 新增时：空字符串 = 无鉴权。
   */
  token?: string;
}

export type A2APeerPublic = Omit<A2APeer, 'token'> & { hasToken: boolean };

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname || url;
  } catch {
    return url;
  }
}

export function listA2APeers(): A2APeerPublic[] {
  return getA2AConfig().peers.map(publicPeer);
}

export function getA2APeer(id: string): A2APeer | undefined {
  return getA2AConfig().peers.find(p => p.id === id);
}

export function getA2APeerPublic(id: string): A2APeerPublic | undefined {
  const peer = getA2APeer(id);
  return peer ? publicPeer(peer) : undefined;
}

export function saveA2APeer(input: A2APeerInput): A2APeerPublic {
  const url = normalizeA2APeerUrl(input.url);
  if (!url) throw new Error('对端地址不能为空');
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('对端地址不是合法的 http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('对端地址必须是 http(s) URL');
  }

  const config = getA2AConfig();
  const peers = [...config.peers];
  const byId = input.id ? peers.findIndex(p => p.id === input.id) : -1;
  const byUrl = peers.findIndex(p => p.url.toLowerCase() === url.toLowerCase());
  const index = byId >= 0 ? byId : byUrl;
  if (byId >= 0 && byUrl >= 0 && byId !== byUrl) {
    throw new Error('这个地址已经被另一个对端使用');
  }

  const now = new Date().toISOString();
  if (index >= 0) {
    const prev = peers[index];
    peers[index] = {
      ...prev,
      name:
        input.name && input.name.trim()
          ? input.name.trim()
          : prev.name || hostnameOf(url),
      url,
      token:
        input.token === undefined
          ? prev.token
          : input.token.trim(),
      updatedAt: now,
    };
    saveA2AConfig({ peers });
    return publicPeer(peers[index]);
  }

  const created: A2APeer = {
    id: crypto.randomUUID(),
    name:
      input.name && input.name.trim()
        ? input.name.trim()
        : hostnameOf(url),
    url,
    token: typeof input.token === 'string' ? input.token.trim() : '',
    card: null,
    lastProbeAt: null,
    lastError: null,
    createdAt: now,
    updatedAt: now,
  };
  peers.push(created);
  saveA2AConfig({ peers });
  return publicPeer(created);
}

export function deleteA2APeer(id: string): boolean {
  const config = getA2AConfig();
  const next = config.peers.filter(p => p.id !== id);
  if (next.length === config.peers.length) return false;
  saveA2AConfig({ peers: next });
  return true;
}

export function recordA2APeerCard(
  id: string,
  card: A2APeerCard | null,
  error: string | null
): A2APeerPublic | undefined {
  const config = getA2AConfig();
  const index = config.peers.findIndex(p => p.id === id);
  if (index < 0) return undefined;
  const peers = [...config.peers];
  peers[index] = {
    ...peers[index],
    card: card ?? peers[index].card,
    lastProbeAt: new Date().toISOString(),
    lastError: error,
    updatedAt: new Date().toISOString(),
  };
  saveA2AConfig({ peers });
  return publicPeer(peers[index]);
}

/** 本节点对外的 base URL（不带 /a2a）。 */
export function a2aBaseUrl(config = getA2AConfig()): string {
  if (config.publicUrl) return config.publicUrl;
  const host = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
  return `http://${host}:${config.port}`;
}

/** 卡片的 endpoint URL：A2A JSON-RPC 入口。 */
export function a2aEndpointUrl(config = getA2AConfig()): string {
  return `${a2aBaseUrl(config)}/a2a`;
}

export function a2aNodeName(): string {
  return os.hostname();
}
