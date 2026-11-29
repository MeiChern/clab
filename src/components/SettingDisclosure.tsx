import type { ComponentPropsWithoutRef, ReactNode } from 'react';
import { ChevronRight, type LucideIcon } from 'lucide-react';
import '../settings-select.css';

export function SettingDisclosure({ label, icon: Icon, className = '', children, ...props }: ComponentPropsWithoutRef<'details'> & {
  label: ReactNode;
  icon?: LucideIcon;
}) {
  return <details {...props} className={`clab-setting-disclosure ${className}`}>
    <summary>
      {Icon && <Icon size={15} aria-hidden="true" className="clab-setting-disclosure__chevron" />}
      <span className="clab-setting-disclosure__label">{label}</span>
      <ChevronRight size={14} aria-hidden="true" className="clab-setting-disclosure__chevron" />
    </summary>
    <div className="clab-setting-disclosure__body">{children}</div>
  </details>;
}
