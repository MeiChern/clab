/**
 * 自动反思（S4）：会话收尾后，把本轮对话蒸馏成记忆候选。
 *
 * 之前反思只能手动点按钮；这里在「单聊/群聊一轮完成」后按会话防抖调度：
 *   1. 先 importOwn() 把本应用会话同步进账本（ChatMem 索引也依赖它）；
 *   2. 再对**这一个会话**跑 reflector（候选带证据，仍需治理台审批）。
 *
 * 边界：
 *   - 防抖：同一会话连续多轮只反思一次（默认 20s，env 可调）；
 *   - 静默失败：反思是后台增强，任何异常都不能冒到对话链路；
 *   - 开关：`CLAB_AUTO_REFLECT=0` 关闭；`CLAB_AUTO_REFLECT_DELAY_MS` 调整延迟。
 */

import { reflect } from './reflector.js';
import { importOwn } from '../library/importers.js';

const timers = new Map<string, ReturnType<typeof setTimeout>>();

function delayMs(): number {
  const raw = Number(process.env.CLAB_AUTO_REFLECT_DELAY_MS);
  return Number.isFinite(raw) && raw >= 500 ? Math.min(raw, 10 * 60 * 1000) : 20_000;
}

/** 调度一次（防抖）自动反思。传 sessionId 只反思该会话。 */
export function scheduleAutoReflect(sessionId: string): void {
  if (!sessionId) return;
  if (process.env.CLAB_AUTO_REFLECT === '0') return;
  const prev = timers.get(sessionId);
  if (prev) clearTimeout(prev);
  const t = setTimeout(() => {
    timers.delete(sessionId);
    try {
      importOwn();
      const summary = reflect({ convKey: `own:${sessionId}` });
      if (summary.candidates > 0 || summary.conflicts > 0) {
        console.log(
          `[Reflect] 自动反思 ${sessionId.slice(0, 8)}：候选 ${summary.candidates}，冲突 ${summary.conflicts}，${summary.elapsedMs}ms`
        );
      }
    } catch (err) {
      console.warn('[Reflect] 自动反思失败（忽略）:', (err as Error).message);
    }
  }, delayMs());
  // 后台计时器不阻塞进程退出（harness 收口时不应等它）
  (t as { unref?: () => void }).unref?.();
  timers.set(sessionId, t);
}

/** 进程收口时清掉未触发的计时器（测试/热重启用） */
export function resetAutoReflect(): void {
  for (const t of timers.values()) clearTimeout(t);
  timers.clear();
}
