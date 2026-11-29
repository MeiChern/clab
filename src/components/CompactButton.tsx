import type { ComponentProps } from 'react';
import { Button } from 'tdesign-react';

type CompactButtonProps = Omit<ComponentProps<typeof Button>, 'size'>;

export function CompactButton({ className, ...props }: CompactButtonProps) {
  return <Button {...props} className={className ? `tc-btn-compact ${className}` : 'tc-btn-compact'} />;
}
