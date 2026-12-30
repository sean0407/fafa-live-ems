// 賓果連線的規則（AC-GAM-06）：每個人的卡、開過的號碼、幾條線。伺服器判定、手機顯示都用這一份。
//
// 卡片由「這一場的編號＋這個人的編號」算出來：重新整理、換手機都是同一張，不用另外存。
// 號碼是控台按下去的那一刻才由伺服器抽的（安全亂數），卡片先知道也沒有用。

export const BINGO_MAX = 75;
export const BINGO_LINES = [1, 2, 3] as const;
/** 正中間是免費格，不用等號碼 */
export const BINGO_FREE = 12;
const COLUMN = 15;

/** 字串 → 可重現的亂數（只用來排卡片，不用來抽號碼） */
function seeded(text: string): () => number {
  let a = 1779033703, b = 3144134277, c = 1013904242, d = 2773480762;
  for (let i = 0; i < text.length; i++) {
    const k = text.charCodeAt(i);
    a = b ^ Math.imul(a ^ k, 597399067);
    b = c ^ Math.imul(b ^ k, 2869860233);
    c = d ^ Math.imul(c ^ k, 951274213);
    d = a ^ Math.imul(d ^ k, 2716044179);
  }
  const next = () => {
    const t = (((a + b) | 0) + d) | 0;
    d = (d + 1) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    c = (c + t) | 0;
    return (t >>> 0) / 4294967296;
  };
  for (let i = 0; i < 15; i++) next();
  return next;
}

/** 這個人這一場的卡：25 格，一列一列排；直行依序是 1～15、16～30…61～75，正中間是 0（免費格）。 */
export function bingoCard(game: string, attendee: string): number[] {
  const rand = seeded(`${game}:${attendee}`);
  const card = Array.from({ length: 25 }, () => 0);
  for (let col = 0; col < 5; col++) {
    const pool = Array.from({ length: COLUMN }, (_, i) => col * COLUMN + i + 1);
    for (let row = 0; row < 5; row++) {
      const [n] = pool.splice(Math.floor(rand() * pool.length), 1);
      card[row * 5 + col] = n!;
    }
  }
  card[BINGO_FREE] = 0;
  return card;
}

/** 十二條線：五橫、五直、兩斜。每條是 25 個位元裡的 5 個。 */
const bit = (cells: number[]): number => cells.reduce((m, i) => m | (1 << i), 0);
const five = [0, 1, 2, 3, 4];
export const BINGO_ROWS: readonly number[] = [
  ...five.map((r) => bit(five.map((c) => r * 5 + c))),
  ...five.map((c) => bit(five.map((r) => r * 5 + c))),
  bit(five.map((i) => i * 6)),
  bit(five.map((i) => (i + 1) * 4)),
];
/** 湊滿 k 條線的每一種組合，合起來要哪些格子 */
const goals = BINGO_LINES.map((k) => {
  const out: number[] = [];
  const pick = (from: number, left: number, mask: number) => {
    if (left === 0) { out.push(mask); return; }
    for (let i = from; i <= BINGO_ROWS.length - left; i++) pick(i + 1, left - 1, mask | BINGO_ROWS[i]!);
  };
  pick(0, k, 0);
  return out;
});
const ones = (n: number): number => { let k = 0; for (let m = n; m; m &= m - 1) k += 1; return k; };

/** 哪些格子開過了（含免費格） */
export const bingoMarks = (card: readonly number[], called: ReadonlySet<number>): number => card.reduce((m, n, i) => (n === 0 || called.has(n) ? m | (1 << i) : m), 0);
/** 現在連了幾條 */
export const bingoLines = (marks: number): number => BINGO_ROWS.filter((l) => (marks & l) === l).length;
/** 離「連 lines 條」最少還差幾個號碼；0 就是賓果 */
export const bingoMissing = (marks: number, lines: number): number => Math.min(...(goals[lines - 1] ?? goals[0]!).map((g) => ones(g & ~marks)));

/** 還沒開過的號碼 */
export const bingoRest = (called: readonly number[]): number[] => { const has = new Set(called); return Array.from({ length: BINGO_MAX }, (_, i) => i + 1).filter((n) => !has.has(n)); };

/**
 * 開了一個號碼之後：誰賓果了（先賓果的排前面，同一個號碼的照名單順序）、幾個人只差一個。
 * people 是這一場有卡、現在還是已報到的人；before 是之前就賓果的人。
 */
export function bingoJudge(game: string, people: readonly string[], called: readonly number[], lines: number, before: readonly string[]): { won: string[]; near: number } {
  const has = new Set(called), here = new Set(people);
  const won = before.filter((a) => here.has(a)), done = new Set(won);
  let near = 0;
  for (const a of people) {
    if (done.has(a)) continue;
    const left = bingoMissing(bingoMarks(bingoCard(game, a), has), lines);
    if (left === 0) won.push(a); else if (left === 1) near += 1;
  }
  return { won, near };
}
