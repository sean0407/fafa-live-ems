import { useMemo } from 'react';
import { QR_QUIET, qrPath } from '@fafa/ui/qr';

/** 一個 QR（SVG）。大小由外層的 CSS 決定。 */
export function Qr({ text, label, className }: { text: string; label: string; className?: string }) {
  const { size, path } = useMemo(() => qrPath(text), [text]);
  const box = size + QR_QUIET * 2;
  return (
    <svg className={className} viewBox={`${-QR_QUIET} ${-QR_QUIET} ${box} ${box}`} role="img" aria-label={label} shapeRendering="crispEdges" data-testid="qr">
      <rect x={-QR_QUIET} y={-QR_QUIET} width={box} height={box} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}
