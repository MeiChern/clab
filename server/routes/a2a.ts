/**
 * A2A 协作节点设置（本机管理接口）。
 *
 * 这里属于控制面：改 host/port/token、启停节点。对端只能走 /a2a 的只读/
 * 派任务 JSON-RPC，不会碰到这些管理端点。
 */

import type { Express } from 'express';
import {
  deleteA2APeer,
  getA2AConfig,
  getA2APeer,
  listA2APeers,
  recordA2APeerCard,
  rotateA2AToken,
  saveA2AConfig,
  saveA2APeer,
} from '../a2a/config.js';
import { fetchPeerCard, sendRemoteTask, type RemoteTaskEvent } from '../a2a/client.js';
import { a2aStatus, cancelA2ARunningTask, restartA2A } from '../a2a/server.js';
import { createOutgoingTask, listA2ATasks, listOutgoingTasks, updateOutgoingTask } from '../a2a/task-store.js';

export function registerA2ARoutes(app: Express): void {
  app.get('/api/a2a/status', (_req, res) => {
    try {
      res.json({ config: getA2AConfig(), status: a2aStatus() });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.put('/api/a2a/config', async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const patch: Record<string, unknown> = {};
      if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
      if (typeof body.host === 'string' && body.host.trim()) patch.host = body.host.trim();
      if (typeof body.port === 'number') {
        const port = Math.floor(body.port);
        if (port <= 0 || port >= 65536) {
          return res.status(400).json({ error: 'port 必须在 1–65535' });
        }
        patch.port = port;
      }
      if (typeof body.publicUrl === 'string') {
        const url = body.publicUrl.trim().replace(/\/+$/, '');
        if (url && !/^https?:\/\//i.test(url)) {
          return res.status(400).json({ error: 'publicUrl 必须是 http(s) URL' });
        }
        patch.publicUrl = url;
      }
      if (Array.isArray(body.allowAgents)) {
        patch.allowAgents = body.allowAgents.filter(
          (v): v is string => typeof v === 'string' && !!v.trim()
        );
      }
      saveA2AConfig(patch);
      const status = await restartA2A();
      res.json({ config: getA2AConfig(), status });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/a2a/token/rotate', async (_req, res) => {
    try {
      rotateA2AToken();
      const status = await restartA2A();
      res.json({ config: getA2AConfig(), status });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // ── 本机收到的 A2A 任务台账 ─────────────────────────────────────────
  app.get('/api/a2a/tasks', (req, res) => {
    try {
      const limit = Number(req.query.limit) || 30;
      res.json({ tasks: listA2ATasks(limit) });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/a2a/outgoing', (req, res) => {
    try {
      const limit = Number(req.query.limit) || 20;
      res.json({ tasks: listOutgoingTasks(limit) });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/a2a/tasks/:id/cancel', (req, res) => {
    try {
      const ok = cancelA2ARunningTask(req.params.id);
      if (!ok) {
        return res.status(409).json({
          error: '任务不在本进程运行中（可能已完成，或节点重启后已失去控制句柄）',
        });
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // ── 对端管理 ────────────────────────────────────────────────────────
  // 对端 token 只在服务端保存与使用；列表接口只返回 hasToken，避免 UI
  // 把明文 token 带进 DOM 快照、剪贴板历史或错误上报。

  app.get('/api/a2a/peers', (_req, res) => {
    try {
      res.json({ peers: listA2APeers() });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/a2a/peers', (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (typeof body.url !== 'string' || !body.url.trim()) {
        return res.status(400).json({ error: 'url 必填' });
      }
      const peer = saveA2APeer({
        id: typeof body.id === 'string' && body.id.trim() ? body.id.trim() : undefined,
        name: typeof body.name === 'string' ? body.name : undefined,
        url: body.url,
        // undefined 表示更新时保留旧 token；空字符串表示显式清空
        token: typeof body.token === 'string' ? body.token : undefined,
      });
      res.json({ peer });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.delete('/api/a2a/peers/:id', (req, res) => {
    try {
      if (!deleteA2APeer(req.params.id)) {
        return res.status(404).json({ error: '对端不存在' });
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/a2a/peers/:id/probe', async (req, res) => {
    const peer = getA2APeer(req.params.id);
    if (!peer) return res.status(404).json({ error: '对端不存在' });
    try {
      const card = await fetchPeerCard(peer);
      const updated = recordA2APeerCard(peer.id, card, null);
      res.json({ ok: true, peer: updated, card });
    } catch (err) {
      const message = (err as Error).message || '探测失败';
      const updated = recordA2APeerCard(peer.id, null, message);
      // 探测失败不是管理接口本身失败：把错误留给 UI 展示，同时更新 lastError。
      res.json({ ok: false, error: message, peer: updated });
    }
  });

  /**
   * 远程任务：SSE 转发 A2A 状态。
   *
   * 不用一次性 JSON：remote task 可能跑几十秒，期间要告诉用户对端到底
   * 是 submitted / working 还是已经失败。SSE 也是本应用其它长任务的统一形态。
   */
  app.post('/api/a2a/peers/:id/tasks', async (req, res) => {
    const peer = getA2APeer(req.params.id);
    if (!peer) return res.status(404).json({ error: '对端不存在' });
    const body = (req.body ?? {}) as Record<string, unknown>;
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    const agentId = typeof body.agentId === 'string' ? body.agentId.trim() : '';
    const skill = body.skill === 'knowledge_query' ? 'knowledge_query' : 'run_agent';
    if (!prompt) return res.status(400).json({ error: 'prompt 必填' });
    if (skill === 'run_agent' && !agentId) {
      return res.status(400).json({ error: 'agentId 必填' });
    }

    const outgoingId = createOutgoingTask({
      peerId: peer.id,
      peerName: peer.name,
      skill,
      agentId: agentId || null,
      prompt,
    });

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(': ping\n\n');
    }, 15_000);
    heartbeat.unref?.();
    // 对端卡住时不能把这条 SSE 永久挂住：超过 5 分钟仍未终态就中止。
    const deadline = setTimeout(() => controller.abort(), 5 * 60_000);
    deadline.unref?.();

    const send = (event: RemoteTaskEvent | { type: 'error'; message: string }) => {
      if (event.type === 'task') {
        updateOutgoingTask(outgoingId, { remoteTaskId: event.taskId, state: event.state });
      } else if (event.type === 'status') {
        updateOutgoingTask(outgoingId, { remoteTaskId: event.taskId, state: event.state });
      } else if (event.type === 'artifact') {
        updateOutgoingTask(outgoingId, { artifactText: event.text });
      } else if (event.type === 'done') {
        updateOutgoingTask(outgoingId, {
          remoteTaskId: event.taskId,
          state: event.state,
          artifactText: event.text,
          error: null,
        });
      } else if (event.type === 'error') {
        updateOutgoingTask(outgoingId, { state: 'failed', error: event.message });
      }
      if (res.writableEnded) return;
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    try {
      const result = await sendRemoteTask(peer, {
        prompt,
        skill,
        agentId,
        scope: typeof body.scope === 'string' ? body.scope.trim() : undefined,
        model: typeof body.model === 'string' ? body.model.trim() : undefined,
        cwd: typeof body.cwd === 'string' ? body.cwd.trim() : undefined,
        permissionMode:
          typeof body.permissionMode === 'string' ? body.permissionMode.trim() : undefined,
        title: typeof body.title === 'string' ? body.title : undefined,
        signal: controller.signal,
        onEvent: send,
      });
      updateOutgoingTask(outgoingId, {
        remoteTaskId: result.taskId,
        state: result.state,
        artifactText: result.text,
        error: null,
      });
      send({ type: 'done', ...result });
    } catch (err) {
      if (!controller.signal.aborted) {
        updateOutgoingTask(outgoingId, {
          state: 'failed',
          error: (err as Error).message || '远程任务失败',
        });
        send({ type: 'error', message: (err as Error).message || '远程任务失败' });
      } else {
        updateOutgoingTask(outgoingId, { state: 'canceled', error: null });
      }
    } finally {
      clearInterval(heartbeat);
      clearTimeout(deadline);
      if (!res.writableEnded) res.end();
    }
  });
}
