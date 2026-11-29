import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { dirname, isAbsolute, join } from 'node:path';
import express, { type Express, type Request, type Response } from 'express';
import { validate as isUuid } from 'uuid';
import { CLAB_TOKEN_HEADER } from '../shared/harness-protocol.js';
import { REMOTE_CHAT_LOCAL_ORIGIN, REMOTE_CHAT_PORT, type RemoteChatDevice, type RemoteChatStatus, type RemoteWorkspaceGrant } from '../shared/remote-chat.js';
import type { DbSession } from './db.js';
import { dataDirPath } from './paths.js';
import { registerRemoteWorkspace } from './remote-workspace.js';
import { connectClabRelay, relayConfig } from './remote-relay.js';
import { isLanAddress, lanCertificate, lanInterfaces, lanNetwork } from './remote-lan.js';

const PAIR_LIFETIME = 10 * 60_000;
const DEVICE_LIFETIME = 30 * 24 * 60 * 60_000;
const DEVICE_LIMIT = 12;
const CONFIG_PATH = join(dataDirPath, 'remote-chat.json');
const SESSION_PATH = /^\/api\/sessions(?:\/[\w-]{1,120})?$/;
const TURN_USAGE_PATH = /^\/api\/sessions\/[\w-]{1,120}\/turn-records\/usage$/;
const PAGE_PATH = /^\/remote(?:\/chat\/[\w-]{1,120})?$/;
const READ_PATH = /^\/api\/(?:agents|user-profile|runs\/active|runs\/[\w-]{1,120}\/stream|(?:avatars|images|chat\/attachment-image)\/[\w.-]+|verify\/results)$/;
const WRITE_PATH = /^\/api\/(?:permission-response|runs\/[\w-]{1,120}\/stop)$/;
const HOSTED_TASK_ACTION = /^\/api\/tasks\/[\w-]{1,120}\/(?:run|runs\/[\w-]{1,120}\/accept)$/;
const HOSTED_SESSION_ACTION = /^\/api\/sessions\/([\w-]{1,120})(\/archive)?$/;
const RESEARCH_PATH = /^\/api\/research\/[\w-]{1,120}$/;
const ASSIGNMENT_PATH = /^\/api\/research\/[\w-]{1,120}\/assignments$/;
const ASSIGNMENT_DECISION_PATH = /^\/api\/research\/[\w-]{1,120}\/assignments\/[\w-]{1,120}\/(?:accept|dismiss)$/;
const RESEARCH_ACTION_PATH = /^\/api\/research\/[\w-]{1,120}\/(?:follow-up|resume|stop|task\/[\w-]{1,120}\/(?:continue|evidence|decision\/[\w-]{1,120}))$/;
const BOOK_DECISION_PATH = /^\/api\/research\/[\w-]{1,120}\/book\/[\w-]{1,120}\/decision\/[\w-]{1,120}$/;
const RESEARCH_ITEM_PATH = /^\/api\/research\/[\w-]{1,120}\/queue\/[\w-]{1,120}$/;
const TEAM_READ_PATH = /^\/api\/research\/[\w-]{1,120}\/team(?:\/batches\/[\w-]{1,120})?$/;
const TEAM_WRITE_PATH = /^\/api\/research\/[\w-]{1,120}\/team\/(?:draft|reset|batches(?:\/[\w-]{1,120}\/(?:stop|assess|learn|publish))?|versions\/(?:[1-9]\d*\/apply|rollback))$/;

type Device = RemoteChatDevice & { hash: string };
type Config = { enabled: boolean; origin: string; devices: Device[]; lanAddress?: string };
type HostListener = { server: Server | HttpsServer; address: string; fingerprint?: string };
const lanOrigin = (address: string, port: number) => `https://${address}:${port}`;

function originOf(value: string): string {
  const url = new URL(value);
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      (url.protocol !== 'https:' && url.origin !== REMOTE_CHAT_LOCAL_ORIGIN)) {
    throw new Error('请输入完整的 HTTPS 站点地址，或使用默认的 SSH 转发地址。');
  }
  return url.origin;
}

function loadConfig(file: string, port: number): Config {
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8')) as Config;
    const origin = originOf(saved.origin);
    const lanAddress = typeof saved.lanAddress === 'string' && isLanAddress(saved.lanAddress) &&
      origin === lanOrigin(saved.lanAddress, port) ? saved.lanAddress : undefined;
    return { enabled: saved.enabled === true, origin, lanAddress, devices: saved.devices.filter(device =>
      typeof device.id === 'string' && typeof device.name === 'string' &&
      /^[a-f0-9]{64}$/.test(device.hash) && device.expiresAt > Date.now()) };
  } catch {
    return { enabled: false, origin: REMOTE_CHAT_LOCAL_ORIGIN, devices: [] };
  }
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function configuredRelay() {
  const { CLAB_RELAY_ORIGIN, CLAB_RELAY_TOKEN } = process.env;
  if (!CLAB_RELAY_ORIGIN && !CLAB_RELAY_TOKEN) return;
  try {
    return relayConfig(CLAB_RELAY_ORIGIN ?? '', CLAB_RELAY_TOKEN ?? '');
  } catch (error) {
    console.warn('[Clab Relay]', (error as Error).message);
  }
}

interface RemoteChatOptions {
  app: Express;
  localToken?: string;
  render: (res: Response) => void;
  webReady: () => boolean;
  getSession: (id: string) => DbSession | null | undefined;
  hasActiveRun: (id: string) => boolean;
  mainPort?: () => number | null;
  configPath?: string;
  remotePort?: number;
}

export function createRemoteChat({ app, localToken, render, webReady, getSession, hasActiveRun, mainPort, configPath = CONFIG_PATH, remotePort = REMOTE_CHAT_PORT }: RemoteChatOptions) {
  let config = loadConfig(configPath, remotePort);
  const relaySettings = configuredRelay();
  const relay = relaySettings && connectClabRelay(relaySettings, remotePort);
  let listener: HostListener | undefined;
  let changing = false;
  let ticket: { id: string; hash: string; expiresAt: number; workspace?: RemoteWorkspaceGrant } | undefined;
  let lastPairing: RemoteChatStatus['lastPairing'];
  const remote = express();
  const responses = new Map<string, Set<ServerResponse>>();
  const remoteSends = new WeakSet<Request>();
  const remoteTurns = new Set<string>();
  const localTurns = new Map<string, number>();
  const hostedRequests = new WeakMap<IncomingMessage, RemoteChatDevice>();

  async function openHostedBridge() {
    const requests = new Map<string, RemoteChatDevice>();
    const internal = createServer((req, res) => {
      const grant = req.headers['x-clab-connect-request'];
      const device = typeof grant === 'string' ? requests.get(grant) : undefined;
      if (!device || typeof grant !== 'string') {
        res.writeHead(403).end();
        return;
      }
      requests.delete(grant);
      delete req.headers['x-clab-connect-request'];
      hostedRequests.set(req, device);
      remote(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      internal.once('error', reject);
      internal.listen(0, '127.0.0.1', resolve);
    });
    const address = internal.address();
    if (!address || typeof address === 'string') throw new Error('Clab Connect bridge unavailable');
    return {
      async request(device: RemoteChatDevice, path: string, body?: object, method?: 'PATCH' | 'DELETE') {
        const grant = randomBytes(32).toString('hex');
        requests.set(grant, device);
        try {
          return await fetch(`http://127.0.0.1:${address.port}${path}`, {
            method: method ?? (body ? 'POST' : 'GET'),
            headers: { 'x-clab-connect-request': grant, 'Content-Type': 'application/json' },
            body: body && JSON.stringify(body),
            redirect: 'error',
          });
        } finally {
          requests.delete(grant);
        }
      },
      close() { internal.close(); internal.closeAllConnections(); },
    };
  }

  function save(next: Config) {
    mkdirSync(dirname(configPath), { recursive: true });
    const temp = `${configPath}.tmp`;
    writeFileSync(temp, JSON.stringify(next), { mode: 0o600 });
    renameSync(temp, configPath);
    config = next;
  }

  function status(): RemoteChatStatus {
    return {
      enabled: config.enabled, running: listener?.server.listening === true, origin: config.origin,
      devices: config.devices.filter(device => device.expiresAt > Date.now()).map(({ hash: _, ...device }) => device),
      lastPairing,
      ...(relay && relaySettings ? { relay: { origin: relaySettings.origin, online: relay.online } } : {}),
      lan: { interfaces: lanInterfaces(), address: config.lanAddress, fingerprint: listener?.fingerprint },
    };
  }

  function cookieName() {
    return config.origin.startsWith('https:') ? '__Host-clab_remote' : 'clab_remote';
  }

  function cookieOptions() {
    return { secure: config.origin.startsWith('https:'), httpOnly: true, sameSite: 'strict' as const, path: '/' };
  }

  function pairedDevice(req: Request): Device | undefined {
    const key = `${cookieName()}=`;
    const token = req.headers.cookie?.split(';').map(pair => pair.trim()).find(pair => pair.startsWith(key))?.slice(key.length);
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return;
    const tokenHash = hash(token);
    return config.devices.find(device => device.expiresAt > Date.now() && device.hash === tokenHash);
  }

  function revoke(id: string) {
    save({ ...config, devices: config.devices.filter(device => device.id !== id) });
    closeDeviceConnections(id);
  }

  function closeDeviceConnections(id: string) {
    workspaceRoutes.close(id);
    for (const response of responses.get(id) ?? []) response.destroy();
    responses.delete(id);
  }

  async function prepareListener(lanAddress?: string): Promise<HostListener> {
    if (!webReady()) throw new Error('请先构建 Clab 前端，或在桌面版中启用跨电脑续聊。');
    const address = lanAddress ?? '127.0.0.1';
    const network = lanAddress ? lanInterfaces().find(entry => entry.address === lanAddress) : undefined;
    if (lanAddress && !network) throw new Error('该局域网地址当前不可用，请重新选择。');
    const tls = network && await lanCertificate(configPath, address);
    const next = tls ? createHttpsServer(tls, remote) : createServer(remote);
    if (network) {
      const subnet = lanNetwork(network);
      next.on('connection', socket => {
        if (!socket.remoteAddress || !subnet.check(socket.remoteAddress)) socket.destroy();
      });
    }
    await new Promise<void>((resolve, reject) => {
      next.once('error', reject);
      next.listen(remotePort, address, () => {
        next.removeListener('error', reject);
        resolve();
      });
    });
    return { server: next, address, fingerprint: tls?.fingerprint };
  }

  function closeListener(entry: HostListener | undefined) {
    entry?.server.close();
    entry?.server.closeAllConnections();
  }

  function stop() {
    relay?.stop();
    ticket = undefined;
    lastPairing = undefined;
    workspaceRoutes.closeAll();
    closeListener(listener);
    listener = undefined;
  }

  function syncRelay() {
    if (config.enabled && !config.lanAddress && config.origin === relaySettings?.origin && listener?.server.listening) relay?.start();
    else relay?.stop();
  }

  // 主机的桌面端仍按原方式鉴权。只协调本机与远端对同一条会话的写入。
  app.use((req, res, next) => {
    if (req.method !== 'POST' || !['/api/chat', '/api/group-chat'].includes(req.path.toLowerCase().replace(/\/$/, '')) || remoteSends.has(req)) return next();
    const id: unknown = req.body?.sessionId;
    if (typeof id !== 'string' || !id) return next();
    if (remoteTurns.has(id)) return res.status(409).json({ error: '这条会话正在另一台电脑上回复，请稍后再发。' });
    localTurns.set(id, (localTurns.get(id) ?? 0) + 1);
    res.once('close', () => {
      const count = (localTurns.get(id) ?? 1) - 1;
      if (count) localTurns.set(id, count);
      else localTurns.delete(id);
    });
    next();
  });

  // 管理接口只在原主机的正常应用里开放，远端入口不转发这些路径。
  app.use('/api/remote-access', (req, res, next) => {
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '') ||
        !['127.0.0.1', 'localhost', '[::1]'].includes(req.hostname) ||
        ['cross-site', 'same-site'].includes(req.get('Sec-Fetch-Site') ?? '')) {
      return res.status(403).json({ error: '请在原主机上管理跨电脑续聊。' });
    }
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.get('/api/remote-access', (_req, res) => res.json(status()));
  app.put('/api/remote-access', async (req, res) => {
    if (changing) return res.status(409).json({ error: '设置正在更新，请稍后再试。' });
    if (typeof req.body?.enabled !== 'boolean') return res.status(400).json({ error: '无效的设置。' });
    changing = true;
    let prepared: HostListener | undefined;
    try {
      const enabled: boolean = req.body.enabled;
      const requested: unknown = req.body?.lanAddress;
      if (enabled && requested !== undefined && (typeof requested !== 'string' || !isLanAddress(requested))) {
        return res.status(400).json({ error: '请选择原主机的局域网地址。' });
      }
      const lanAddress = !enabled || (requested === undefined && req.body.origin === undefined)
        ? config.lanAddress : requested as string | undefined;
      const origin = !enabled ? config.origin : lanAddress
        ? lanOrigin(lanAddress, remotePort) : originOf(String(req.body.origin ?? config.origin).trim());
      const changedOrigin = origin !== config.origin || lanAddress !== config.lanAddress;
      if (enabled && (!listener?.server.listening || listener.address !== (lanAddress ?? '127.0.0.1'))) {
        prepared = await prepareListener(lanAddress);
      }
      save({ enabled, origin, lanAddress, devices: changedOrigin ? [] : config.devices });
      if (prepared) {
        closeListener(listener);
        listener = prepared;
        prepared = undefined;
      }
      if (changedOrigin) {
        ticket = undefined;
        lastPairing = undefined;
        workspaceRoutes.closeAll();
        for (const active of responses.values()) for (const response of active) response.destroy();
        responses.clear();
      }
      if (!enabled) stop();
      else syncRelay();
      res.json(status());
    } catch (error) {
      closeListener(prepared);
      res.status(400).json({ error: (error as Error).message });
    } finally {
      changing = false;
    }
  });
  app.post('/api/remote-access/pair', (req, res) => {
    if (!config.enabled || !listener?.server.listening) return res.status(409).json({ error: '请先启用跨电脑续聊。' });
    if (!config.lanAddress && config.origin === relaySettings?.origin && !relay?.online) {
      return res.status(409).json({ error: 'Clab 原主机正在连接中继，请稍后再试。' });
    }
    const id: unknown = req.body?.sessionId;
    const session = typeof id === 'string' && /^[\w-]{1,120}$/.test(id) ? getSession(id) : undefined;
    let workspace: RemoteWorkspaceGrant | undefined;
    if (req.body?.workspace === true) {
      const root = session?.cwd;
      const port = req.body?.previewPort;
      if (port !== undefined && (!Number.isInteger(port) || port < 1024 || port > 65535 ||
          port === remotePort || port === mainPort?.())) {
        return res.status(400).json({ error: '请填写有效的开发服务端口。' });
      }
      try {
        if (!session || !root || !isAbsolute(root) || !statSync(root).isDirectory()) throw new Error();
        workspace = { sessionId: session.id, root: realpathSync(root), previewPort: port };
      } catch {
        return res.status(400).json({ error: '请在原主机选择绑定了有效工作目录的会话。' });
      }
    }
    const value = randomBytes(24).toString('base64url');
    ticket = { id: randomUUID(), hash: hash(value), expiresAt: Date.now() + PAIR_LIFETIME, workspace };
    const path = session ? `/remote/chat/${session.id}` : '/remote';
    res.json({ id: ticket.id, url: `${config.origin}${path}#pair=${value}`, expiresAt: ticket.expiresAt });
  });

  app.delete('/api/remote-access/pair/:id', (req, res) => {
    if (ticket?.id === req.params.id) ticket = undefined;
    res.json({ ok: true });
  });
  app.delete('/api/remote-access/devices/:id', (req, res) => {
    revoke(req.params.id);
    res.json(status());
  });

  remote.disable('x-powered-by');
  remote.use((req, res, next) => {
    if (hostedRequests.has(req)) return next();
    if (!config.enabled) return res.sendStatus(503);
    const expected = new URL(config.origin);
    const host = req.get('host')?.toLowerCase();
    const forwarded = expected.protocol === 'https:' &&
      host === new URL(REMOTE_CHAT_LOCAL_ORIGIN).host &&
      req.get('x-forwarded-host')?.toLowerCase() === expected.host;
    if (host !== expected.host && !forwarded) return res.sendStatus(421);
    if (!['GET', 'HEAD'].includes(req.method) && req.get('origin') !== expected.origin) return res.sendStatus(403);
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
    next();
  });
  remote.get('/', (_req, res) => res.redirect('/remote'));
  remote.get(PAGE_PATH, (_req, res) => render(res));
  remote.get(/^\/(?:assets\/[\w.-]+|favicon(?:-16)?\.png)$/, (req, res) => app(req, res));
  remote.get('/api/remote/session', (req, res) => {
    const device = pairedDevice(req);
    res.json({ paired: !!device, workspace: device?.workspace });
  });
  remote.post('/api/remote/pair', express.json({ limit: '2kb' }), (req, res) => {
    const value: unknown = req.body?.code;
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(value) || !ticket || ticket.expiresAt <= Date.now() ||
        !timingSafeEqual(Buffer.from(hash(value), 'hex'), Buffer.from(ticket.hash, 'hex'))) {
      return res.status(401).json({ error: '配对链接已失效，请在原主机生成新链接。' });
    }
    const devices = config.devices.filter(device => device.expiresAt > Date.now());
    const previous = pairedDevice(req);
    if (!previous && devices.length >= DEVICE_LIMIT) return res.status(409).json({ error: '设备已达上限，请在原主机移除旧设备。' });
    const token = randomBytes(32).toString('base64url');
    const pairedAt = Date.now();
    const name = String(req.body?.name ?? '').trim().slice(0, 50) || '远程浏览器';
    const device = { id: randomUUID(), name, pairedAt, expiresAt: pairedAt + DEVICE_LIFETIME, hash: hash(token), workspace: ticket.workspace };
    save({ ...config, devices: [...devices.filter(item => item.id !== previous?.id), device] });
    if (previous) closeDeviceConnections(previous.id);
    lastPairing = { id: ticket.id, deviceName: name };
    ticket = undefined;
    res.cookie(cookieName(), token, { ...cookieOptions(), expires: new Date(device.expiresAt) });
    res.json({ paired: true, workspace: device.workspace });
  });

  remote.use('/api', (req, res, next) => {
    const device = hostedRequests.get(req) ?? pairedDevice(req);
    if (!device) return res.status(401).json({ error: '设备尚未配对，请重新打开配对链接。' });
    res.locals.device = device;
    next();
  });
  remote.post('/api/remote/logout', (req, res) => {
    revoke((res.locals.device as Device).id);
    res.clearCookie(cookieName(), cookieOptions()).json({ paired: false });
  });

  const workspaceRoutes = registerRemoteWorkspace(remote, id =>
    config.enabled && config.devices.some(device => device.id === id && device.expiresAt > Date.now()));
  remote.use(express.json());
  remote.use((req, res) => {
    const path = req.path;
    const reading = req.method === 'GET' && (SESSION_PATH.test(path) || TURN_USAGE_PATH.test(path) || READ_PATH.test(path) || RESEARCH_PATH.test(path) || TEAM_READ_PATH.test(path) || ASSIGNMENT_PATH.test(path));
    const sending = req.method === 'POST' && (path === '/api/chat' || path === '/api/group-chat');
    const researchControl = (req.method === 'POST' && (RESEARCH_ACTION_PATH.test(path) || BOOK_DECISION_PATH.test(path) || TEAM_WRITE_PATH.test(path) || ASSIGNMENT_DECISION_PATH.test(path))) ||
      (req.method === 'DELETE' && RESEARCH_ITEM_PATH.test(path));
    const hostedTask = req.method === 'POST' && hostedRequests.has(req) && HOSTED_TASK_ACTION.test(path);
    const managedSession = hostedRequests.has(req) ? HOSTED_SESSION_ACTION.exec(path) : null;
    const hostedSession = managedSession && (req.method === 'PATCH' || (req.method === 'DELETE' && !managedSession[2]));
    if (!reading && !sending && !researchControl && !hostedTask && !hostedSession &&
        !(req.method === 'POST' && WRITE_PATH.test(path))) return res.sendStatus(404);
    if (hostedSession && managedSession) {
      if (req.method === 'PATCH') {
        const patch = req.body;
        const valid = patch && Object.keys(patch).length === 1 && (managedSession[2] ? patch.archived === true :
          typeof patch.pinned === 'boolean' || (typeof patch.title === 'string' && patch.title.trim().length > 0 && patch.title.length <= 180));
        if (!valid) return res.sendStatus(400);
      }
      const id = managedSession[1];
      if ((req.method === 'DELETE' || managedSession[2]) &&
          (remoteTurns.has(id) || localTurns.has(id) || hasActiveRun(id))) {
        return res.status(409).json({ error: '请先停止此会话中正在运行的任务' });
      }
    }

    if (sending) {
      const { sessionId, message, resumeChoice, clientMessageId } = req.body ?? {};
      if (typeof sessionId !== 'string' || !/^[\w-]{1,120}$/.test(sessionId) || typeof message !== 'string' || !message.trim()) {
        return res.status(400).json({ error: '请选择已有会话并输入消息。' });
      }
      const session = getSession(sessionId);
      const starting = path === '/api/chat' && hostedRequests.has(req) && req.body.connectNewChat === true;
      const agentId = req.body.agentId;
      if (starting) {
        if (!isUuid(sessionId) || typeof agentId !== 'string' || !agentId) return res.sendStatus(400);
        if (session) return res.status(409).json({ error: '会话已存在。' });
      } else if (!session || (session.kind === 'group') !== (path === '/api/group-chat')) return res.sendStatus(404);
      if (session?.scenario_id === 'image') return res.status(400).json({ error: '请在原主机继续生图会话。' });
      if (localTurns.has(sessionId) || remoteTurns.has(sessionId) || hasActiveRun(sessionId)) {
        return res.status(409).json({ error: '这条会话正在回复，请等本轮结束。' });
      }
      let agents: unknown;
      if (session?.kind === 'group') {
        try { agents = JSON.parse(session.agent_ids ?? '[]'); } catch { agents = []; }
      }
      // 来自浏览器的目录、Agent 和权限档位均不参与执行决策。
      req.body = starting ? { sessionId, message, agentId, clientMessageId: sessionId } : {
        sessionId, message, clientMessageId,
        requireExistingSession: true,
        agentId: session?.agent_id ?? undefined,
        agentIds: agents,
        orchestration: session?.orchestration ?? undefined,
        cwd: session?.cwd ?? undefined,
        model: session?.model || undefined,
        scenarioId: session?.scenario_id ?? undefined,
        systemPrompt: session?.system_prompt ?? undefined,
        resumeChoice: ['continue', 'fresh', 'skip'].includes(resumeChoice) ? resumeChoice : undefined,
      };
      remoteTurns.add(sessionId);
      remoteSends.add(req);
      res.once('close', () => remoteTurns.delete(sessionId));
    }

    const { id } = res.locals.device as Device;
    const active = responses.get(id) ?? new Set<ServerResponse>();
    responses.set(id, active);
    active.add(res);
    res.once('close', () => {
      active.delete(res);
      if (active.size === 0 && responses.get(id) === active) responses.delete(id);
    });
    if (localToken) req.headers[CLAB_TOKEN_HEADER] = localToken;
    app(req, res);
  });

  return { startIfEnabled: async () => {
    if (config.enabled && !listener?.server.listening) listener = await prepareListener(config.lanAddress);
    syncRelay();
  }, stop, openHostedBridge };
}
