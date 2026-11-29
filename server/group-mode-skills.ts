import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OrchestrationMode } from '../shared/orchestration.js';
import { parseGroupModeSkill } from '../shared/group-mode-skills.js';

const skillDir = typeof __dirname === 'string' ? join(__dirname, 'group-chat-skills')
  : fileURLToPath(new URL('../skills/group-chat/', import.meta.url));

export function loadGroupModeSkill(mode: OrchestrationMode) {
  return parseGroupModeSkill(readFileSync(join(skillDir, mode, 'SKILL.md'), 'utf8'));
}
