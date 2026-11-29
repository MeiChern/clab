import { FileText } from 'lucide-react';
import { ChatImageGallery } from './ChatImageGallery';
import { useTranslation } from '../i18n';

export function UserMessageAttachments({ files }: { files: { name: string; imageUrl?: string }[] }) {
  const { t } = useTranslation();
  const attachments = files.filter(file => file.imageUrl);
  const label = t('chat.input.imageAttachment');
  const images = attachments.map(({ imageUrl }, index) => ({
    alt: attachments.length > 1 ? `${label} ${index + 1}` : label, request: imageUrl,
  }));
  return (
    <div className="flex max-w-full flex-wrap justify-end gap-2" data-user-attachments>
      {images.length > 0 && <ChatImageGallery images={images} />}
      {files.filter(file => !file.imageUrl).map(({ name }, index) => (
        <span key={`${name}:${index}`} className="inline-flex min-w-0 items-center gap-2 rounded-lg border border-[var(--td-component-border)] px-2.5 py-1.5 text-caption">
          <FileText size={14} className="shrink-0" />
          <span className="truncate">{name}</span>
        </span>
      ))}
    </div>
  );
}
