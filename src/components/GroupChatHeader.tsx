import { useRef, useState, type ReactNode } from 'react';
import { Forward, Pencil, SlidersHorizontal } from 'lucide-react';
import { GroupAvatar } from './UserAvatar';
import { PanelHeader } from './PanelHeader';
import { TurnRecordsButton } from './TurnRecords';
import type { Message, RegisteredAgent } from '../types';
import { useTranslation } from '../i18n';

interface GroupChatHeaderProps {
  sessionId?: string;
  title: string;
  members: RegisteredAgent[];
  messages: readonly Message[];
  collaboration?: ReactNode;
  onlineCount: number;
  onRename: (title: string) => void;
  onShowAgentDetail: (agentId: string) => void;
  settingsOpen: boolean;
  onSettingsOpenChange: (open: boolean) => void;
  onBack?: () => void;
  groupAvatar?: string;
  groupAvatarImage?: string;
  onForward?: () => void;
}

export function GroupChatHeader({
  sessionId, title, members, messages, collaboration, onlineCount, onRename, onShowAgentDetail, settingsOpen,
  onSettingsOpenChange, onBack, groupAvatar, groupAvatarImage, onForward,
}: GroupChatHeaderProps) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const settled = useRef(false);

  function settleRename(save: boolean) {
    if (settled.current) return;
    settled.current = true;
    setEditing(false);
    const next = draft.trim();
    if (save && next && next !== title) onRename(next);
  }

  return (
    <PanelHeader
      compact
      rowClassName="chat-row group-chat-row"
      surface="content"
      onBack={onBack}
      backLabel="返回消息列表"
      leading={
        <GroupAvatar
          className="group-chat-header-avatar"
          avatar={groupAvatar}
          image={groupAvatarImage}
          members={members.map(({ id, name, icon, logoUrl, color }) => ({ id, name, icon, src: logoUrl, color }))}
          title={title}
          onMemberClick={onShowAgentDetail}
        />
      }
      title={editing ? (
        <input
          autoFocus
          value={draft}
          onChange={e => setDraft(e.target.value)}
          onKeyDown={e => {
            if (e.key !== 'Enter' && e.key !== 'Escape') return;
            e.preventDefault();
            e.stopPropagation();
            settleRename(e.key === 'Enter');
          }}
          onBlur={() => settleRename(true)}
          aria-label="群聊名称"
          className="w-[180px] max-w-full rounded-md border border-[var(--td-brand-color)] bg-[var(--tc-surface-raised)] px-1.5 py-0.5 text-title-lg font-semibold outline-none"
        />
      ) : (
        <button
          type="button"
          onClick={() => {
            setDraft(title);
            settled.current = false;
            setEditing(true);
          }}
          title="点击修改群名"
          aria-label={`群名：${title}，${members.length} 人，${onlineCount} 在线，点击修改`}
          className="group/name group-chat-name flex min-w-0 max-w-full items-center gap-2 rounded-md px-1 py-0.5 text-left hover:bg-[var(--tc-hover-chrome)]"
        >
          <span className="min-w-0 max-w-full truncate" title={title}>{title}</span>
          <span data-chat-status data-online={onlineCount > 0} className="group-chat-status"
            title={`${members.length} 位群成员，${onlineCount} 位在线`}>
            <span>{members.length} 人</span>
            <span className="group-chat-online">{onlineCount} 在线</span>
          </span>
          <Pencil size={12} aria-hidden="true" className="shrink-0 text-[var(--td-text-color-placeholder)] opacity-0 group-hover/name:opacity-100" />
        </button>
      )}
      actions={
        <>
        {collaboration}
        {sessionId && <TurnRecordsButton key={`records-${sessionId}`} sessionId={sessionId} group={{ messages, members }} />}
        {onForward && <button type="button" className="tc-pane-button" data-chat-handoff
          aria-label={t('chat.handoff')} title={t('chat.handoff')} onClick={onForward}>
          <Forward size={16} strokeWidth={1.75} aria-hidden="true" />
        </button>}
        <button
          type="button"
          onClick={() => onSettingsOpenChange(!settingsOpen)}
          data-chat-more
          title="群聊设置"
          aria-label="群聊设置"
          aria-expanded={settingsOpen}
          className="tc-pane-button aria-expanded:bg-[var(--tc-fill-selected)]"
        >
          <SlidersHorizontal size={16} strokeWidth={1.75} aria-hidden="true" />
        </button>
        </>
      }
    />
  );
}
