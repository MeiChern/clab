import { useId, type ReactNode } from 'react';
import { ChevronRight, type LucideIcon } from 'lucide-react';
import './group-work-settings.css';

export function GroupSettingDisclosure({ icon: Icon, label, value, open, onToggle, children }: {
  icon: LucideIcon;
  label: string;
  value?: string;
  open: boolean;
  onToggle: (open: boolean) => void;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <div>
      <button type="button" className="group-setting-row" aria-expanded={open} aria-controls={id}
        onClick={() => onToggle(!open)}>
        <Icon size={16} aria-hidden="true" />
        <span>{label}</span>
        {value && <small>{value}</small>}
        <ChevronRight size={14} aria-hidden="true" className="group-setting-chevron" />
      </button>
      <div id={id} className="group-setting-content space-y-2" hidden={!open}>
        {open && children}
      </div>
    </div>
  );
}
