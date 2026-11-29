/**
 * 后台任务轮询（A36）。
 *
 * 从 RunHub 获取所有仍在执行的轮次，供会话列表显示运行状态。
 *
 * ## 为什么是轮询而不是 SSE
 *
 * 这是**全局**状态，而 SSE 是「一轮一条流」—— 想用事件推，就得再开一条
 * 全局广播通道，还要处理它自己的断线重连。而它的时效性要求很低：
 * 用户需要知道的是「还有东西在跑」，晚 5 秒完全无所谓。
 * 用 5 秒轮询换掉一整套推送基础设施，是这笔交易里明显划算的一边。
 *
 * 页面不可见时跳过请求（`document.hidden`）：后台标签页每 5 秒打一次
 * 接口，在只有本地服务的场景下纯属浪费。
 *
 * ## 例外：用户主动停止之后不能等 5 秒
 *
 * 「晚 5 秒无所谓」只对**别的会话自己开始跑**成立。用户刚点完停止、马上
 * 切到另一个会话时，会话列表应及时移除已停止的运行状态。
 * 所以停止后由 `notifyRunsChanged()` 立刻补拉一次，不等轮询。
 */

import { useEffect, useState } from 'react';
import { api } from '../api';

export interface BackgroundTask {
  runId: string;
  sessionId?: string;
  agentId?: string;
  startedAt: number;
}

interface BackgroundActivity {
  runs: BackgroundTask[];
  researchSessionIds: string[];
  status: 'loading' | 'ready' | 'error';
}

const POLL_MS = 5000;
const NO_BACKGROUND_TASKS: BackgroundTask[] = [];

/** 停止一轮之后广播：让所有挂着本 hook 的地方立即重拉 */
const RUNS_CHANGED_EVENT = 'clab:runs-changed';

export function notifyRunsChanged(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(RUNS_CHANGED_EVENT));
}

export function useBackgroundActivity(includeResearch = false) {
  const [activity, setActivity] = useState<BackgroundActivity>({
    runs: [], researchSessionIds: [], status: 'loading',
  });

  useEffect(() => {
    let alive = true;
    let latestRequest = 0;

    const tick = async () => {
      if (document.hidden) return;
      const request = ++latestRequest;
      try {
        const res = await api.get(includeResearch ? '/api/runs/active?research=1' : '/api/runs/active');
        if (!res.ok) throw new Error(String(res.status));
        const data = (await res.json()) as { runs?: BackgroundTask[]; researchSessionIds?: string[] };
        if (!Array.isArray(data?.runs)) throw new Error('Invalid run list');
        if (!alive || request !== latestRequest) return;
        const runs = data.runs;
        const researchSessionIds = includeResearch && Array.isArray(data.researchSessionIds) ? data.researchSessionIds : [];
        setActivity(previous => {
          const sameRuns = previous.runs.length === runs.length && previous.runs.every((run, index) => {
            const next = runs[index];
            return run.runId === next.runId && run.sessionId === next.sessionId &&
              run.agentId === next.agentId && run.startedAt === next.startedAt;
          });
          const sameResearch = previous.researchSessionIds.length === researchSessionIds.length &&
            previous.researchSessionIds.every((id, index) => id === researchSessionIds[index]);
          return sameRuns && sameResearch && previous.status === 'ready'
            ? previous : { runs, researchSessionIds, status: 'ready' };
        });
      } catch {
        if (alive && request === latestRequest) {
          setActivity(previous => previous.status === 'error' ? previous : { ...previous, status: 'error' });
        }
      }
    };

    /**
     * 停止后的立即重拉。
     *
     * 拉两次而不是一次：`stop` 请求是 fire-and-forget（界面要立刻收，
     * 不能被一次网络往返拖住），服务端收到后还要收尾落库才发 `run_end`。
     * 所以立刻拉那次很可能仍拿到「还没结束」的快照 —— 600ms 后这次才是准的。
     * 两次都是幂等的只读请求，代价可以忽略。
     */
    const onChanged = () => {
      void tick();
      setTimeout(() => {
        if (alive) void tick();
      }, 600);
    };

    void tick();
    const timer = setInterval(tick, POLL_MS);
    window.addEventListener(RUNS_CHANGED_EVENT, onChanged);
    document.addEventListener('visibilitychange', tick);

    return () => {
      alive = false;
      clearInterval(timer);
      window.removeEventListener(RUNS_CHANGED_EVENT, onChanged);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [includeResearch]);

  return activity;
}

export function useBackgroundTasks(): BackgroundTask[] {
  const { runs, status } = useBackgroundActivity();
  return status === 'error' ? NO_BACKGROUND_TASKS : runs;
}
