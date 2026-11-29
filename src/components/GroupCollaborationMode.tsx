import { useState } from 'react';
import { AtSign, ClipboardCheck, Columns2, FlaskConical, GitCompareArrows, GitFork, ListChecks, MessageSquare, Route, ScanEye, Workflow } from 'lucide-react';
import { ORCHESTRATION_MODES } from '../../shared/orchestration';
import { groupModeSkill } from '../group-mode-skills';
import { ORCHESTRATION_META, type OrchestrationMode } from '../types';
import { EnumSelect } from './EnumSelect';
import { SettingDisclosure } from './SettingDisclosure';

const modeIcons = {
  dispatch: Route, leader: GitFork, broadcast: Columns2, supervisor: ClipboardCheck, research: FlaskConical,
  'ai-cross': GitCompareArrows, 'blind-review': ScanEye, review: ListChecks, relay: Workflow, debate: MessageSquare, mention: AtSign,
};

const options = ORCHESTRATION_MODES.map(value => ({
  value, label: ORCHESTRATION_META[value].label,
  hint: groupModeSkill(value)?.description ?? ORCHESTRATION_META[value].description,
  Icon: modeIcons[value],
}));

export function GroupCollaborationMode({ mode, onChange }: {
  mode: OrchestrationMode;
  onChange: (mode: OrchestrationMode) => void;
}) {
  const [preview, setPreview] = useState<OrchestrationMode | null>(null);
  const candidate = preview ?? mode;
  const skill = groupModeSkill(candidate);

  return <section aria-label="协作模式" className="clab-setting-surface">
    <div className="clab-setting-row">
      <div className="clab-setting-row__text">
        <h3 className="clab-setting-row__heading">协作模式</h3>
        <p className="clab-setting-row__hint">{skill?.description ?? ORCHESTRATION_META[candidate].description}</p>
      </div>
      <div className="clab-setting-row__control">
        <EnumSelect label="协作模式" size="compact" showHints value={candidate} options={options} onChange={setPreview}
          triggerAttrs={{ 'data-orchestration-menu': '' }} />
      </div>
    </div>
    {!!skill?.sections.length && <SettingDisclosure className="px-1" label="查看模式规则">
      <dl className="space-y-2 text-caption text-[var(--td-text-color-secondary)]" data-group-mode-skill={skill.name}>
        {skill.sections.map(section => <div key={section.title}>
          <dt className="font-medium text-[var(--td-text-color-primary)]">{section.title}</dt>
          <dd className="mt-0.5 whitespace-pre-line leading-relaxed">{section.instruction}</dd>
        </div>)}
      </dl>
    </SettingDisclosure>}
    {candidate !== mode && <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tc-edge)] px-3.5 py-2">
      <span className="text-caption text-[var(--td-text-color-secondary)]">当前使用 {ORCHESTRATION_META[mode].label}</span>
      <div className="flex gap-2">
        <button type="button" className="tc-btn-secondary" onClick={() => setPreview(null)}>取消</button>
        <button type="button" className="tc-btn-brand" onClick={() => { onChange(candidate); setPreview(null); }}>切换模式</button>
      </div>
    </div>}
  </section>;
}
