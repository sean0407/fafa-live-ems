// 活動準備到哪裡（後台總覽）：哪幾件已經好了、哪幾件還差、哪幾件有沒有都能開場。

/** 伺服器算好的數字（app.event_ready）。 */
export interface ReadyFacts {
  status: string;
  /** 名單人數（不含現場新增） */
  roster: number;
  checkin: { checkedIn: number; total: number };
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
}

export type ReadyKey = 'roster' | 'prizes' | 'quiz' | 'look' | 'checkin' | 'rehearsal';
/** done 好了、todo 還差（算進「還差幾件」）、extra 沒有也能開場 */
export type ReadyState = 'done' | 'todo' | 'extra';
export interface ReadyItem { key: ReadyKey; state: ReadyState }

/**
 * 六件事的狀態，照準備的順序。
 * 節目至少要有一樣：沒有獎項、有題目的活動只玩問答，不催獎項；反過來也一樣。外觀用預設的也能開場。
 * 彩排用的分身不必再彩排，沒有這一件。
 * 結束之後不能再準備：只留有東西可以看的。
 */
export function readiness(f: ReadyFacts, custom: boolean, rehearsalClone = false): ReadyItem[] {
  const items: ReadyItem[] = [
    { key: 'roster', state: f.roster > 0 ? 'done' : 'todo' },
    { key: 'prizes', state: f.prizes > 0 ? 'done' : f.questions > 0 ? 'extra' : 'todo' },
    { key: 'quiz', state: f.questions > 0 ? 'done' : 'extra' },
    { key: 'look', state: custom ? 'done' : 'extra' },
    { key: 'checkin', state: f.stations > 0 || f.selfCheckin !== 'off' ? 'done' : 'todo' },
    { key: 'rehearsal', state: f.rehearsed || f.rehearsing ? 'done' : f.status === 'draft' ? 'todo' : 'extra' },
  ];
  const closed = f.status === 'ended' || f.status === 'readonly';
  return items.filter((i) => (i.key === 'rehearsal' ? !rehearsalClone && (!closed || f.rehearsing) : !closed || i.state === 'done'));
}

/** 台北時間的今天到活動日還有幾天（當天是 0，過了是負的）。date 是 YYYY-MM-DD。 */
export function daysUntil(date: string, now: number): number {
  const today = new Date(now + 8 * 3600_000).toISOString().slice(0, 10);
  return Math.round((Date.parse(`${date.slice(0, 10)}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
}
