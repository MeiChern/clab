import { ClabCrabOutline } from './ClabCrabOutline';

export function DetailEmptyState({ message, description }: { message: string; description?: string }) {
  return (
    <div data-detail-empty-state className="flex w-full min-w-0 flex-1 flex-col items-center justify-center gap-2 px-5 py-4 text-center">
      <ClabCrabOutline />
      <p className="text-body text-[var(--td-text-color-secondary)]">{message}</p>
      {description && <p className="text-caption text-[var(--td-text-color-secondary)]">{description}</p>}
    </div>
  );
}
