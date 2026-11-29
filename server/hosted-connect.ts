import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import type { Express } from 'express';
import { validate as isUuid } from 'uuid';
import {
  connectContext, connectId, connectKey, connectRandom, connectSecret, connectSessionKey,
  openConnect, sealConnect, type ConnectCipherKey, type ConnectDeviceKey, type ConnectFrame, type ConnectUserProfile,
} from '../shared/connect-wire.js';
import type { RemoteChatDevice } from '../shared/remote-chat.js';
import type { ResearchAttentionItem, ResearchQueueState } from '../shared/research-queue.js';
import { CLAB_CONNECT_ORIGIN, type ConnectProjectTask } from '../shared/project-task.js';
import { CLI_PERMISSION_OPTIONS } from '../shared/permissions.js';
import type { DbMessage, DbProject, DbSession } from './db.js';
import { clabTunnelConfig, startClabTunnel } from './connect-tunnel.js';
import { listPendingPermissionMeta } from './agents/permissionMeta.js';
import { createConnectPush, readPushSubscription, type PushSubscription } from './connect-push.js';
import { connectMessageAttachments, connectProfileAvatar, readConnectAttachment } from './connect-attachments.js';
import { normalize as normalizeUserProfile } from './user-profile.js';

const INVITE_MS = 10 * 60_000;
const DEVICE_MS = 30 * 24 * 60 * 60_000;
const SESSION_ID = /^[\w-]{1,120}$/;
type StoredDevice = RemoteChatDevice & ConnectDeviceKey & { push?: PushSubscription };
type Bridge = {
  request(device: RemoteChatDevice, path: string, body?: object, method?: 'PATCH' | 'DELETE'): Promise<Response>;
  close(): void;
};
class HostRequestError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}
type Peer = {
  context: string; key: ConnectCipherKey; sequence: number;
  deviceId: string; invite: boolean; challengeExpiresAt: number;
};
type Options = {
  app: Express; dataDirectory: string; origin?: string; hostKey?: string;
  assetsDirectory?: string;
  openBridge(): Promise<Bridge>;
  sessions(): DbSession[]; session(id: string): DbSession | null | undefined;
  messages(id: string): DbMessage[];
  message?(id: string): DbMessage | undefined;
  chatAgents?(): { id: string; name: string }[];
  project?(id: string): Pick<DbProject, 'id' | 'name'> | undefined;
  isRunning?(id: string): boolean;
  attention?(): ResearchAttentionItem[];
  projectTask?(id: string): ConnectProjectTask | undefined;
  projectAttention?(): string[];
};

function readFile(path: string) {
  try { return readFileSync(path, 'utf8'); } catch { return ''; }
}

export function createHostedConnect({
  app, dataDirectory, openBridge, sessions, session, messages, message, chatAgents,
  project, isRunning, attention = () => [], projectTask, projectAttention = () => [],
  assetsDirectory = join(process.cwd(), 'connect', 'dist'),
  origin = CLAB_CONNECT_ORIGIN, hostKey = readFile(join(dataDirectory, 'clab-connect-host.key')).trim(),
}: Options) {
  const configured = connectSecret.test(hostKey);
  const hostId = createHash('sha256').update(hostKey).digest('hex').slice(0, 32);
  const statePath = join(dataDirectory, 'clab-connect-devices.json');
  const devices = new Map<string, StoredDevice>();
  try {
    const saved = JSON.parse(readFile(statePath)) as { hostId: string; devices: StoredDevice[] };
    if (saved.hostId === hostId) for (const device of saved.devices) {
      if (connectId.test(device.id) && connectSecret.test(device.secret) && device.expiresAt > Date.now()) devices.set(device.id, device);
    }
  } catch { /* First launch. */ }

  let invite: (ConnectDeviceKey & { expiresAt: number }) | undefined;
  let lastPairing: { id: string; deviceName: string } | undefined;
  let socket: WebSocket | undefined;
  let bridge: Bridge | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let delay = 1000;
  let tunnel: Awaited<ReturnType<typeof startClabTunnel>> | undefined;
  const peers = new Map<string, Peer>();
  const queues = new Map<string, Promise<void>>();
  const push = createConnectPush(dataDirectory, origin);
  const seenAttention = new Map<string, Set<string>>();
  let notificationTimer: ReturnType<typeof setInterval> | undefined;
  let notifying = false;
  const online = () => tunnel?.online ?? (socket?.readyState === WebSocket.OPEN);

  function sessionSummary(row: DbSession) {
    const { id, title, kind, agent_id, agent_ids, orchestration, updated_at, cwd } = row;
    const entry = project?.(id);
    const folder = cwd?.trim().replace(/\\/g, '/').replace(/\/+$/, '');
    const group = entry ? { id: entry.id, name: entry.name.slice(0, 120) } : folder ? {
      id: createHash('sha256').update(folder.toLowerCase()).digest('hex').slice(0, 16),
      name: (folder.split('/').at(-1) ?? folder).slice(0, 120),
    } : undefined;
    let members: string[] = [];
    if (kind === 'group' && agent_ids) {
      try {
        const parsed: unknown = JSON.parse(agent_ids);
        if (Array.isArray(parsed)) members = parsed.filter(value => typeof value === 'string').slice(0, 9);
      } catch { /* Older records can omit group members. */ }
    }
    return { id, title: title.slice(0, 180), kind, agentId: agent_id, members, project: group, pinned: row.pinned === 1,
      research: orchestration === 'research', updatedAt: updated_at };
  }

  function save(next: Map<string, StoredDevice>) {
    const temp = statePath + '.tmp';
    writeFileSync(temp, JSON.stringify({ hostId, devices: [...next.values()] }), { mode: 0o600 });
    renameSync(temp, statePath);
    devices.clear();
    for (const [id, device] of next) devices.set(id, device);
  }

  function status() {
    return {
      configured, online: online(), origin, lastPairing,
      devices: [...devices.values()].filter(device => device.expiresAt > Date.now()).map(({ secret: _, push, ...device }) => device),
    };
  }

  app.get('/api/remote-access/hosted', (_req, res) => res.json(status()));
  app.post('/api/remote-access/hosted/pair', (_req, res) => {
    if (!online()) return res.status(503).json({ error: '原主机正在连接 Clab 公网入口，请稍后重试。' });
    invite = { id: connectRandom(), secret: connectRandom(32), expiresAt: Date.now() + INVITE_MS };
    lastPairing = undefined;
    const url = new URL('/', origin);
    url.searchParams.set('host', hostId);
    url.hash = 'pair=' + invite.id + '&key=' + invite.secret;
    res.json({ id: invite.id, url: url.href, expiresAt: invite.expiresAt });
  });
  app.delete('/api/remote-access/hosted/pair/:id', (req, res) => {
    if (invite?.id === req.params.id) invite = undefined;
    res.json({ ok: true });
  });
  app.delete('/api/remote-access/hosted/devices/:id', (req, res) => {
    const next = new Map(devices);
    if (next.delete(req.params.id)) save(next);
    seenAttention.delete(req.params.id);
    for (const [id, peer] of peers) if (peer.deviceId === req.params.id) peers.delete(id);
    res.json(status());
  });

  async function requestJson<T = unknown>(device: RemoteChatDevice, path: string, body?: object, method?: 'PATCH' | 'DELETE'): Promise<T> {
    if (!bridge) throw new Error('原主机正在启动。');
    const response = await bridge.request(device, path, body, method);
    if (response.ok && response.headers.get('content-type')?.includes('text/event-stream')) {
      // The run and its saved messages stay on the host. Drain the stream without buffering it.
      void response.body?.pipeTo(new WritableStream()).catch(() => {});
      return { accepted: true } as T;
    }
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new HostRequestError(
      (data as { error?: string } | null)?.error || '原主机暂时无法执行这项操作。', response.status,
    );
    return data as T;
  }

  async function readProfile(device: RemoteChatDevice) {
    const data = await requestJson(device, '/api/user-profile').catch(() => undefined);
    if (!data) return;
    const { nickname, avatar, avatarImage } = normalizeUserProfile(data);
    const file = connectProfileAvatar(dataDirectory, avatarImage);
    const profile: ConnectUserProfile = { nickname, avatar, image: file?.info };
    return { profile, file };
  }

  function pendingItems() {
    const research = attention().filter(item => !item.decision.answer);
    const permissions = listPendingPermissionMeta()
      .filter(meta => session(meta.sessionId) && (!isRunning || isRunning(meta.sessionId)))
      .map(meta => ({
        ...meta, sessionTitle: session(meta.sessionId)?.title.slice(0, 180),
        options: (meta.options ?? CLI_PERMISSION_OPTIONS).filter(option =>
          option.kind === 'allow_once' || option.kind === 'reject_once'),
      }));
    return { research, permissions };
  }

  function attentionKeys() {
    const { research, permissions } = pendingItems();
    return new Set([
      ...research.map(item => 'research:' + item.decision.id),
      ...permissions.map(item => 'permission:' + item.requestId),
      ...projectAttention().map(id => 'project-task:' + id),
    ]);
  }

  async function notifyPending() {
    const targets = [...devices.values()].filter(device => device.push && device.expiresAt > Date.now());
    if (notifying || !targets.length) return;
    notifying = true;
    try {
      const keys = attentionKeys();
      await Promise.all(targets.map(async device => {
        const previous = seenAttention.get(device.id);
        if (previous && [...keys].some(key => !previous.has(key))) {
          const subscription = readPushSubscription(device.push);
          if (!subscription) return;
          try { await push.send(subscription, hostId); }
          catch (error) {
            const code = (error as { statusCode?: number }).statusCode;
            const current = devices.get(device.id);
            if ((code === 404 || code === 410) && current?.push?.endpoint === subscription.endpoint) {
              const next = new Map(devices);
              next.set(device.id, { ...current, push: undefined });
              save(next);
              seenAttention.delete(device.id);
            }
            return;
          }
        }
        if (devices.get(device.id)?.push?.endpoint === device.push?.endpoint) seenAttention.set(device.id, keys);
      }));
    } finally { notifying = false; }
  }

  async function call(device: StoredDevice, input: Record<string, unknown>) {
    if (input.action === 'attention') {
      const { research, permissions } = pendingItems();
      const tasks = projectAttention();
      return { research: research.slice(0, 12).map(({ decision, ...item }) => ({
        ...item, decision: { id: decision.id, question: decision.question.slice(0, 1200),
          reason: decision.reason.slice(0, 2000), options: decision.options.slice(0, 8).map(option => option.slice(0, 400)) },
      })), permissions: permissions.slice(0, 12), projectTasks: tasks.slice(0, 8).flatMap(id => {
        const task = projectTask?.(id);
        if (!task) return [];
        const { run, ...details } = task;
        return [{ ...details, status: run.status }];
      }), count: research.length + permissions.length + tasks.length, notificationsEnabled: !!device.push };
    }
    if (input.action === 'project-task' || input.action === 'project-task-accept' || input.action === 'project-task-continue') {
      const id = typeof input.taskId === 'string' && SESSION_ID.test(input.taskId) ? input.taskId : '';
      const task = id && projectTask?.(id);
      if (!task) throw new Error('找不到原项目任务，请确认手机连接的是这台主机。');
      if (input.action === 'project-task') return task;
      if (task.run.id !== input.runId) throw new Error('这项任务已有新结果，请刷新后再处理。');
      if (input.action === 'project-task-accept') {
        if (task.run.status !== 'review') throw new Error('只有待审查的结果可以验收。');
        await requestJson(device, `/api/tasks/${id}/runs/${task.run.id}/accept`, {});
      } else {
        if (!['failed', 'review'].includes(task.run.status)) throw new Error('此任务当前无法接着处理。');
        const note = typeof input.note === 'string' ? input.note.trim() : '';
        if (note.length > 6000 || (!note && task.run.status === 'review')) throw new Error('请输入有效的补充要求。');
        await requestJson(device, `/api/tasks/${id}/run`, { note, expectedRunId: task.run.id });
      }
      return projectTask?.(id);
    }
    if (input.action === 'push-settings') return { publicKey: push.publicKey(), enabled: !!device.push };
    if (input.action === 'push-subscription') {
      const subscription = input.subscription === null ? undefined : readPushSubscription(input.subscription);
      if (input.subscription !== null && !subscription) throw new Error('当前浏览器的推送服务无法识别。');
      const next = new Map(devices);
      next.set(device.id, { ...device, push: subscription });
      save(next);
      if (subscription) seenAttention.set(device.id, attentionKeys());
      else seenAttention.delete(device.id);
      return { enabled: !!subscription };
    }
    if (input.action === 'overview') {
      const active = await requestJson<{ researchSessionIds?: string[]; runs?: { sessionId: string }[] }>(device, '/api/runs/active?research=1');
      const activeIds = new Set<string>([
        ...(active?.researchSessionIds ?? []), ...(active?.runs ?? []).map((run: { sessionId: string }) => run.sessionId),
      ]);
      return { canStartChat: !!chatAgents, attentionCount: attentionKeys().size, sessions: sessions().sort((a, b) => Number(activeIds.has(b.id)) - Number(activeIds.has(a.id)) ||
        Number(b.pinned === 1) - Number(a.pinned === 1) || b.updated_at.localeCompare(a.updated_at)).slice(0, 100)
        .map(row => ({ ...sessionSummary(row), running: activeIds.has(row.id) })) };
    }
    if (input.action === 'chat-agents') return { agents: chatAgents?.() ?? [] };
    if (input.action === 'profile-avatar') {
      const identity = await readProfile(device);
      if (!identity?.file || input.attachmentId !== identity.file.info.id || typeof input.offset !== 'number') {
        throw new Error('头像已改变或不可用。');
      }
      return readConnectAttachment(identity.file, input.offset);
    }
    if (input.action === 'new-chat' && chatAgents) {
      const { sessionId, agentId } = input;
      const text = typeof input.text === 'string' ? input.text.trim() : '';
      if (typeof sessionId !== 'string' || !isUuid(sessionId) || typeof agentId !== 'string' || !text || text.length > 20_000) {
        throw new Error('请选择 Agent，并输入 1 至 20,000 字。');
      }
      const accepted = () => {
        const created = session(sessionId);
        return created && !created.archived_at && created.kind === 'direct' && created.agent_id === agentId &&
          messages(sessionId).some(row => row.id === sessionId && row.role === 'user' && row.content === text)
          ? { session: sessionSummary(created) } : undefined;
      };
      const sent = accepted();
      if (sent) return sent;
      if (session(sessionId)) throw new Error('此会话已存在，请在会话列表中打开。');
      if (!chatAgents().some(agent => agent.id === agentId)) throw new Error('这个 Agent 暂不可用，请重新选择。');
      try {
        await requestJson(device, '/api/chat', { sessionId, agentId, message: text, connectNewChat: true });
      } catch (error) {
        const saved = accepted();
        if (saved) return saved;
        throw error;
      }
      const saved = accepted();
      if (!saved) throw new Error('原主机尚未确认这条消息，请重试。');
      return saved;
    }
    const id = typeof input.sessionId === 'string' && SESSION_ID.test(input.sessionId) ? input.sessionId : '';
    const row = id ? session(id) : undefined;
    if (!row) throw new Error('找不到这条会话。');
    if (input.action === 'manage-session') {
      const endpoint = '/api/sessions/' + id;
      switch (input.operation) {
        case 'pin': {
          if (typeof input.pinned !== 'boolean') throw new Error('置顶状态无效。');
          await requestJson(device, endpoint, { pinned: input.pinned }, 'PATCH');
          break;
        }
        case 'rename': {
          const title = typeof input.title === 'string' ? input.title.trim() : '';
          if (!title || title.length > 180) throw new Error('请输入 1 至 180 字。');
          await requestJson(device, endpoint, { title }, 'PATCH');
          break;
        }
        case 'archive':
          return requestJson(device, endpoint + '/archive', { archived: true }, 'PATCH');
        case 'delete':
          return requestJson(device, endpoint, undefined, 'DELETE');
        default:
          throw new Error('此会话操作不可用。');
      }
      const updated = session(id);
      if (!updated) throw new Error('找不到这条会话。');
      return { session: sessionSummary(updated) };
    }
    if (input.action === 'attachment') {
      const { messageId, attachmentId, offset } = input;
      if (typeof messageId !== 'string' || !SESSION_ID.test(messageId) || typeof attachmentId !== 'string' ||
          !connectId.test(attachmentId) || typeof offset !== 'number') throw new Error('附件请求无效。');
      const saved = message ? message(messageId) : messages(id).find(entry => entry.id === messageId);
      if (saved?.session_id !== id) throw new Error('找不到这条消息的附件。');
      const file = connectMessageAttachments(saved, row, dataDirectory).find(entry => entry.info.id === attachmentId);
      if (!file) throw new Error('附件已改变或不可用，请刷新会话后重试。');
      return readConnectAttachment(file, offset);
    }
    const researchPath = '/api/research/' + id;
    if (input.action === 'answer-attention') {
      const { decisionId, text } = input;
      const item = pendingItems().research.find(entry => entry.sessionId === id && entry.decision.id === decisionId);
      if (!item || ![item.taskId, item.decision.id].every(key => SESSION_ID.test(key)) ||
          typeof text !== 'string' || !text.trim() || text.trim().length > 1000) {
        throw new Error('请填写有效答复，或刷新待处理事项。');
      }
      const task = item.chapterId ? '/book/' + item.chapterId : '/task/' + item.taskId;
      return requestJson(device, researchPath + task + '/decision/' + item.decision.id, { text: text.trim() });
    }
    if (input.action === 'answer-permission') {
      const item = pendingItems().permissions.find(entry => entry.sessionId === id && entry.requestId === input.requestId);
      const option = item?.options.find(entry => entry.id === input.optionId);
      if (!item || !option) throw new Error('权限申请已结束，或不支持这个选项。');
      return requestJson(device, '/api/permission-response', {
        requestId: item.requestId, optionId: option.id, behavior: option.kind === 'allow_once' ? 'allow' : 'deny',
      });
    }
    if (input.action === 'session') {
      const history = messages(id);
      const before = typeof input.before === 'string' ? history.findIndex(message => message.id === input.before) : history.length;
      if (before === -1) throw new Error('找不到更早的消息。');
      // Keep each encrypted frame bounded, even with long CJK research reports.
      const recent = [];
      let budget = 36_000;
      let frameBytes = 0;
      for (let i = before - 1; i >= 0 && recent.length < 20 && budget > 4_000; i--) {
        const { id, role, content, author_agent_id, created_at, duration_ms, tokens } = history[i];
        const slice = content.slice(0, Math.min(32_000, budget));
        const attachments = connectMessageAttachments(history[i], row, dataDirectory).map(file => file.info);
        const entry = { id, role, content: slice, truncated: slice.length !== content.length,
          agent: author_agent_id, at: created_at, durationMs: duration_ms, tokens,
          ...(attachments.length && { attachments }) };
        const bytes = () => Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1;
        if (!recent.length && bytes() > 205_000) {
          entry.content = slice.slice(0, 24_000);
          entry.truncated = true;
        }
        frameBytes += bytes();
        if (frameBytes > 205_000) break;
        budget -= entry.content.length;
        recent.push(entry);
      }
      const [research, identity] = await Promise.all([
        row.orchestration === 'research' ? requestJson<ResearchQueueState>(device, researchPath) : null,
        readProfile(device),
      ]);
      return { attentionCount: attentionKeys().size, session: { ...sessionSummary(row), cwd: row.cwd || null, running: research?.active || isRunning?.(id) },
        messages: recent.reverse(), hasEarlier: before > recent.length, userProfile: identity?.profile, canManage: true,
        research: research && { active: research.active, steering: research.steering, goal: research.task?.goal?.slice(0, 700),
          automaticSend: true, paused: research.paused, waitingForDecision: !!research.task?.decision,
          status: research.task?.status, pending: research.items?.length ?? 0, proposal: research.proposal },
      };
    }
    if (input.action === 'assignment-decision') {
      if (row.kind !== 'group' || row.orchestration !== 'research' || typeof input.proposalId !== 'string' ||
          !SESSION_ID.test(input.proposalId) || (input.decision !== 'accept' && input.decision !== 'dismiss')) {
        throw new Error('此分工操作不可用。');
      }
      return requestJson(device, `${researchPath}/assignments/${input.proposalId}/${input.decision}`, {});
    }
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    if (!text || text.length > 20_000) throw new Error('请输入 1 至 20,000 字。');
    if (input.action === 'send') {
      const send = () => requestJson(device, row.kind === 'group' ? '/api/group-chat' : '/api/chat', { sessionId: id, message: text });
      if (row.orchestration !== 'research' || input.mode !== 'auto') return send();
      const shouldQueue = async () => {
        const state = await requestJson<ResearchQueueState>(device, researchPath);
        return state.active || state.paused || state.items?.length || state.task?.decision || isRunning?.(id);
      };
      if (!await shouldQueue()) {
        try { return await send(); }
        catch (error) {
          // A busy response can race the status read. Only retry a rejected request.
          if (!(error instanceof HostRequestError) || error.status !== 409 || !await shouldQueue()) throw error;
        }
      }
      const result = await requestJson<{ queued?: boolean }>(device, researchPath + '/follow-up', { text, mode: 'queue' });
      return { accepted: true, queued: result?.queued ?? true };
    }
    if (input.action === 'follow-up' && row.orchestration === 'research' && ['queue', 'steer'].includes(String(input.mode))) {
      await requestJson(device, researchPath + '/follow-up', { text, mode: input.mode });
      return { accepted: true };
    }
    throw new Error('此操作不可用。');
  }

  async function receive(peerId: string, frame: ConnectFrame, send: (data: ConnectFrame) => void) {
    if (frame.type === 'hello' && frame.identity && connectId.test(frame.identity)) {
      const id = frame.identity;
      const device = invite?.id === id ? invite : devices.get(id);
      if (!device || device.expiresAt <= Date.now()) return;
      const context = connectContext(hostId, peerId, id);
      const key = await connectKey(device.secret);
      const hello = await openConnect(key, context + ':hello', frame.box) as { nonce?: string };
      if (!hello?.nonce || !connectId.test(hello.nonce)) return;
      const challenge = connectRandom();
      peers.set(peerId, { context, key: await connectSessionKey(device.secret, hello.nonce, challenge),
        sequence: 0, deviceId: id, invite: invite?.id === id, challengeExpiresAt: Date.now() + 20_000 });
      send({ type: 'challenge', box: await sealConnect(key, context + ':challenge', { nonce: hello.nonce, challenge }) });
      return;
    }
    const peer = peers.get(peerId);
    if (!peer || frame.type !== 'call' || frame.sequence !== peer.sequence + 1 ||
      (!peer.sequence && peer.challengeExpiresAt <= Date.now())) return;
    const sequence = frame.sequence;
    const input = await openConnect(peer.key, peer.context + ':call:' + sequence, frame.box) as Record<string, unknown>;
    peer.sequence = sequence;
    let result;
    try {
      if (peer.invite) {
        if (input.action !== 'pair' || invite?.id !== peer.deviceId || invite.expiresAt <= Date.now()) throw new Error('配对码已失效。');
        const next = new Map([...devices].filter(([, device]) => device.expiresAt > Date.now()));
        if (next.size >= 12) throw new Error('设备已达上限，请在原主机移除一台。');
        const device: StoredDevice = { id: connectRandom(), secret: connectRandom(32), name: '手机浏览器',
          pairedAt: Date.now(), expiresAt: Date.now() + DEVICE_MS };
        next.set(device.id, device);
        save(next);
        lastPairing = { id: invite.id, deviceName: device.name };
        invite = undefined;
        peer.deviceId = device.id;
        peer.invite = false;
        result = { device: { id: device.id, secret: device.secret } };
      } else {
        const device = devices.get(peer.deviceId);
        if (!device || device.expiresAt <= Date.now()) throw new Error('配对已失效，请在原主机重新扫码。');
        result = await call(device, input);
      }
    } catch (error) {
      result = { error: error instanceof Error ? error.message : '原主机暂时无法处理请求。' };
    }
    send({ type: 'result', sequence, box: await sealConnect(peer.key, peer.context + ':result:' + sequence, result) });
  }

  function dispatch(peer: string, data: string | undefined, reply: (message: string) => void, current: () => boolean) {
    const last = queues.get(peer) ?? Promise.resolve();
    const next = last.then(() => {
      if (!current()) return;
      if (data === undefined) peers.delete(peer);
      else return receive(peer, JSON.parse(data), frame => reply(JSON.stringify(frame)));
    }).catch(() => {});
    queues.set(peer, next);
    void next.then(() => { if (queues.get(peer) === next) queues.delete(peer); });
  }

  function connect() {
    if (stopped) return;
    const url = new URL('/socket/' + hostId, origin);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const connection = new WebSocket(url, { headers: { Authorization: 'Bearer ' + hostKey } });
    socket = connection;
    connection.addEventListener('open', () => { delay = 1000; });
    connection.addEventListener('message', event => {
      if (typeof event.data !== 'string' || event.data.length > 512_000 || socket !== connection) return;
      try {
        const envelope = JSON.parse(event.data) as { peer: string; data?: string; closed?: boolean };
        if (!connectId.test(envelope.peer)) return;
        if (envelope.closed || typeof envelope.data === 'string') {
          dispatch(envelope.peer, envelope.closed ? undefined : envelope.data, data => {
            if (socket === connection && online()) connection.send(JSON.stringify({ peer: envelope.peer, data }));
          }, () => socket === connection);
        }
      } catch { /* Untrusted transport frame. */ }
    });
    connection.addEventListener('close', () => {
      if (socket !== connection) return;
      socket = undefined;
      peers.clear();
      queues.clear();
      if (!stopped) {
        retry = setTimeout(connect, delay).unref();
        delay = Math.min(30_000, delay * 2);
      }
    });
  }

  return {
    async start() {
      if (!configured || bridge || stopped) return;
      bridge = await openBridge();
      void notifyPending().catch(() => {});
      notificationTimer = setInterval(() => void notifyPending().catch(() => {}), 5000).unref();
      const config = clabTunnelConfig(dataDirectory);
      if (config) {
        tunnel = await startClabTunnel({
          config, assetsDirectory, origin, hostId,
          receive: (peer, data, reply) => dispatch(peer, data, reply, () => !stopped),
          disconnect: peer => dispatch(peer, undefined, () => {}, () => !stopped),
        });
      } else connect();
    },
    stop() {
      stopped = true;
      clearTimeout(retry);
      clearInterval(notificationTimer);
      socket?.close();
      tunnel?.stop();
      bridge?.close();
    },
  };
}
