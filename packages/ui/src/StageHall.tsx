import { memo } from 'react';

// 圓桌主題的背景：從上往下看的宴會廳。只有椅子的顏色會變（已報到的比例），不標桌號、不帶任何人的資料，
// 所以沒有設定桌次的活動也一樣能用。

const SEATS = 12;
/** 每一桌的圓心（1600×900 的畫面）：交錯排，左邊留給字，右邊的桌子切出畫面。 */
export const HALL_TABLES: readonly (readonly [x: number, y: number])[] = Array.from({ length: 5 }, (_, r) => r)
  .flatMap((r) => Array.from({ length: 5 }, (_, c) => [(r % 2 ? 1000 : 915) + c * 178, 92 + r * 179] as const))
  .filter(([x]) => x < 1660);
export const HALL_SEATS = HALL_TABLES.length * SEATS;

/** 這個比例要坐幾張椅子：有人報到就至少一張，全部到齊才坐滿。 */
export function seatsTaken(ratio: number): number {
  if (!(ratio > 0)) return 0;
  if (ratio >= 1) return HALL_SEATS;
  return Math.min(HALL_SEATS - 1, Math.max(1, Math.round(ratio * HALL_SEATS)));
}

/** 第 table 桌的第 seat 張椅子是第幾個坐下的：一桌一桌坐，桌的順序打散，看起來像陸續入座。 */
const order = (table: number, seat: number) => ((table * 7) % HALL_TABLES.length) * SEATS + seat;

const at = (cx: number, cy: number, i: number) => {
  const a = (i * 2 * Math.PI) / SEATS;
  return { cx: +(cx + 73 * Math.cos(a)).toFixed(1), cy: +(cy + 73 * Math.sin(a)).toFixed(1) };
};

const WIDTH = 1600;
/** 一個圓。超出畫面右邊的部分直接不畫（不是畫了再遮住），在手機寬度的縮圖裡才不會跑出頁面。 */
export function discPath(cx: number, cy: number, r: number): string | null {
  if (cx - r >= WIDTH) return null;
  if (cx + r <= WIDTH) return `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0z`;
  const half = Math.sqrt(r * r - (WIDTH - cx) ** 2);
  return `M${WIDTH} ${(cy - half).toFixed(1)}A${r} ${r} 0 ${cx < WIDTH ? 1 : 0} 0 ${WIDTH} ${(cy + half).toFixed(1)}z`;
}
function Disc({ cx, cy, r, className }: { cx: number; cy: number; r: number; className: string }) {
  const d = discPath(cx, cy, r);
  return d && <path d={d} className={className} />;
}

/** seated：已報到的比例（0～1）。aside：左邊放了活動 QR，桌子往右讓。 */
export const StageHall = memo(function StageHall({ seated, aside = false }: { seated: number; aside?: boolean }) {
  const taken = seatsTaken(seated);
  return (
    <span className="stage-hall" aria-hidden="true" data-testid="stage-hall" data-taken={taken}>
      <svg viewBox="0 0 1600 900" focusable="false">
        {HALL_TABLES.map(([left, y], t) => [aside ? left + 152 : left, y, t] as const).map(([x, y, t]) => (
          <g key={t}>
            {Array.from({ length: SEATS }, (_, i) => <Disc key={i} {...at(x, y, i)} r={11} className={order(t, i) < taken ? 'hall-seat on' : 'hall-seat'} />)}
            <Disc cx={x} cy={y} r={56} className="hall-cloth" />
            <Disc cx={x} cy={y} r={29} className="hall-plate" />
          </g>
        ))}
      </svg>
      {/* 抽獎轉動時在桌子之間跳的燈（只在轉動時顯示） */}
      <svg className="hall-spot" viewBox="-90 -90 180 180" focusable="false">
        {Array.from({ length: SEATS }, (_, i) => <circle key={i} {...at(0, 0, i)} r="11" className="hall-spot-seat" />)}
        <circle r="62" className="hall-spot-cloth" />
        <circle r="29" className="hall-plate" />
      </svg>
    </span>
  );
});
