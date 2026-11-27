/**
 * A2A 对端客户端。
 *
 * 只负责「探测 Agent Card」和「派一个远程任务并转发状态」。
 * 不进本机会话库：远程任务的对端记录由对端自己管理；本机 UI 只展示这次
 * 调用的过程与最终 artifact。
 */

import { randomUUID } from 'node:crypto';
import {
  ClientFactory,
  ClientFactoryOptions,
  JsonRpcTransportFactory,
  RestTransportFactory,
} from '@a2a-js/sdk/client';
import { Role, TaskState } from '@a2a-js/sdk';
import type {
  Artifact,
  Message,
  Part,
  Task,
  TaskArtifactUpdateEvent,
  TaskStatusUpdateEvent,
} from '@a2a-js/sdk';
import type { A2APeer, A2APeerCard } from './config.js';

export type RemoteTaskEvent =
  | { type: 'task'; taskId: string; state: string }
  | { type: 'status'; taskId: string; state: string; text?: string }
  | { type: 'artifact'; taskId: string; text: string; name?: string }
  | { type: 'done'; taskId: string; state: string; text: string };

export interface RemoteTaskInput {
  prompt: string;
  /** run_agent = 让对端 Agent 执行任务；knowledge_query = 只读检索对端知识库 */
  skill?: 'run_agent' | 'knowledge_query';
  agentId?: string;
  /** knowledge_query 的范围 */
  scope?: string;
  model?: string;
  cwd?: string;
  permissionMode?: string;
  title?: string;
  signal?: AbortSignal;
  onEvent?: (event: RemoteTaskEvent) => void;
}

function textOfMessage(message: Message | undefined): string {
  if (!message) return '';
  return (message.parts ?? [])
    .map(part => (part.content?.$case === 'text' ? part.content.value : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
}

function textOfParts(parts: Part[] | undefined): string {
  return (parts ?? [])
    .map(part => (part.content?.$case === 'text' ? part.content.value : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
}

function stateName(state: TaskState | undefined): string {
  switch (state) {
    case TaskState.TASK_STATE_SUBMITTED:
      return 'submitted';
    case TaskState.TASK_STATE_WORKING:
      return 'working';
    case TaskState.TASK_STATE_INPUT_REQUIRED:
      return 'input-required';
    case TaskState.TASK_STATE_COMPLETED:
      return 'completed';
    case TaskState.TASK_STATE_CANCELED:
      return 'canceled';
    case TaskState.TASK_STATE_FAILED:
      return 'failed';
    case TaskState.TASK_STATE_REJECTED:
      return 'rejected';
    case TaskState.TASK_STATE_AUTH_REQUIRED:
      return 'auth-required';
    default:
      return 'unknown';
  }
}

function isTerminal(state: string): boolean {
  return (
    state === 'completed' ||
    state === 'failed' ||
    state === 'canceled' ||
    state === 'rejected'
  );
}

/** 从 Agent Card 里摘出展示字段；不把整个 card 暴露到本机配置里。 */
export function summarizeAgentCard(raw: unknown): A2APeerCard {
  const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const name =
    typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : 'A2A Peer';
  const skills = Array.isArray(rec.skills)
    ? rec.skills
        .map(item => {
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
        .filter((s): s is NonNullable<typeof s> => !!s)
        .slice(0, 24)
    : [];
  return {
    name,
    description: typeof rec.description === 'string' ? rec.description : undefined,
    version: typeof rec.version === 'string' ? rec.version : undefined,
    skills,
  };
}

export async function fetchPeerCard(peer: A2APeer): Promise<A2APeerCard> {
  const url = `${peer.url}/.well-known/agent-card.json`;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (peer.token) headers.Authorization = `Bearer ${peer.token}`;
  const res = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`Agent Card 请求失败：HTTP ${res.status}`);
  }
  return summarizeAgentCard(await res.json());
}

function createClientFactory(): ClientFactory {
  return new ClientFactory(
    ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
      transports: [
        new JsonRpcTransportFactory(),
        new RestTransportFactory(),
      ],
    })
  );
}

/**
 * 派发一个远程任务。
 *
 * 返回值是最终文本；过程事件同时通过 onEvent 转发。远程任务失败时抛错，
 * 错误信息优先用对端返回的失败原因，避免只剩一个状态码。
 */
export async function sendRemoteTask(
  peer: A2APeer,
  input: RemoteTaskInput
): Promise<{ taskId: string; state: string; text: string }> {
  const prompt = input.prompt.trim();
  if (!prompt) throw new Error('任务内容不能为空');
  const skill = input.skill ?? 'run_agent';
  const agentId = (input.agentId ?? '').trim();
  if (skill === 'run_agent' && !agentId) throw new Error('对端 Agent 不能为空');

  const factory = createClientFactory();
  const client = await factory.createFromUrl(peer.url);
  const message: Message = {
    messageId: randomUUID(),
    role: Role.ROLE_USER,
    parts: [
      {
        content: { $case: 'text', value: prompt },
        metadata: undefined,
        filename: '',
        mediaType: 'text/plain',
      },
    ],
    taskId: '',
    contextId: '',
    extensions: [],
    metadata: {
      skill,
      ...(agentId ? { agentId } : {}),
      ...(input.scope ? { scope: input.scope } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
      title: input.title?.trim() || prompt.slice(0, 60),
    },
    referenceTaskIds: [],
  };

  const params = {
    tenant: '',
    message,
    configuration: undefined,
    metadata: {},
  };
  const serviceParameters = peer.token
    ? { Authorization: `Bearer ${peer.token}` }
    : undefined;

  let taskId = '';
  let lastState = 'unknown';
  let lastText = '';
  let failureText = '';
  let finalText = '';

  const stream = client.sendMessageStream(params, {
    serviceParameters,
    signal: input.signal,
  });
  try {
    for await (const event of stream) {
    const payload = event.payload;
    if (!payload) continue;

    if (payload.$case === 'task') {
      const task = payload.value as Task;
      taskId = task.id || taskId;
      lastState = stateName(task.status?.state);
      input.onEvent?.({ type: 'task', taskId, state: lastState });
      const text = textOfMessage(task.status?.message);
      if (text) {
        lastText = text;
        input.onEvent?.({ type: 'status', taskId, state: lastState, text });
      }
      for (const artifact of task.artifacts ?? []) {
        const artifactText = artifactTextOf(artifact);
        if (artifactText) {
          finalText = artifactText;
          input.onEvent?.({
            type: 'artifact',
            taskId,
            text: artifactText,
            name: artifact.name,
          });
        }
      }
      continue;
    }

    if (payload.$case === 'statusUpdate') {
      const update = payload.value as TaskStatusUpdateEvent;
      taskId = update.taskId || taskId;
      lastState = stateName(update.status?.state);
      const text = textOfMessage(update.status?.message);
      if (text) {
        lastText = text;
        if (lastState === 'failed' || lastState === 'canceled' || lastState === 'rejected' || lastState === 'auth-required') {
          failureText = text;
        }
      }
      input.onEvent?.({ type: 'status', taskId, state: lastState, text });
      if (isTerminal(lastState)) continue;
    }

    if (payload.$case === 'artifactUpdate') {
      const update = payload.value as TaskArtifactUpdateEvent;
      taskId = update.taskId || taskId;
      const text = artifactTextOf(update.artifact);
      if (text) {
        finalText = update.append ? `${finalText}${text}` : text;
        input.onEvent?.({
          type: 'artifact',
          taskId,
          text: finalText,
          name: update.artifact?.name,
        });
      }
      continue;
    }

    if (payload.$case === 'message') {
      const text = textOfMessage(payload.value as Message);
      if (text) {
        lastText = text;
        input.onEvent?.({ type: 'status', taskId, state: lastState, text });
      }
    }
  }
  } finally {
    // 本机停止等待 / 浏览器断开时，显式通知对端取消，而不是把任务丢在
    // 对端继续跑。失败不改变本地取消结果。
    if (input.signal?.aborted && taskId) {
      void client
        .cancelTask(
          { tenant: '', id: taskId, metadata: {} },
          { serviceParameters }
        )
        .catch(() => {
          /* 对端可能已经完成或已断开 */
        });
    }
  }

  if (lastState === 'completed') {
    return { taskId, state: lastState, text: finalText || lastText };
  }
  if (lastState === 'failed' || lastState === 'canceled' || lastState === 'rejected') {
    throw new Error(
      failureText || lastText || `远程任务${lastState === 'canceled' ? '已取消' : '失败'}（${lastState}）`
    );
  }
  if (input.signal?.aborted) throw new Error('远程任务已取消');
  if (lastState === 'auth-required') {
    throw new Error(failureText || '对端要求重新认证；请检查配对令牌');
  }
  // 流结束但没有终态：不假装成功。
  throw new Error(
    failureText ||
      (lastState === 'input-required'
        ? '对端要求补充输入；当前节点暂不支持远程交互式追问'
        : `远程任务未完成（${lastState}）`)
  );
}

function artifactTextOf(artifact: Artifact | undefined): string {
  if (!artifact) return '';
  return textOfParts(artifact.parts);
}
