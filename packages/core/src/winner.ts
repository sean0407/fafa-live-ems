import { maskName } from './text.js';

export { maskName };

/**
 * 舞台上得獎者怎麼顯示（AC-DRW-12）：要列哪些資料、要不要遮名。
 * 遮名和歡迎牆同一套規則（maskName）。
 * 設定存在活動的 settings.winner，主視覺資料（look）一起帶給舞台；控台一律看全名。
 */
export const WINNER_SHOWS = ['name_dept', 'name', 'name_no', 'name_dept_no'] as const;
export type WinnerShow = (typeof WINNER_SHOWS)[number];
export const WINNER_SHOW_LABELS: Record<WinnerShow, string> = {
  name_dept: '姓名＋部門',
  name: '只有姓名',
  name_no: '姓名＋員工編號末三碼',
  name_dept_no: '姓名＋部門＋員工編號末三碼',
};
export interface WinnerDisplay { show: WinnerShow; mask: boolean }
export const DEFAULT_WINNER_DISPLAY: WinnerDisplay = { show: 'name_dept', mask: false };

export function normalizeWinnerDisplay(raw: unknown): WinnerDisplay {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return { show: WINNER_SHOWS.find((s) => s === r.show) ?? DEFAULT_WINNER_DISPLAY.show, mask: r.mask === true };
}
export const showsDept = (s: WinnerShow) => s === 'name_dept' || s === 'name_dept_no';
export const showsNo = (s: WinnerShow) => s === 'name_no' || s === 'name_dept_no';

/** 揭曉的資料裡姓名、部門最多幾個字（資料庫的 app.draw_revealed_rows、離線的 offline-control 都切在這裡）。 */
const NAME_CUT = 40;
const DEPT_CUT = 30;
/** 剛好到上限就是被切過：補「…」，看得出後面還有。資料庫算字，離線算 UTF-16 長度，兩種都認。 */
const cutMark = (s: string, max: number): string => (s.length === max || [...s].length === max ? `${s.trimEnd()}…` : s);
/** 只給畫面上看：認人、比對一律用原本的字。 */
export const cutName = (n: string): string => cutMark(n, NAME_CUT);
export const cutDept = (d: string): string => cutMark(d, DEPT_CUT);
/** 問答排行的姓名：資料庫給前 20 個字。 */
export const cutQuizName = (n: string): string => cutMark(n, 20);

/**
 * 一位得獎者在舞台上的字：大字（姓名）與小字（部門、末三碼；sub 是兩個合在一起）。
 * 末三碼是用來分辨同名的人，舞台排版時不能被擠掉，所以另外給。
 */
export function winnerLine(w: { n: string; d: string; e?: string | null }, display: WinnerDisplay): { name: string; dept: string; no: string; sub: string } {
  const name = display.mask ? maskName(w.n) : cutName(w.n);
  const dept = showsDept(display.show) ? cutDept(w.d) : '';
  const no = showsNo(display.show) ? (w.e ?? '') : '';
  return { name, dept, no, sub: [dept, no].filter(Boolean).join('・') };
}

/** 員工編號只留末三碼（舞台用；沒有編號是 null）。 */
export function lastThree(no: string | null | undefined): string | null {
  const t = (no ?? '').trim();
  return t ? [...t].slice(-3).join('') : null;
}

/** 不是一般抽獎抽中的獎要標明怎麼來的（手機的得獎卡、舞台的得獎者總覽）；一般抽獎不標。 */
const SOURCE_TAGS: Record<string, string> = { bonus: '加碼', assigned: '指定頒獎', contest: '問答頒獎' };
export const prizeSource = (kind: string | null | undefined): string | null => (kind && Object.hasOwn(SOURCE_TAGS, kind) ? SOURCE_TAGS[kind]! : null);
