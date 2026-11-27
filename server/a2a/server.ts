/**
 * A2A 协作节点 server（P0）。
 *
 * 独立 Express 实例，默认只监听 127.0.0.1；改 host 为 Tailscale IP 后对端
 * 才能访问。Agent Card 公开能力，JSON-RPC 入口要求 Bearer pair-token。
 */

import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import { AGENT_CARD_PATH } from '@a2a-js/sdk';
import {
  DefaultRequestHandler,
  type User,
} from '@a2a-js/sdk/server';
import { agentCardHandler, jsonRpcHandler } from '@a2a-js/sdk/server/express';
import { a2aEndpointUrl, a2aNodeName, getA2AConfig } from './config.js';
import { buildAgentCard } from './card.js';
import { ClabA2AExecutor } from './executor.js';
import { SqliteTaskStore, sweepInterruptedA2ATasks } from './task-store.js';

export interface A2AStatus {
  enabled: boolean;
  running: boolean;
  host: string;
  port: number;
  node: string;
  endpoint: string;
  cardUrl: string;
  /** 本节点 pair-token；仅本机管理接口返回 */
  token: string;
  startedAt: string | null;
  error: string | null;
}

let server: http.Server | null = null;
let startedAt: string | null = null;
let lastError: string | null = null;
let starting: Promise<A2AStatus> | null = null;
let activeExecutor: ClabA2AExecutor | null = null;

function tokenMatches(actual: string, expected: string): boolean {
  if (!actual || !expected) return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function authMiddleware(expected: string): express.RequestHandler {
  return (req, res, next) => {
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!tokenMatches(token, expected)) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    // 当前版本所有对端共用一个 pair-token；owner 用稳定值，避免轮换令牌后
    // 历史 task 突然不可读。真正区分对端要等 per-peer token。
    (req as unknown as { a2aOwner?: string }).a2aOwner = 'pair-token';
    (req as unknown as { a2aRemote?: string }).a2aRemote =
      String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '');
    next();
  };
}

const userBuilder = async (req: express.Request): Promise<User> => {
  const owner = (req as unknown as { a2aOwner?: string }).a2aOwner || 'pair-token';
  return {
    get isAuthenticated() {
      return true;
    },
    get userName() {
      return owner;
    },
  };
};

export function a2aStatus(): A2AStatus {
  const config = getA2AConfig();
  const base = a2aEndpointUrl(config);
  return {
    enabled: config.enabled,
    running: !!server,
    host: config.host,
    port: config.port,
    node: a2aNodeName(),
    endpoint: base,
    cardUrl: `${base.replace(/\/a2a$/, '')}/${AGENT_CARD_PATH}`,
    token: config.token,
    startedAt,
    error: lastError,
  };
}

export async function startA2AFromConfig(): Promise<A2AStatus> {
  if (starting) return starting;
  starting = (async () => {
    await stopA2A();
    const config = getA2AConfig();
    if (!config.enabled) {
      lastError = null;
      return a2aStatus();
    }
    try {
      const swept = sweepInterruptedA2ATasks();
      if (swept.incoming || swept.outgoing) {
        console.log(
          '[A2A] 启动清算：' +
            swept.incoming +
            ' 个接收任务标记失败，' +
            swept.outgoing +
            ' 个发出任务标记中断'
        );
      }
      const card = buildAgentCard();
      const executor = new ClabA2AExecutor();
      activeExecutor = executor;
      const requestHandler = new DefaultRequestHandler(
        card,
        new SqliteTaskStore(),
        executor
      );
      const app = express();
      app.disable('x-powered-by');
      app.use(`/${AGENT_CARD_PATH}`, agentCardHandler({ agentCardProvider: requestHandler }));
      app.get('/healthz', (_req, res) => res.json({ ok: true, node: a2aNodeName() }));
      app.use('/a2a', authMiddleware(config.token));
      app.use(
        '/a2a',
        jsonRpcHandler({
          requestHandler,
          userBuilder,
        })
      );

      const next = http.createServer(app);
      await new Promise<void>((resolve, reject) => {
        next.once('error', reject);
        next.listen(config.port, config.host, () => {
          next.off('error', reject);
          resolve();
        });
      });
      server = next;
      startedAt = new Date().toISOString();
      lastError = null;
      console.log(`[A2A] listening on http://${config.host}:${config.port}/a2a`);
    } catch (err) {
      server = null;
      startedAt = null;
      lastError = (err as Error).message;
      console.warn('[A2A] 启动失败:', lastError);
    }
    return a2aStatus();
  })();
  try {
    return await starting;
  } finally {
    starting = null;
  }
}

export function cancelA2ARunningTask(taskId: string): boolean {
  return activeExecutor?.abort(taskId) ?? false;
}

export async function stopA2A(): Promise<void> {
  const current = server;
  server = null;
  startedAt = null;
  activeExecutor = null;
  if (!current) return;
  await new Promise<void>(resolve => {
    current.close(() => resolve());
    /* 有些 keep-alive 连接不会自己断，给一个兜底 */
    setTimeout(() => resolve(), 1500).unref?.();
  });
}

export async function restartA2A(): Promise<A2AStatus> {
  await stopA2A();
  return startA2AFromConfig();
}
