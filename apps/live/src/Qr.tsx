import { useMemo } from 'react';
import { QR_QUIET, qrPath } from '@fafa/ui/qr';

/** 一個 QR（SVG）。大小由外層的 CSS 決定。 */
/** dense：同步碼那種只有大寫英數的長內容，用格子最少的編法。 */
export function Qr({ text, label, className, dense }: { text: string; label: string; className?: string; dense?: boolean }) {
  const { size, path } = useMemo(() => qrPath(text, { dense }), [text, dense]);
  const box = size + QR_QUIET * 2;
  return (
    <svg className={className} viewBox={`${-QR_QUIET} ${-QR_QUIET} ${box} ${box}`} role="img" aria-label={label} shapeRendering="crispEdges" data-testid="qr">
      <rect x={-QR_QUIET} y={-QR_QUIET} width={box} height={box} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}
