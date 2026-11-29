import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ImageOff, Maximize2 } from 'lucide-react';
import { ImageViewer } from 'tdesign-react';
import { api } from '../api';
import { useTranslation } from '../i18n';
import '../answer/reading.css';

export type ChatImage = {
  alt: string;
  src?: string;
  request?: string;
  note?: string;
};

export function ChatImageGallery({ images, title, caption, standalone = false, errorLabel, errorAction }: {
  images: readonly ChatImage[];
  title?: string;
  caption?: ReactNode;
  standalone?: boolean;
  errorLabel?: string;
  errorAction?: ReactNode;
}) {
  const { t } = useTranslation();
  const frame = useRef<HTMLElement>(null);
  const focusReturn = useRef<HTMLButtonElement | null>(null);
  const [visible, setVisible] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [viewed, setViewed] = useState<number>();
  const [invalid, setInvalid] = useState<ReadonlySet<string>>(new Set());
  const [assets, setAssets] = useState<{ key: string; attempt: number; urls: Record<string, string | null> }>();
  const requests = JSON.stringify([...new Set(images.flatMap(image => image.request ? [image.request] : []))]);

  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      setVisible(true);
      observer.disconnect();
    }, { rootMargin: '240px' });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    const objectUrls: string[] = [];
    const update = (path: string, url: string | null) => {
      if (controller.signal.aborted) return;
      setAssets(previous => ({
        key: requests, attempt,
        urls: { ...(previous?.key === requests && previous.attempt === attempt ? previous.urls : {}), [path]: url },
      }));
    };
    for (const path of JSON.parse(requests) as string[]) {
      void api.get(path, { signal: controller.signal }).then(async response => {
        if (!response.ok || !response.headers.get('content-type')?.startsWith('image/')) throw new Error('Image unavailable');
        const blob = await response.blob();
        if (controller.signal.aborted) return;
        const url = URL.createObjectURL(blob);
        objectUrls.push(url);
        update(path, url);
      }).catch(() => update(path, null));
    }
    return () => {
      controller.abort();
      objectUrls.forEach(url => URL.revokeObjectURL(url));
    };
  }, [visible, requests, attempt]);

  const tiles = images.map(image => {
    const url = image.request
      ? assets?.key === requests && assets.attempt === attempt ? assets.urls[image.request] : undefined
      : image.src ?? null;
    return { ...image, url: visible ? url : undefined };
  });
  const available = tiles.flatMap((image, item) =>
    image.url && !invalid.has(image.url) ? [{ ...image, url: image.url, item }] : []);
  const index = available.findIndex(image => image.item === viewed);
  const setIndex = (next: number) => { if (available[next]) setViewed(available[next].item); };

  const close = () => {
    setViewed(undefined);
    requestAnimationFrame(() => focusReturn.current?.focus({ preventScroll: true }));
  };
  return (
    <figure ref={frame} className={standalone ? 'tc-answer-figure' : 'tc-chat-image-gallery'} data-chat-image-gallery>
      {title && <div className="tc-chat-image-heading">{title}</div>}
      <div className={standalone ? undefined : 'tc-chat-image-grid'}>
        {tiles.map((image, item) => {
          const name = image.alt || t('chat.answer.figure');
          const url = image.url;
          const failed = url === null || (url != null && invalid.has(url));
          return (
            <div key={item} className="tc-chat-image-tile">
              {url && !failed ? <button type="button" className="tc-answer-figure-open"
                onClick={event => { focusReturn.current = event.currentTarget; setViewed(item); }}
                aria-label={t('chat.answer.enlargeFigure', { name })}>
                <img key={attempt} src={url} alt={name} loading="lazy" decoding="async" draggable={false} referrerPolicy="no-referrer"
                  onError={() => setInvalid(previous => new Set(previous).add(url))} />
                <span className="tc-answer-figure-expand" aria-hidden="true"><Maximize2 size={15} /></span>
              </button> : <div className="tc-answer-figure-state">
                <ImageOff size={16} aria-hidden="true" />
                <span role="status">{failed ? errorLabel || t('chat.answer.missingFigure') : t('chat.answer.loadingFigure')}</span>
                {failed && (image.request || image.src) && <button type="button" onClick={() => {
                  setInvalid(new Set());
                  setAttempt(value => value + 1);
                }}>{t('chat.answer.retryFigure')}</button>}
                {failed && errorAction}
              </div>}
              {!standalone && (image.alt || image.note) &&
                <span title={name} className="tc-chat-image-caption">{image.note || name}</span>}
            </div>
          );
        })}
      </div>
      {caption && <figcaption>{caption}</figcaption>}
      {index >= 0 && <ImageViewer key="preview" visible index={index} onIndexChange={setIndex} onClose={close}
        trigger={() => null} title={available[index].note || available[index].alt} images={available.map(image => image.url)}
        closeOnOverlay closeOnEscKeydown imageReferrerpolicy="no-referrer"
        className="tc-chat-image-lightbox" innerClassName="tc-chat-image-preview" />}
    </figure>
  );
}
