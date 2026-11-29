import {
  MessageCircle,
  Users,
  Settings,
  FolderKanban,
  Database,
  Lightbulb,
  BarChart3,
  Inbox,
} from 'lucide-react';
import type { ReactElement } from 'react';
import { Tooltip } from 'tdesign-react';
import { useTranslation } from '../i18n';
import { ExtensionIcon } from './ExtensionIcon';

export type NavKey = 'chats' | 'projects' | 'memory' | 'insights' | 'contacts' | 'extensions' | 'attention';

function NavHint({ label, children }: { label: string; children: ReactElement }) {
  return <Tooltip content={label} placement="right" attach="body" delay={[130, 0]} zIndex={45}
    showArrow={false} overlayClassName="tc-nav-tooltip">
    {children}
  </Tooltip>;
}

interface NavRailProps {
  active: NavKey | 'settings';
  onNavigate: (key: NavKey) => void;
  onOpenSettings: () => void;
  onOpenKnowledge: () => void;
  knowledgeDisabled?: boolean;
  compact?: boolean;
  attentionCount?: number;
}

export function NavRail({
  active,
  onNavigate,
  onOpenSettings,
  onOpenKnowledge,
  knowledgeDisabled = false,
  compact = false,
  attentionCount = 0,
}: NavRailProps) {
  const { t } = useTranslation();
  const navigationGroups: Array<Array<{ key: NavKey; icon: typeof MessageCircle; label: string }>> = [
    [
      { key: 'chats', icon: MessageCircle, label: t('nav.chats') },
      { key: 'attention', icon: Inbox, label: t('nav.attention') },
      { key: 'projects', icon: FolderKanban, label: t('nav.projects') },
      { key: 'contacts', icon: Users, label: t('nav.contacts') },
    ],
    [
      { key: 'memory', icon: Lightbulb, label: t('nav.memory') },
      { key: 'insights', icon: BarChart3, label: t('nav.insights') },
      { key: 'extensions', icon: ExtensionIcon, label: t('nav.extensions') },
    ],
  ];
  const buttonClass = `tc-nav-control flex w-11 shrink-0 items-center justify-center rounded-[10px] ${compact ? 'h-11' : 'h-10'}`;

  return (
    <nav
      data-nav-rail
      className={`flex shrink-0 flex-col items-center overflow-y-auto py-2 ${compact ? 'w-[48px]' : 'w-[56px]'}`}
    >
      {navigationGroups.map(items => (
        <div className="tc-nav-group flex flex-col items-center gap-1" key={items[0].key}>
          {items.map(({ key, icon: Icon, label }) => (
            <NavHint label={label} key={key}>
              <button
                type="button"
                onClick={() => onNavigate(key)}
                aria-label={key === 'attention' && attentionCount ? `${label} · ${attentionCount}` : label}
                aria-current={active === key ? 'page' : undefined}
                className={`${buttonClass} relative`}
              >
                <Icon aria-hidden="true" />
                {key === 'attention' && attentionCount > 0 && <span aria-hidden="true"
                  className="absolute right-0.5 top-0.5 min-w-4 rounded-full bg-[var(--tc-sidebar-accent)] px-0.5 text-caption font-semibold leading-4 text-[var(--td-text-color-anti)]">
                  {attentionCount > 99 ? '99+' : attentionCount}
                </span>}
              </button>
            </NavHint>
          ))}
        </div>
      ))}

      <div className="mt-auto flex flex-col items-center gap-1 pt-3">
        <NavHint label={t(knowledgeDisabled ? 'nav.knowledgeDisabled' : 'nav.knowledge')}>
          <span className={knowledgeDisabled ? 'inline-flex cursor-not-allowed' : 'inline-flex'}>
            <button
              type="button"
              onClick={onOpenKnowledge}
              disabled={knowledgeDisabled}
              aria-label={t('nav.knowledge')}
              aria-description={knowledgeDisabled ? t('nav.knowledgeDisabled') : undefined}
              data-nav-knowledge
              className={`${buttonClass} disabled:pointer-events-none`}
            >
              <Database aria-hidden="true" />
            </button>
          </span>
        </NavHint>
        <NavHint label={t('nav.settings')}>
          <button
            type="button"
            onClick={onOpenSettings}
            aria-label={t('nav.settings')}
            aria-current={active === 'settings' ? 'page' : undefined}
            className={buttonClass}
          >
            <Settings aria-hidden="true" />
          </button>
        </NavHint>
      </div>
    </nav>
  );
}
