/**
 * 用户资料（昵称 + 头像）的**前端**部分。
 *
 * 事实来源在服务端（`server/user-profile.ts`）—— 因为「昵称要被 Agent 认识」
 * 要求它是一个服务端拼 systemPrompt 时能读到的值。这里负责：
 *   1. 拉取 / 保存（`loadUserProfile` / `saveUserProfile`）；
 *   2. 订阅（`useUserProfile`，与 sessionFlags 同一套 useSyncExternalStore）；
 *
 * ## 为什么要一个模块级 store 而不是 App state
 *
 * 头像出现在会话列表、群设置、设置页三个地方，昵称还要给输入框的 @ 提示用。
 * 一层层传 props 会漏；用 useSyncExternalStore 订阅一个模块快照，
 * 任何一处改了另外两处立刻跟上（sessionFlags / agentRemarks 同一套路）。
 */

import { useSyncExternalStore } from 'react';
import { api } from './api';

export interface UserProfile {
  nickname: string;
  avatar: string;
  /**
   * A160：上传的图片头像（`/api/avatars/<file>`），空串 = 没上传。
   * 优先级：图片 > 预设 > 默认螃蟹头像。移除图片后回到预设，
   * 所以这里**不会**把 avatar 清掉。
   */
  avatarImage: string;
}

const EMPTY: UserProfile = { nickname: '', avatar: '', avatarImage: '' };

// ── 模块级快照（useSyncExternalStore 要求「每次写入换新对象」）─────────────

let snapshot: UserProfile = { ...EMPTY };
let inflight: Promise<UserProfile> | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const fn of listeners) fn();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  // 第一次有人订阅时拉一次。放在这里而不是模块顶层，是为了让
  // 「只渲染不读资料」的页面（例如纯静态的关于页）不打这个请求。
  if (listeners.size === 1) void loadUserProfile();
  return () => {
    listeners.delete(fn);
  };
}

const getSnapshot = (): UserProfile => snapshot;

/** 从服务端拉一次。并发调用共用同一次请求 */
export async function loadUserProfile(): Promise<UserProfile> {
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const res = await api.get('/api/user-profile');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      snapshot = {
        nickname: typeof data?.nickname === 'string' ? data.nickname : '',
        avatar: typeof data?.avatar === 'string' ? data.avatar : '',
        avatarImage: typeof data?.avatarImage === 'string' ? data.avatarImage : '',
      };
    } catch {
      // 拉不到就当没有资料：不给默认昵称，也不阻塞界面
      snapshot = { ...EMPTY };
    } finally {
      inflight = null;
    }
    emit();
    return snapshot;
  })();
  return inflight;
}

/** 改昵称 / 头像。乐观更新（界面立刻变），失败时回滚并抛出 */
export async function saveUserProfile(patch: Partial<UserProfile>): Promise<UserProfile> {
  const prev = snapshot;
  snapshot = { ...snapshot, ...patch };
  emit();
  try {
    const res = await api.put('/api/user-profile', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    snapshot = {
      nickname: typeof data?.nickname === 'string' ? data.nickname : '',
      avatar: typeof data?.avatar === 'string' ? data.avatar : '',
      avatarImage: typeof data?.avatarImage === 'string' ? data.avatarImage : '',
    };
    emit();
    return snapshot;
  } catch (err) {
    snapshot = prev;
    emit();
    throw err;
  }
}

/** 组件订阅用 */
export function useUserProfile(): UserProfile {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** 只拿昵称的便捷读法（很多地方只需要这一个值） */
export function useUserNickname(): string {
  return useUserProfile().nickname;
}

/** 命令式读取当前昵称（非 Hook 场景，比如拼 @ 提示） */
export function userNicknameNow(): string {
  return snapshot.nickname;
}
