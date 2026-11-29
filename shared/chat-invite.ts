interface InviteAgent {
  id: string;
  name: string;
}

export function parseChatInvite(text: string, agents: InviteAgent[]) {
  const match = /^(?:(?:请\s*)?(?:把|让|邀请|拉)\s*|请\s*)([^\n，,。！？?]{1,60}?)\s*(?:也\s*)?(?:拉进来|加进来|(?:拉进|加到)(?:这个群里?|当前对话)|加入(?:群聊|这个群|当前对话|这个对话)?|进来)(?=$|[\s，,。！!；;：:]|(?:帮|来|并|一起|接着|继续|复核|审查))(.*)$/u.exec(text.trim());
  if (!match || /[?？]$|(?:可以吗|好吗|行吗|能吗)[。！!]*$/.test(text.trim())) return;
  const normalize = (value: string) => value.trim().replace(/^@\s*/, '').toLowerCase();
  const name = normalize(match[1]);
  const matched = agents.filter(agent => [agent.id, agent.name].some(alias => normalize(alias) === name));
  if (!matched.length && !/^@|^[a-z][\w .-]*$/i.test(match[1].trim())) return;
  if (matched.length !== 1) return { prompt: '', agentId: undefined };
  return { agentId: matched[0].id, prompt: match[2].replace(/^[\s，,。！!；;：:]+/, '').trim() };
}
