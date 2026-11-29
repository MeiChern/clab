import { randomBytes, timingSafeEqual } from 'node:crypto';
import { request as forwardRequest, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer, request, type ServerOptions } from 'node:https';
import { connect, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';

const PREFIX = '/_clab-relay/';
const CONTROL = `${PREFIX}control`;
const CHANNEL = 'clab-relay';
const CHANNEL_LIMIT = 32;
const ATTACH_TIMEOUT = 8_000;

interface RelayConfig {
  origin: string;
  token: string;
}

export function relayConfig(origin: string, token: string): RelayConfig {
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new Error('Clab 中继需要一个独立的 HTTPS 站点地址。');
  }
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(token)) throw new Error('请配置有效的 Clab 中继密钥。');
  return { origin: url.origin, token };
}

function proxyHeaders(source: IncomingHttpHeaders) {
  const headers = { ...source };
  const hop = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te',
    'trailer', 'transfer-encoding', 'upgrade', 'expect', ...(source.connection ?? '').toLowerCase().split(',').map(s => s.trim())];
  for (const name of hop) delete headers[name];
  return headers;
}

interface PendingRequest {
  request: IncomingMessage;
  response: ServerResponse;
  timer: ReturnType<typeof setTimeout>;
}

/** Dedicated HTTPS origin for one trusted Clab host. Browser authentication stays on that host. */
export function createClabRelay(config: RelayConfig, tls: ServerOptions) {
  const site = new URL(config.origin);
  const expected = Buffer.from(`Bearer ${config.token}`);
  const pending = new Map<string, PendingRequest>();
  const tunnels = new Set<Duplex>();
  let control: ServerResponse | undefined;

  const authorized = (req: IncomingMessage) => {
    const supplied = Buffer.from(req.headers.authorization ?? '');
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  };

  const take = (id: string) => {
    const entry = pending.get(id);
    if (entry) {
      pending.delete(id);
      clearTimeout(entry.timer);
    }
    return entry;
  };

  const server = createServer(tls, (req, res) => {
    const path = req.url ?? '';
    if (req.headers.host?.toLowerCase() !== site.host || !path.startsWith('/') || path.startsWith('//')) {
      res.writeHead(421).end();
      return;
    }
    if (path === CONTROL && req.method === 'GET' && authorized(req)) {
      if (control) {
        res.writeHead(409).end();
        return;
      }
      control = res;
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
      res.flushHeaders();
      const heartbeat = setInterval(() => res.write('\n'), 15_000).unref();
      res.on('close', () => {
        clearInterval(heartbeat);
        control = undefined;
        for (const id of pending.keys()) take(id)?.response.writeHead(503).end('Clab 原主机已离线。');
        for (const tunnel of tunnels) tunnel.destroy();
      });
      return;
    }
    if (path.startsWith(PREFIX)) {
      res.writeHead(404).end();
      return;
    }
    if (!control || pending.size + tunnels.size >= CHANNEL_LIMIT) {
      res.writeHead(503, { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' })
        .end(control ? 'Clab 原主机当前繁忙。' : 'Clab 原主机尚未连接中继。');
      return;
    }
    const id = randomBytes(18).toString('base64url');
    const timer = setTimeout(() => take(id)?.response.writeHead(504).end('原主机未建立连接。'), ATTACH_TIMEOUT).unref();
    pending.set(id, { request: req, response: res, timer });
    res.on('close', () => { take(id); });
    control.write(`${JSON.stringify(id)}\n`);
  });

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const id = (req.url ?? '').slice(PREFIX.length);
    const entry = req.headers.host?.toLowerCase() === site.host && req.method === 'GET' &&
      req.url?.startsWith(PREFIX) && /^[\w-]{24}$/.test(id) && req.headers.upgrade === CHANNEL &&
      head.length === 0 && authorized(req) ? take(id) : undefined;
    if (!entry) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    tunnels.add(socket);
    socket.once('close', () => { tunnels.delete(socket); });
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${CHANNEL}\r\n\r\n`);
    const { request: incoming, response: outgoing } = entry;
    const upstream = forwardRequest({
      method: incoming.method,
      path: incoming.url,
      headers: { ...proxyHeaders(incoming.headers), connection: 'close' },
      createConnection: () => socket,
    }, response => {
      outgoing.writeHead(response.statusCode ?? 502, proxyHeaders(response.headers));
      outgoing.flushHeaders();
      response.on('error', () => outgoing.destroy());
      response.pipe(outgoing);
    });
    upstream.on('error', () => {
      if (outgoing.destroyed) return;
      if (outgoing.headersSent) outgoing.destroy();
      else outgoing.writeHead(502).end('无法连接原主机上的 Clab。');
    });
    outgoing.on('close', () => { upstream.destroy(); socket.destroy(); });
    incoming.on('error', () => upstream.destroy());
    incoming.pipe(upstream);
  });

  return {
    server,
    close: () => {
      control?.destroy();
      for (const tunnel of tunnels) tunnel.destroy();
      server.closeAllConnections();
      server.close();
    },
  };
}

/** The originating computer opens all connections. The only destination is Clab's loopback port. */
export function connectClabRelay(config: RelayConfig, localPort: number, ca?: string | Buffer) {
  const headers = { authorization: `Bearer ${config.token}` };
  const channels = new Set<Socket>();
  const attachments = new Set<ReturnType<typeof request>>();
  let connection: ReturnType<typeof request> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let enabled = false;
  let online = false;
  let delay = 1000;

  function attach(id: string) {
    if (!enabled || !/^[\w-]{24}$/.test(id) || attachments.size + channels.size / 2 >= CHANNEL_LIMIT) return;
    const attempt = request(new URL(PREFIX + id, config.origin), {
      headers: { ...headers, connection: 'Upgrade', upgrade: CHANNEL }, ca, agent: false,
    });
    attachments.add(attempt);
    const deadline = setTimeout(() => attempt.destroy(), ATTACH_TIMEOUT).unref();
    attempt.on('error', () => {});
    attempt.on('close', () => { clearTimeout(deadline); attachments.delete(attempt); });
    attempt.on('response', response => response.resume());
    attempt.on('upgrade', (_response, socket, head) => {
      clearTimeout(deadline);
      attachments.delete(attempt);
      if (!enabled) { socket.destroy(); return; }
      socket.setTimeout(0);
      const local = connect(localPort, '127.0.0.1');
      channels.add(socket);
      channels.add(local);
      const destroy = () => { socket.destroy(); local.destroy(); };
      socket.on('error', destroy);
      local.on('error', destroy);
      socket.once('close', () => { channels.delete(socket); local.destroy(); });
      local.once('close', () => { channels.delete(local); if (!local.readableEnded) socket.destroy(); });
      if (head.length) local.write(head);
      socket.pipe(local).pipe(socket);
    });
    attempt.end();
  }

  function open() {
    if (!enabled) return;
    const next = request(new URL(CONTROL, config.origin), { headers, ca, agent: false });
    connection = next;
    const reconnect = () => {
      if (connection !== next) return;
      connection = undefined;
      online = false;
      if (!enabled) return;
      retry = setTimeout(open, delay).unref();
      delay = Math.min(delay * 2, 30_000);
    };
    next.on('error', reconnect);
    next.on('close', reconnect);
    next.setTimeout(45_000, () => next.destroy());
    next.on('response', response => {
      response.on('error', reconnect);
      if (response.statusCode !== 200 || !enabled) { response.destroy(); return; }
      online = true;
      delay = 1000;
      let remainder = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        const lines = (remainder + chunk).split('\n');
        remainder = lines.pop() ?? '';
        if (remainder.length > 128) { next.destroy(); return; }
        for (const line of lines) {
          if (/^"[\w-]{24}"$/.test(line)) attach(line.slice(1, -1));
        }
      });
    });
    next.end();
  }

  return {
    get online() { return online; },
    start: () => {
      if (enabled) return;
      enabled = true;
      open();
    },
    stop: () => {
      enabled = false;
      online = false;
      clearTimeout(retry);
      connection?.destroy();
      connection = undefined;
      for (const attempt of attachments) attempt.destroy();
      for (const socket of channels) socket.destroy();
    },
  };
}
