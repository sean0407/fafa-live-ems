// 活動準備到哪裡（後台總覽）：哪幾件已經好了、哪幾件還差、哪幾件有沒有都能開場。

/** 伺服器算好的數字（app.event_ready）。 */
export interface ReadyFacts {
  status: string;
  /** 名單人數（不含現場新增） */
  roster: number;
  checkin: { checkedIn: number; total: number };
  /** 排過座位的活動，還有幾位沒有座位（整場沒排是 0） */
  unseated?: number;
  /** 設定好自動開放報到的時間 */
  opensAt?: string | null;
  /** 事先設定的獎項（不含現場加碼） */
  prizes: number;
  questions: number;
  /** 還能用的報到站連結 */
  stations: number;
  selfCheckin: 'off' | 'static' | 'dynamic';
  /** 名單等個資已經刪除：人數都是 0，不能當成到場人數 */
  purged: boolean;
  /** 還有幾筆離線紀錄要主辦決定 */
  reconcile: number;
  rehearsing: boolean;
  rehearsed: boolean;
  /** 主控的電腦：off 還沒有人開場、on 連著、away 沒連著、unknown 問不到 */
  console?: 'off' | 'on' | 'away' | 'unknown';
  /** 彩排分身的主控；沒有在彩排是 null */
  rehearsalConsole?: 'off' | 'on' | 'away' | 'unknown' | null;
}

export type ReadyKey = 'roster' | 'prizes' | 'quiz' | 'look' | 'checkin' | 'rehearsal';
/** done 好了、todo 還差（算進「還差幾件」）、extra 沒有也能開場 */
export type ReadyState = 'done' | 'todo' | 'extra';
export interface ReadyItem { key: Exclude<ReadyKey, 'rehearsal'>; state: ReadyState }

/**
 * 第一步「準備」的五件事，照準備的順序。彩排是第二步，見 eventSteps。
 * 節目至少要有一樣：沒有獎項、有題目的活動只玩問答，不催獎項；反過來也一樣。外觀用預設的也能開場。
 * 結束之後不能再準備：只留有東西可以看的。
 */
export function readiness(f: ReadyFacts, custom: boolean): ReadyItem[] {
  const items: ReadyItem[] = [
    { key: 'roster', state: f.roster > 0 ? 'done' : 'todo' },
    { key: 'prizes', state: f.prizes > 0 ? 'done' : f.questions > 0 ? 'extra' : 'todo' },
    { key: 'quiz', state: f.questions > 0 ? 'done' : 'extra' },
    { key: 'look', state: custom ? 'done' : 'extra' },
    { key: 'checkin', state: f.stations > 0 || f.selfCheckin !== 'off' ? 'done' : 'todo' },
  ];
  const closed = f.status === 'ended' || f.status === 'readonly';
  return items.filter((i) => !closed || i.state === 'done');
}

export type StepKey = 'prepare' | 'rehearse' | 'live';
/** done 做完了、now 現在該做的、todo 還沒做 */
export interface EventStep { key: StepKey; state: 'done' | 'now' | 'todo' }
/**
 * 一場活動的三步（AC-CON-24）：準備 → 彩排 → 正式開場。left：準備還差幾件。
 * 已經開場就不再叫人回頭準備或彩排；結束之後沒有「現在該做的」。
 */
export function eventSteps(f: Pick<ReadyFacts, 'status' | 'rehearsing' | 'rehearsed'>, left: number): EventStep[] {
  const closed = f.status === 'ended' || f.status === 'readonly';
  const rehearsed = f.rehearsed && !f.rehearsing;
  const now: StepKey | null = closed ? null : f.status !== 'draft' ? 'live' : f.rehearsing ? 'rehearse' : left > 0 ? 'prepare' : rehearsed ? 'live' : 'rehearse';
  const done: Record<StepKey, boolean> = { prepare: closed || left === 0, rehearse: rehearsed, live: closed };
  return (['prepare', 'rehearse', 'live'] as const).map((key) => ({ key, state: key === now ? 'now' : done[key] ? 'done' : 'todo' }));
}

/** 一場活動的四個階段（AC-ONE-02）：設定 → 彩排 → 正式 → 結束。彩排是另外複製出來的一場，先看是不是彩排。 */
export type Phase = 'setup' | 'rehearsal' | 'live' | 'ended';
export const PHASES = ['setup', 'rehearsal', 'live', 'ended'] as const;
export function phaseOf(status: string, rehearsal: boolean): Phase {
  if (rehearsal) return 'rehearsal';
  return status === 'draft' ? 'setup' : status === 'ended' || status === 'readonly' ? 'ended' : 'live';
}

export type StartKey = 'roster' | 'seats' | 'checkin' | 'program' | 'screen' | 'rehearsal';
/** ok 好了、todo 還沒好（照樣能開始）、block 沒有就不能開始 */
export interface StartCheck { key: StartKey; state: 'ok' | 'todo' | 'block' }
/**
 * 正式開始之前看一次（AC-ONE-04）：只有名單完全是空的會擋，其他列出來讓主辦決定。
 * screens：連著幾台大螢幕；null 是這台看不到（在彩排控台、還沒連線），就不列。
 */
export function startChecks(f: ReadyFacts, screens: number | null): StartCheck[] {
  const ok = (key: StartKey, good: boolean): StartCheck => ({ key, state: good ? 'ok' : 'todo' });
  return [
    { key: 'roster', state: f.roster > 0 ? 'ok' : 'block' },
    ok('seats', !f.unseated),
    ok('checkin', f.stations > 0 || f.selfCheckin !== 'off'),
    ok('program', f.prizes > 0 || f.questions > 0),
    ...(screens === null ? [] : [ok('screen', screens > 0)]),
    ok('rehearsal', f.rehearsed),
  ];
}
/** 設定的時間到了，但名單是空的，所以沒有自動開始 */
export const startMissed = (status: string, opensAt: string | null | undefined, roster: number, now: number): boolean =>
  status === 'draft' && roster === 0 && !!opensAt && Date.parse(opensAt) <= now;

/** 台北時間的今天到活動日還有幾天（當天是 0，過了是負的）。date 是 YYYY-MM-DD。 */
export function daysUntil(date: string, now: number): number {
  const today = new Date(now + 8 * 3600_000).toISOString().slice(0, 10);
  return Math.round((Date.parse(`${date.slice(0, 10)}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
}
