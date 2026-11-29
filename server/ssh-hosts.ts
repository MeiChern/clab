import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, request, type Server } from 'node:http';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import type { Express, Response } from 'express';
import { REMOTE_CHAT_LOCAL_ORIGIN, REMOTE_CHAT_PORT, type SshHost } from '../shared/remote-chat.js';
import { readConfigFile, writeConfigFile } from './config-file.js';
import { dataDirPath } from './paths.js';

type Profile = Pick<SshHost, 'id' | 'name' | 'destination' | 'port'> & { scheduleHost?: boolean };
type ManagedHost = { port: number; token: string };
type Forward = { port: number; close: () => void; onClose: (close: () => void) => void; managed?: ManagedHost };
const loopback = '127.0.0.1';
const upstreamHost = new URL(REMOTE_CHAT_LOCAL_ORIGIN).host;
const endpoint = '/api/remote-access/ssh-hosts';
const storePath = join(dataDirPath, 'ssh-hosts.json');
const destinationPattern = /^(?:[a-z0-9_][a-z0-9_.-]*@)?(?:[a-z0-9_][a-z0-9_.-]*|\[[a-f0-9:]+\])$/i;

function isProfile(value: unknown): value is Profile {
  if (!value || typeof value !== 'object') return false;
  const { id, name, destination, port } = value as Partial<Profile>;
  return typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id) && typeof name === 'string' &&
    typeof destination === 'string' && destinationPattern.test(destination) &&
    (port === undefined || (Number.isInteger(port) && port >= 1 && port <= 65535));
}

async function listen(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, loopback, () => { server.removeListener('error', reject); resolve(); });
  });
  const address = server.address();
  if (typeof address !== 'object' || !address) throw new Error('无法在本机分配 SSH 转发端口。');
  return address.port;
}

function sshOptions(profile: Pick<Profile, 'port'>) {
  return ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=8', '-o', 'PermitLocalCommand=no',
    '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', '-o', 'ControlMaster=no', '-o', 'ControlPath=none',
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
    ...(profile.port ? ['-p', String(profile.port)] : [])];
}

export function sshForwardArgs(profile: Pick<Profile, 'destination' | 'port'>, port: number, remotePort = REMOTE_CHAT_PORT) {
  return ['-N', ...sshOptions(profile), '-L', `${loopback}:${port}:${loopback}:${remotePort}`, '--', profile.destination];
}

const startSsh = (args: string[]) => spawn('ssh', args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
const startBootstrap = (args: string[]) => spawn('ssh', args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });

function probeForward(port: number, managed?: ManagedHost) {
  return new Promise<boolean>(resolve => {
    const probe = request({
      hostname: loopback, port, path: managed ? '/api/ssh-workspace/health' : '/api/remote/session',
      headers: managed ? { 'x-clab-token': managed.token } : { Host: upstreamHost }, timeout: 500,
    }, reply => {
      let body = '';
      reply.setEncoding('utf8');
      reply.on('data', chunk => { body += chunk; if (body.length > 24_000) probe.destroy(); });
      reply.on('end', () => {
        try {
          const state = JSON.parse(body);
          resolve(reply.statusCode === 200 && (managed ? state?.managed === true : typeof state?.paired === 'boolean'));
        }
        catch { resolve(false); }
      });
      reply.on('error', () => resolve(false));
    });
    probe.once('error', () => resolve(false));
    probe.once('close', () => resolve(false));
    probe.once('timeout', () => probe.destroy());
    probe.end();
  });
}

export async function openSshForward(profile: Profile, start = startSsh, managed?: ManagedHost): Promise<Forward> {
  const socket = createServer();
  const port = await listen(socket);
  await new Promise<void>(resolve => socket.close(() => resolve()));
  const child = start(sshForwardArgs(profile, port, managed?.port));
  let closed = false;
  let fault = '';
  let stderr = '';
  child.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-2000); });
  child.once('error', error => { fault = error.message; closed = true; });
  child.once('close', () => { closed = true; });
  const deadline = Date.now() + 11_000;
  try {
    while (!closed && Date.now() < deadline) {
      if (await probeForward(port, managed) && !closed) return {
        port, managed, close: () => { if (!closed) child.kill(); },
        onClose: close => { if (closed) close(); else child.once('close', close); },
      };
      await delay(230);
    }
    throw new Error(closed ? (stderr.trim() || fault || 'SSH 连接已关闭。')
      : managed ? '远程工作区已启动，但 SSH 转发未能连接。请重试。'
      : 'SSH 转发未找到 Clab。请在主机上启用跨设备连接并选择 SSH 转发。');
  } catch (error) {
    if (!closed) child.kill();
    throw error;
  }
}

export async function openManagedSshWorkspace(profile: Profile, launch = startBootstrap, forward = startSsh): Promise<Forward> {
  const build = join(process.env.CLAB_WEB_DIR ? dirname(process.env.CLAB_WEB_DIR) : process.cwd(), 'dist-electron');
  const [bootstrap, payload] = await Promise.all([
    readFile(join(build, 'ssh-workspace-bootstrap.cjs')),
    readFile(join(build, 'ssh-workspace-runtime.json.gz')),
  ]).catch(() => { throw new Error('此 Clab 构建缺少 SSH 工作区运行包。'); });
  const command = `node -e "eval(require('node:zlib').gunzipSync(Buffer.from('${gzipSync(bootstrap).toString('base64')}','base64')).toString('utf8'))"`;
  const child = launch([...sshOptions(profile), '--', profile.destination, command]);
  const state = await new Promise<ManagedHost>((resolve, reject) => {
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('启动远程 Clab 工作区超时，请重试。')); }, 250_000);
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout = (stdout + chunk).slice(-16_000); });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-1600); });
    child.stdin.on('error', () => {});
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', () => {
      clearTimeout(timer);
      const marker = 'CLAB_SSH_WORKSPACE ';
      const line = stdout.split(/\r?\n/).find(value => value.startsWith(marker));
      try {
        const result = line ? JSON.parse(line.slice(marker.length)) : undefined;
        if (typeof result?.error === 'string') return reject(new Error(result.error));
        if (Number.isInteger(result?.port) && result.port > 0 && result.port <= 65535 && /^[a-f0-9]{64}$/.test(result.token)) {
          return resolve({ port: result.port, token: result.token });
        }
      } catch { /* An incomplete handshake is treated as a startup error. */ }
      reject(new Error('无法启动远程 Clab。请确认 SSH 已信任此主机，且远端 PATH 中有 Node.js 22.13+、npm 和 Git。' +
        (stderr ? `\n${stderr.trim()}` : '')));
    });
    child.stdin.end(payload);
  });
  return openSshForward(profile, forward, state);
}

function browserBridge(profile: Profile, forward: Forward) {
  // Cookies are shared across ports. Use a separate name for each host and only pass its cookie through.
  const cookieName = 'clab_ssh_' + profile.id.replace(/-/g, '');
  const opener = forward.managed && randomBytes(24).toString('base64url');
  const browserToken = forward.managed && randomBytes(32).toString('base64url');
  let host = '';
  const server = createServer((incoming, outgoing) => {
    const url = incoming.url || '/';
    const method = incoming.method || 'GET';
    const mutation = !['GET', 'HEAD'].includes(method);
    if (incoming.headers.host !== host || !url.startsWith('/') || /^\/[/\\]/.test(url) ||
      (mutation && incoming.headers.origin !== `http://${host}`)) {
      outgoing.writeHead(403).end();
      return;
    }
    const token = incoming.headers.cookie?.match(new RegExp(`(?:^|;\\s*)${cookieName}=([A-Za-z0-9_-]{43})(?:;|$)`))?.[1];
    const managed = forward.managed;
    const origin = managed ? `http://${loopback}:${managed.port}` : REMOTE_CHAT_LOCAL_ORIGIN;
    if (managed) {
      if (method === 'GET' && url === '/clab-ssh/open/' + opener) {
        outgoing.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'referrer-policy': 'no-referrer',
          'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
          'set-cookie': `${cookieName}=${browserToken}; Path=/; HttpOnly; SameSite=Strict` })
          .end('<!doctype html><meta charset=utf-8><meta http-equiv=refresh content="0;url=/projects"><title>Clab SSH</title><a href=/projects>打开远程项目</a>');
        return;
      }
      if (token !== browserToken || incoming.headers['sec-fetch-site'] === 'cross-site') {
        outgoing.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end('请从 Clab 的 SSH 主机列表重新打开工作区。');
        return;
      }
    }
    const headers: Record<string, string> = { host: managed ? `${loopback}:${managed.port}` : upstreamHost };
    for (const key of ['accept', 'content-type', 'content-length', 'content-encoding', 'if-none-match', 'last-event-id']) {
      const value = incoming.headers[key];
      if (typeof value === 'string') headers[key] = value;
    }
    if (mutation) headers.origin = origin;
    if (managed) headers['x-clab-token'] = managed.token;
    else if (token) headers.cookie = 'clab_remote=' + token;
    const upstream = request({ hostname: loopback, port: forward.port, path: url, method, headers }, reply => {
      const responseHeaders = { ...reply.headers };
      delete responseHeaders['set-cookie'];
      delete responseHeaders['access-control-allow-origin'];
      delete responseHeaders['access-control-allow-credentials'];
      const cookies = reply.headers['set-cookie']
        ?.filter(cookie => cookie.startsWith('clab_remote='))
        .map(cookie => cookie.replace(/^clab_remote=/, cookieName + '='));
      if (!managed && cookies?.length) responseHeaders['set-cookie'] = cookies;
      if (managed) {
        responseHeaders['referrer-policy'] = 'no-referrer';
        responseHeaders['cross-origin-resource-policy'] = 'same-origin';
        responseHeaders['cache-control'] = 'no-store';
      }
      if (responseHeaders.location && !/^\/(?![/\\])/.test(responseHeaders.location)) delete responseHeaders.location;
      delete responseHeaders.connection;
      outgoing.writeHead(reply.statusCode ?? 502, responseHeaders);
      reply.on('error', () => outgoing.destroy());
      reply.pipe(outgoing);
    });
    upstream.on('error', () => {
      if (outgoing.headersSent) outgoing.destroy();
      else outgoing.writeHead(502).end('Clab SSH 主机已断开。');
    });
    outgoing.on('close', () => upstream.destroy());
    incoming.on('aborted', () => upstream.destroy());
    incoming.pipe(upstream);
  });
  return {
    async start() {
      const port = await listen(server);
      host = `${forward.managed ? `clab-${randomBytes(12).toString('hex')}.localhost` : loopback}:${port}`;
      return `http://${host}${forward.managed ? '/clab-ssh/open/' + opener : '/remote'}`;
    },
    close() { server.close(); server.closeAllConnections(); },
  };
}

export function registerSshHosts(app: Express, file = storePath, connect = openSshForward, connectWorkspace = openManagedSshWorkspace) {
  type Connection = { close: () => void; url?: string; managed?: boolean; forward?: Forward };
  type ScheduleLink = { forward?: Forward; pending: Promise<Forward>; retryAt?: number };
  const connections = new Map<string, Connection>();
  const scheduleLinks = new Map<string, ScheduleLink>();
  function savedRecords(): unknown[] {
    const stored = readConfigFile(file);
    if (stored !== undefined && !Array.isArray(stored)) throw new Error('无法读取已保存的 SSH 主机');
    return stored ?? [];
  }
  const scheduleHosts = () => savedRecords().filter(isProfile).map(({ id, name, scheduleHost }) => ({ id, name, scheduleHost: scheduleHost === true }));
  function enrollScheduleHost(id: string) {
    const records = savedRecords();
    const profile = records.filter(isProfile).find(entry => entry.id === id);
    if (!profile) throw new Error('SSH 主机不存在。');
    if (!profile.scheduleHost) writeConfigFile(file, records.map(entry => entry === profile ? { ...profile, scheduleHost: true } : entry));
  }
  async function scheduleForward(id: string): Promise<Forward> {
    const profile = savedRecords().filter(isProfile).find(entry => entry.id === id);
    if (!profile) throw new Error('SSH 主机不存在。');
    const active = connections.get(id)?.forward;
    if (active?.managed) return active;
    const prior = scheduleLinks.get(id);
    if (prior && (!prior.retryAt || prior.retryAt > Date.now())) return prior.pending;
    const entry: ScheduleLink = {
      pending: connectWorkspace(profile).then(forward => {
        if (scheduleLinks.get(id) !== entry || !forward.managed) {
          forward.close();
          throw new Error('SSH 工作区连接已关闭。');
        }
        entry.forward = forward;
        forward.onClose(() => { if (scheduleLinks.get(id) === entry) scheduleLinks.delete(id); });
        return forward;
      }).catch(error => { entry.retryAt = Date.now() + 12_000; throw error; }),
    };
    scheduleLinks.set(id, entry);
    return entry.pending;
  }
  const closeScheduleLink = (id: string) => {
    const link = scheduleLinks.get(id);
    scheduleLinks.delete(id);
    link?.forward?.close();
  };
  const view = ({ id, name, destination, port }: Profile): SshHost => {
    const connection = connections.get(id);
    return { id, name, destination, port, url: connection?.url, managed: connection?.managed, connecting: !!connection && !connection.url };
  };
  const disconnect = (id: string) => { connections.get(id)?.close(); connections.delete(id); };
  app.post(endpoint + '/:id/disconnect', (req, res) => {
    disconnect(req.params.id);
    closeScheduleLink(req.params.id);
    res.sendStatus(204);
  });
  // Read the document before editing. Profiles introduced by another version stay on disk.
  app.use(endpoint, (_req, res, next) => {
    try {
      res.locals.sshProfileRecords = savedRecords();
    } catch {
      return res.status(503).json({ error: '无法读取已保存的 SSH 主机，已保留原文件。' });
    }
    next();
  });
  const records = (res: Response): unknown[] => res.locals.sshProfileRecords;
  const profiles = (res: Response) => records(res).filter(isProfile);
  const save = (res: Response, next: unknown[]) => {
    try {
      writeConfigFile(file, next);
      return true;
    } catch {
      res.status(500).json({ error: '无法保存 SSH 主机设置。' });
      return false;
    }
  };
  app.get(endpoint, (_req, res) => res.json({ hosts: profiles(res).map(view) }));
  app.post(endpoint, (req, res) => {
    const { name, port, destination } = req.body ?? {};
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 60 ||
      typeof destination !== 'string' || destination.length > 200 || !destinationPattern.test(destination) ||
      (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535))) {
      return res.status(400).json({ error: '请输入主机名称、有效的 SSH 地址或别名，以及正确的端口。' });
    }
    if (profiles(res).some(profile => profile.destination === destination && profile.port === port)) {
      return res.status(409).json({ error: '这台 SSH 主机已在列表里。' });
    }
    const profile = { id: randomUUID(), name: name.trim(), destination, port };
    if (!save(res, [...records(res), profile])) return;
    res.status(201).json(view(profile));
  });
  app.post(endpoint + '/:id/connect', async (req, res) => {
    const profile = profiles(res).find(entry => entry.id === req.params.id);
    if (!profile) return res.sendStatus(404);
    const present = connections.get(profile.id);
    if (present) return res.status(present.url ? 200 : 409).json(present.url ? view(profile) : { error: '正在连接这台主机。' });
    const managed = req.body?.mode === 'workspace';
    const connection: Connection = { close: () => {}, managed };
    connections.set(profile.id, connection);
    try {
      const forward = await (managed ? connectWorkspace : connect)(profile);
      if (connections.get(profile.id) !== connection) { forward.close(); return res.sendStatus(409); }
      const bridge = browserBridge(profile, forward);
      connection.forward = forward;
      connection.close = () => { bridge.close(); forward.close(); };
      connection.url = await bridge.start();
      forward.onClose(() => { if (connections.get(profile.id) === connection) disconnect(profile.id); });
      if (connections.get(profile.id) !== connection) { bridge.close(); return res.sendStatus(409); }
      res.json(view(profile));
    } catch (error) {
      if (connections.get(profile.id) === connection) disconnect(profile.id);
      res.status(409).json({ error: (error as Error).message });
    }
  });
  app.delete(endpoint + '/:id', (req, res) => {
    const profile = profiles(res).find(entry => entry.id === req.params.id);
    if (!profile) return res.sendStatus(404);
    if (!save(res, records(res).filter(entry => entry !== profile))) return;
    disconnect(req.params.id);
    closeScheduleLink(req.params.id);
    res.sendStatus(204);
  });
  return {
    scheduleHosts,
    enrollScheduleHost,
    async requestScheduleHost(id: string, route: string, method = 'GET', body?: unknown) {
      const forward = await scheduleForward(id);
      return fetch(`http://${loopback}:${forward.port}${route}`, {
        method, redirect: 'error', signal: AbortSignal.timeout(35_000),
        headers: { 'x-clab-token': forward.managed!.token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    },
    close() {
      for (const id of connections.keys()) disconnect(id);
      for (const id of scheduleLinks.keys()) closeScheduleLink(id);
    },
  };
}
