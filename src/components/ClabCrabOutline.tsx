import { useId } from 'react';
import crabLogo from '../../build/clab-crab-logo.png';

export function ClabCrabOutline() {
  const outline = useId();

  return (
    <svg viewBox="68 148 1070 1010" aria-hidden="true" focusable="false" data-clab-crab-outline
      className="pointer-events-none mb-2 h-auto min-h-0 max-h-[28vh] w-40 max-w-[42%] select-none"
      style={{ color: 'color-mix(in srgb, var(--td-text-color-primary) 24%, transparent)' }}>
      <defs>
        <filter id={outline} colorInterpolationFilters="sRGB">
          <feMorphology in="SourceAlpha" operator="dilate" radius="5" result="outer" />
          <feMorphology in="SourceAlpha" operator="erode" radius="5" result="inner" />
          <feComposite in="outer" in2="inner" operator="out" result="edge" />
          <feFlood floodColor="currentColor" />
          <feComposite in2="edge" operator="in" />
        </filter>
      </defs>
      <image href={crabLogo} width={1254} height={1254} filter={`url(#${outline})`} />
    </svg>
  );
}
