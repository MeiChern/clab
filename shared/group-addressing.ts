export interface GroupReplyTarget {
  agentId: string;
  modelId?: string;
}

/** 只移除开头真正属于本群的 @ 称呼，支持显示名中的空格。 */
export function stripLeadingGroupMentions(prompt: string, names: string[]): string {
  const text = prompt.trimStart();
  if (!/^[@＠]/u.test(text)) return text;
  const known = [...new Set(names.map(name => name.trim()).filter(Boolean))]
    .sort((a, b) => b.length - a.length)
    .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!known.length) return text;
  const prefix = new RegExp(`^(?:[@＠]\\s*(?:${known.join('|')})(?![\\w-])[\\s,，:：]*)+`, 'iu');
  return text.replace(prefix, '');
}

export function extractMentioned(
  prompt: string,
  members: string[],
  displayName: (id: string) => string,
): string[] {
  const text = prompt.replace(/^```[^\n]*\n[\s\S]*?(?:^```[^\n]*$|(?![\s\S]))|^\s*>[^\n]*|\x60[^\x60\n]+\x60/gm, '');
  return members.filter(id => [id, displayName(id)].some(name => {
    if (!name.trim()) return false;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<![\\w.+%@/-])[@＠]\\s*${escaped}(?![\\w-])`, 'i').test(text);
  }));
}

export function groupReplyTargets<M extends { id: string; name: string }>(
  prompt: string, members: M[],
): M[] {
  const names = new Map(members.map(member => [member.id, member.name]));
  const ids = new Set(extractMentioned(prompt, [...names.keys()], id => names.get(id) ?? id));
  return members.filter(member => ids.has(member.id));
}
