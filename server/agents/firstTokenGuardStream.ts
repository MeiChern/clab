/**
 * 全通道首字护栏。初始化、用量和原始协议事件继续透传。
 * 正文、思考、工具、审批或完成状态到达后解除计时，保留合法的长任务间隔。
 * 超时交给既有的聊天收尾链路，统一下发错误和 run_end。
 */
import type { AgentEvent } from './types.js';
import { FIRST_TOKEN_TIMEOUT, FirstTokenGuard } from './adapters/firstTokenGuard.js';
import { linkAbort } from './channel.js';

const CANCELLED = Symbol('first-response-cancelled');

function hasResponse(event: AgentEvent): boolean {
  switch (event.type) {
    case 'text':
      return !!event.content.trim();
    case 'thinking':
      return event.redacted === true || !!event.content.trim();
    case 'tool':
    case 'tool_output':
    case 'tool_result':
    case 'artifact':
    case 'permission_request':
    case 'done':
    case 'error':
      return true;
    default:
      return false;
  }
}
export function guardTimeoutMessage(ms: number): string {
  return `回复超时：等待 ${Math.round(ms / 1000)} 秒仍未收到回复或任务进展，已停止等待。可直接重发。`;
}

export function withFirstTokenGuard(
  open: (signal: AbortSignal) => AsyncIterable<AgentEvent>,
  { signal, timeoutMs }: { signal?: AbortSignal; timeoutMs?: number } = {},
): AsyncIterable<AgentEvent> {
  return {
    async *[Symbol.asyncIterator]() {
      if (signal?.aborted) return;
      const guard = new FirstTokenGuard(timeoutMs);
      const controller = new AbortController();
      const adapterSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      let unlinkAbort = () => {};
      const cancelled = new Promise<typeof CANCELLED>(resolve => {
        unlinkAbort = linkAbort(signal, () => resolve(CANCELLED));
      });
      let it: AsyncIterator<AgentEvent> | undefined;
      let waiting = true;
      let completed = false;
      try {
        it = open(adapterSignal)[Symbol.asyncIterator]();
        for (;;) {
          const step = await (waiting ? Promise.race([it.next(), guard.timeout, cancelled]) : it.next());
          if (step === CANCELLED || (waiting && signal?.aborted)) return;
          if (step === FIRST_TOKEN_TIMEOUT) throw new Error(guardTimeoutMessage(guard.ms));
          if (step.done) {
            completed = true;
            return;
          }
          if (waiting && hasResponse(step.value)) {
            waiting = false;
            guard.disarm();
            unlinkAbort();
          }
          yield step.value;
        }
      } finally {
        guard.disarm();
        unlinkAbort();
        if (!completed) {
          // Cancel the adapter's pending read while preserving the caller's timeout error status.
          controller.abort();
          void Promise.resolve().then(() => it?.return?.()).catch(() => {});
        }
      }
    },
  };
}
