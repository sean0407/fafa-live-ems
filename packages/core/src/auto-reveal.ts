/**
 * 自動揭曉（每個獎項可以設「開始後幾秒自動揭曉」）的判斷。
 *
 * 只有正在主控的那台控台倒數，時間到了由它送出和按「揭曉」同一個請求；伺服器不會自己揭曉。
 * 揭曉的時刻由房間在轉動畫面送出的那一刻算好、存在抽獎畫面裡（離線時用紀錄的開始時間），重送、重新整理、另一個分頁看到的都是同一個。
 * 揭曉收不回來，所以拿不準的時候一律改成手動，請操作者自己按：
 * 停下來過、主控換過手、舞台沒收到這一輪、時間過了才回來（重新整理、斷線太久）、時鐘對不上（睡眠過、時間被改過）。
 */

/** 開始後最少、最多幾秒自動揭曉。 */
export const AUTO_REVEAL_MIN = 3;
export const AUTO_REVEAL_MAX = 30;
/** 時間到了之後多久以內還算「準時」：超過就不自動揭曉了。 */
export const AUTO_REVEAL_GRACE_MS = 2_000;
/** 兩個時鐘（這台的時間、單調時鐘）走的差多少就算對不上。 */
export const CLOCK_DRIFT_MS = 1_500;

/** 資料庫、離線資料包、畫面送來的秒數：3～30 的整數才算，其他一律當作手動。 */
export const autoRevealSeconds = (v: unknown): number | null =>
  (typeof v === 'number' && Number.isInteger(v) && v >= AUTO_REVEAL_MIN && v <= AUTO_REVEAL_MAX ? v : null);

/**
 * 一輪抽獎的自動揭曉：s 是開始後幾秒、epoch 是開始時的主控世代。
 * at 是揭曉的時刻（線上是房間的時間，離線是這台電腦的時間，毫秒）；轉動畫面還沒送到舞台時沒有，不倒數。
 */
export interface AutoReveal { s: number; epoch: number; at?: number }

/** 這一輪要不要自動揭曉；手動的獎項、少了世代（舊版的回應）就沒有。startedAt 只有離線時由紀錄帶來，線上由房間補上（stampAutoReveal）。 */
export function autoRevealOf(seconds: unknown, epoch: unknown, startedAt?: number): AutoReveal | null {
  const s = autoRevealSeconds(seconds);
  if (s === null || !Number.isInteger(epoch) || (startedAt !== undefined && !Number.isFinite(startedAt))) return null;
  return { s, epoch: epoch as number, ...(startedAt === undefined ? {} : { at: startedAt + s * 1000 }) };
}

/** 房間要把轉動畫面送出去了：算好揭曉的時刻。已經有的不動（同一輪重送還是同一個時刻）。 */
export const stampAutoReveal = (auto: AutoReveal, now: number): AutoReveal => (auto.at === undefined ? { ...auto, at: now + auto.s * 1000 } : auto);

/** 收到伺服器時間的那一刻：伺服器的時間、單調時鐘（performance.now()）、這台電腦的時間。 */
export interface ClockAnchor { server: number; mono: number; wall: number }

/**
 * 現在的伺服器時間：從錨點起用單調時鐘往前算，這台電腦的時間被改（自動對時、手動調整）不會讓倒數提早或延後。
 * 睡眠時單調時鐘可能停著：兩個時鐘走的不一樣多就回 null（不知道），等下一次收到伺服器時間再說。
 */
export function anchoredNow(a: ClockAnchor, mono: number, wall: number): number | null {
  const passed = mono - a.mono;
  return Math.abs(wall - a.wall - passed) <= CLOCK_DRIFT_MS ? a.server + passed : null;
}

/** 改成手動的原因：stopped 停下來過（或已經送過揭曉）、control 主控換過手、stage 舞台沒收到這一輪、late 時間過了、clock 時鐘對不上。 */
export type ManualReason = 'stopped' | 'control' | 'stage' | 'late' | 'clock';
export type AutoRevealStep = { do: 'none' } | { do: 'wait'; left: number } | { do: 'reveal' } | { do: 'manual'; why: ManualReason };

/**
 * 現在該做什麼。now 是現在的伺服器時間（anchoredNow；null 是不知道）；epoch 是這台控台現在的主控世代
 * （null：這台不是主控，不倒數）；left 是還剩幾秒（給畫面）。
 */
export function autoRevealStep(auto: AutoReveal | null | undefined, c: { now: number | null; epoch: number | null; stopped: boolean; unsynced: boolean }): AutoRevealStep {
  if (!auto || c.epoch === null) return { do: 'none' };
  if (c.stopped) return { do: 'manual', why: 'stopped' };
  if (auto.epoch !== c.epoch) return { do: 'manual', why: 'control' };
  if (c.unsynced) return { do: 'manual', why: 'stage' };
  if (auto.at === undefined) return { do: 'none' };
  // 還要等的比設定的秒數還久：時間往回跳了
  const ms = c.now === null ? NaN : auto.at - c.now;
  if (!Number.isFinite(ms) || ms > auto.s * 1000 + AUTO_REVEAL_GRACE_MS) return { do: 'manual', why: 'clock' };
  if (ms > 0) return { do: 'wait', left: Math.ceil(ms / 1000) };
  return ms >= -AUTO_REVEAL_GRACE_MS ? { do: 'reveal' } : { do: 'manual', why: 'late' };
}
