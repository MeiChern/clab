/**
 * S5/P2：Run 检查点写入器。
 *
 * 在群聊编排的每个关键相位（一次汇报、收口）调用：把「当时的黑板版本、
 * 信封数、消息数」打成快照。fork 接口按这个快照截断复制，实现「从第 k 步分叉」。
 *
 * 边界：写失败静默（审计增强不能拖累对话）。
 */

import {
  countAgentMessages,
  countMessages,
  getLatestGroupState,
  insertRunCheckpoint,
} from './db.js';

export function writeRunCheckpoint(
  sessionId: string,
  input: {
    label: string;
    phase?: string | null;
    agentId?: string | null;
    status?: string | null;
    state?: unknown;
  }
): void {
  try {
    const latest = getLatestGroupState(sessionId);
    insertRunCheckpoint({
      sessionId,
      label: input.label,
      phase: input.phase ?? null,
      agentId: input.agentId ?? null,
      status: input.status ?? null,
      blackboardVersion: latest?.version ?? 0,
      envelopeCount: countAgentMessages(sessionId),
      messageCount: countMessages(sessionId),
      state: input.state,
    });
  } catch (err) {
    console.warn('[Checkpoint] 写入失败（忽略）:', (err as Error).message);
  }
}
