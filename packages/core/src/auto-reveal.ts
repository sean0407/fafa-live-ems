/**
 * 自動揭曉（每個獎項可以設「開始後幾秒自動揭曉」）的判斷。
 *
 * 只有正在主控的那台控台倒數，時間到了由它送出和按「揭曉」同一個請求；伺服器不會自己揭曉。
 * 揭曉收不回來，所以拿不準的時候一律改成手動，請操作者自己按：
 * 停下來過、主控換過手、舞台沒收到這一輪、時間過了才回來（重新整理、斷線太久）、時鐘對不上。
 */

/** 開始後最少、最多幾秒自動揭曉。 */
export const AUTO_REVEAL_MIN = 3;
export const AUTO_REVEAL_MAX = 30;
/** 時間到了之後多久以內還算「準時」：超過就不自動揭曉了。 */
export const AUTO_REVEAL_GRACE_MS = 2_000;

/** 資料庫、離線資料包、畫面送來的秒數：3～30 的整數才算，其他一律當作手動。 */
export const autoRevealSeconds = (v: unknown): number | null =>
  (typeof v === 'number' && Number.isInteger(v) && v >= AUTO_REVEAL_MIN && v <= AUTO_REVEAL_MAX ? v : null);

/** 一輪抽獎的自動揭曉：at 是揭曉的時刻（伺服器時間，毫秒；離線時是這台電腦的時間），epoch 是開始時的主控世代。 */
export interface AutoReveal { at: number; epoch: number }

/** 開始抽獎時算好揭曉的時刻；這個獎項是手動、或少了開始時間與世代，就沒有。 */
export function autoRevealOf(seconds: unknown, startedAt: unknown, epoch: unknown): AutoReveal | null {
  const s = autoRevealSeconds(seconds);
  return s !== null && Number.isFinite(startedAt) && Number.isInteger(epoch) ? { at: (startedAt as number) + s * 1000, epoch: epoch as number } : null;
}

/** 改成手動的原因：stopped 停下來過（或已經送過揭曉）、control 主控換過手、stage 舞台沒收到這一輪、late 時間過了、clock 時鐘對不上。 */
export type ManualReason = 'stopped' | 'control' | 'stage' | 'late' | 'clock';
export type AutoRevealStep = { do: 'none' } | { do: 'wait'; left: number } | { do: 'reveal' } | { do: 'manual'; why: ManualReason };

/**
 * 現在該做什麼。now 是用伺服器時間校正過的現在（離線時是這台電腦的時間）；epoch 是這台控台現在的主控世代
 * （null：這台不是主控，不倒數）；left 是還剩幾秒（給畫面）。
 */
export function autoRevealStep(auto: AutoReveal | null | undefined, c: { now: number; epoch: number | null; stopped: boolean; unsynced: boolean }): AutoRevealStep {
  if (!auto || c.epoch === null) return { do: 'none' };
  if (c.stopped) return { do: 'manual', why: 'stopped' };
  if (auto.epoch !== c.epoch) return { do: 'manual', why: 'control' };
  if (c.unsynced) return { do: 'manual', why: 'stage' };
  const ms = auto.at - c.now;
  // 還要等的比設定的上限還久：這台的時間往回跳了
  if (!Number.isFinite(ms) || ms > AUTO_REVEAL_MAX * 1000 + AUTO_REVEAL_GRACE_MS) return { do: 'manual', why: 'clock' };
  if (ms > 0) return { do: 'wait', left: Math.ceil(ms / 1000) };
  return ms >= -AUTO_REVEAL_GRACE_MS ? { do: 'reveal' } : { do: 'manual', why: 'late' };
}
