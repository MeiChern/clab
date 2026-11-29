import type { OrchestrationMode } from '../shared/orchestration';
import { parseGroupModeSkill } from '../shared/group-mode-skills';

const sources = import.meta.glob<string>('../skills/group-chat/*/SKILL.md', { query: '?raw', import: 'default', eager: true });

export function groupModeSkill(mode: OrchestrationMode) {
  return parseGroupModeSkill(sources[`../skills/group-chat/${mode}/SKILL.md`]);
}
