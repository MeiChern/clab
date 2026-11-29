import clabAssistantLogo from '../assets/agent-logos/clab-assistant.svg';
import { AgentAvatar } from './AgentAvatar';

export function ClabAvatar({ name }: { name: string }) {
  return <AgentAvatar name={name} src={clabAssistantLogo} showTooltip={false} />;
}
