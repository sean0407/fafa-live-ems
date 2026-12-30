import { seatOf, type SeatMap } from './seats.js';
import { maskName } from './text.js';

/**
 * 大螢幕歡迎（AC-SEA-06～10）：剛報到的人一位一位播，指出坐哪一桌。
 * 舞台與控台的預覽各自排，用的是同一份「剛報到的人」（房間給的），規則都在這裡。
 */
export const WELCOME_NAMES = ['off', 'nick', 'masked', 'full'] as const;
export type WelcomeNames = (typeof WELCOME_NAMES)[number];
const bare = (s: string) => s.normalize('NFKC').replace(/\s+/g, '').toLowerCase();
/** 暱稱欄填的就是本名（或包著本名）：不算暱稱，照樣遮 */
const holdsName = (nick: string, name: string) => bare(name) !== '' && bare(nick).includes(bare(name));
/** 大螢幕上怎麼稱呼：nick 是有暱稱用暱稱、沒有就遮名；不顯示是空字串。看不懂的設定當成不顯示 */
export const welcomeName = (mode: string, name: string | null | undefined, nick?: string | null): string =>
  !name ? '' : mode === 'full' ? name : mode === 'nick' ? (nick?.trim() && !holdsName(nick, name) ? nick.trim() : maskName(name)) : mode === 'masked' ? maskName(name) : '';

/** k 是報到紀錄的序號（認得出是不是同一次報到，不是參加者編號）；at 是報到的時間（毫秒，伺服器的時鐘） */
export interface Guest { k: number; n: string; t: string | null; at: number }
/** 一般與主桌各播幾秒；off 是大螢幕不播 */
export interface WelcomeTimes { s: number; h: number; off?: true }
export const WELCOME_TIMES: WelcomeTimes = { s: 5, h: 12 };
export const WELCOME_RANGE = { s: [3, 20], h: [3, 60] } as const;

/** 等超過這麼久的不再單獨播，只進「剛報到」的名單 */
export const WELCOME_LATE_MS = 60_000;
/** 後面還有超過這麼多人在等，就一次播三位 */
const CROWD = 5, TOGETHER = 3;
/** 伺服器一次最多給這麼多人；滿了的時候，名單上找不到不代表取消了 */
export const GUESTS_MAX = 60;

export interface Showing { guests: Guest[]; until: number }
export interface WelcomeRun { seen: ReadonlySet<number>; now: Showing | null }
export const WELCOME_IDLE: WelcomeRun = { seen: new Set(), now: null };

const headOf = (map: Pick<SeatMap, 'tables'>, g: Guest) => !!map.tables[seatOf(map, g.t)]?.head;
/** 還沒播、也還不算太晚的 */
const waiting = (guests: readonly Guest[], seen: ReadonlySet<number>, now: number) => guests.filter((g) => !seen.has(g.k) && now - g.at < WELCOME_LATE_MS);

/**
 * 時間走到 now、名單是 guests 時該播誰。正在播的不打斷；取消報到或改成不上大螢幕的馬上收起來；
 * 改了顯示方式的，正在播的也跟著換。
 */
export function stepWelcome(run: WelcomeRun, guests: readonly Guest[], map: SeatMap, now: number): WelcomeRun {
  if (map.show?.off) return run.now ? { ...run, now: null } : run;
  if (run.now && now < run.now.until) {
    const still = run.now.guests.flatMap((g) => guests.find((x) => x.k === g.k) ?? (guests.length >= GUESTS_MAX || now - g.at > WELCOME_LATE_MS ? [g] : []));
    if (still.length > 0) return still.every((g, i) => g === run.now!.guests[i]) && still.length === run.now.guests.length ? run : { ...run, now: { ...run.now, guests: still } };
  }
  const line = waiting(guests, run.seen, now);
  // 主桌排到下一位；人多時主桌也一起播
  const heads = line.filter((g) => headOf(map, g));
  const next = [...heads, ...line.filter((g) => !heads.includes(g))].slice(0, line.length > CROWD ? TOGETHER : 1);
  if (next.length === 0) return run.now ? { ...run, now: null } : run;
  const { s, h } = map.show ?? WELCOME_TIMES;
  // 播過的只記還會再出現在名單上的，整晚下來不會越記越多
  const seen = new Set([...run.seen].filter((k) => guests.some((g) => g.k === k)));
  for (const g of next) seen.add(g.k);
  return { seen, now: { guests: next, until: now + (heads.length ? h : s) * 1000 } };
}
