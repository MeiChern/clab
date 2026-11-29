import { useSyncExternalStore } from 'react';

export interface ComposerPick { token: string; id: string; title: string }
const bySession = new Map<string, readonly ComposerPick[]>();
const empty: readonly ComposerPick[] = [];
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export function composerPicks(sessionId?: string | null) { return (sessionId && bySession.get(sessionId)) || empty; }
export function useComposerPicks(sessionId?: string | null) {
  return useSyncExternalStore(subscribe, () => composerPicks(sessionId));
}
function replace(sessionId: string, picks: readonly ComposerPick[]) {
  if (picks.length) bySession.set(sessionId, picks);
  else bySession.delete(sessionId);
  listeners.forEach(notify => notify());
}
export function addComposerPicks(sessionId: string, picks: ComposerPick[]) {
  const combined = new Map(composerPicks(sessionId).map(p => [p.id, p]));
  for (const pick of picks) combined.set(pick.id, pick);
  if (combined.size > 8) return false;
  replace(sessionId, [...combined.values()]);
  return true;
}
export function removeComposerPicks(sessionId: string, tokens: string[]) {
  replace(sessionId, composerPicks(sessionId).filter(p => !tokens.includes(p.token)));
}
