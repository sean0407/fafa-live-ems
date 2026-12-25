import type * as React from 'react';
import { breaksAtDot, type NameCell, type NameFit } from './stage-fit';

/** 名單、排行格子裡的名字：放不下的後段用小字接在開頭下面。字級用格子寬度的比例寫，畫面放大縮小都對。 */
export function FitName({ fit, cell }: { fit: NameFit; cell: NameCell }) {
  const size = (n: number) => `${Math.floor((n / cell.w) * 100_000) / 1000}cqi`;
  // 英文的開頭上面空、下面有 p、y 的尾巴：行高收緊、把空間讓到下面，尾巴才不會碰到後段（合起來還是一行高）
  const tail = fit.rest && /^[\u0020-\u024f]+$/.test(fit.head) ? 0.3 : 0;
  return (
    <span data-lines={fit.lines} data-split={fit.rest ? '' : undefined} style={{ fontSize: size(fit.size), lineHeight: tail ? 1 - tail : undefined, wordBreak: fit.lines === 2 && breaksAtDot(fit.head, cell.w / fit.size) ? 'keep-all' : undefined }}>
      {fit.head}{fit.rest && <i className="name-rest" data-lines={fit.restLines} style={{ fontSize: size(fit.restSize), maxWidth: size(fit.restWidth), marginTop: tail ? size(tail * fit.size) : undefined }}>{fit.rest}</i>}
    </span>
  );
}
