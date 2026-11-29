import { useState } from 'react';
import { CalendarClock, Wrench } from 'lucide-react';
import { isGroupReviewMode } from '../../shared/orchestration';
import type { OrchestrationMode } from '../types';
import { setGroupWorktree, useGroupWorktree } from '../sessionFlags';
import { GroupSettingDisclosure } from './GroupSettingDisclosure';
import { GroupWorkspaceSetting } from './GroupWorkspaceSetting';
import { ImReplyBinding } from './ImReplyBinding';
import { EnumSelect } from './EnumSelect';
import { KbScopeChip } from './kb/KbScopeChip';
import './group-work-settings.css';

interface GroupWorkSettingsProps {
  sessionId: string;
  title: string;
  orchestration: OrchestrationMode;
  cwd?: string;
  onSaveCwd: (cwd: string) => Promise<void>;
  onOpenSchedules: () => void;
  onOpenKnowledge?: () => void;
}

export function GroupWorkSettings({
  sessionId, title, orchestration, cwd, onSaveCwd, onOpenSchedules, onOpenKnowledge,
}: GroupWorkSettingsProps) {
  const [moreOpen, setMoreOpen] = useState(false);
  const worktree = useGroupWorktree(sessionId);

  return <>
    <GroupWorkspaceSetting cwd={cwd} onSave={onSaveCwd}>
      {orchestration !== 'research' && orchestration !== 'ai-cross' && !isGroupReviewMode(orchestration) && <div className="group-setting-content border-t border-[var(--tc-divider)]">
        <p className="font-medium text-[var(--td-text-color-primary)]">并行写代码时分开目录</p>
        <p className="mt-1">在 Git 项目里，每位并行工作的 Agent 可使用独立目录。</p>
        {cwd && <div className="mt-2 flex items-center justify-between gap-2">
          <span>独立目录</span>
          <EnumSelect label="并行写代码时分开目录" size="compact" triggerAttrs={{ 'data-chat-worktree': '' }}
            value={worktree === undefined ? 'auto' : worktree ? 'on' : 'off'}
            onChange={value => setGroupWorktree(sessionId, value === 'auto' ? undefined : value === 'on')}
            options={[{ value: 'auto', label: '自动' }, { value: 'on', label: '开启' }, { value: 'off', label: '关闭' }]} />
        </div>}
      </div>}
    </GroupWorkspaceSetting>
    <KbScopeChip sessionId={sessionId} sessionTitle={title} onBeforeOpen={onOpenKnowledge} settingsRow />
    <GroupSettingDisclosure icon={Wrench} label="更多工具" open={moreOpen} onToggle={setMoreOpen}>
      <button type="button" className="group-setting-row" onClick={onOpenSchedules} data-group-schedule>
        <CalendarClock size={16} aria-hidden="true" /><span>本群定时任务</span>
      </button>
      <ImReplyBinding owner="session" id={sessionId} label="接入群聊助理" />
    </GroupSettingDisclosure>
  </>;
}
