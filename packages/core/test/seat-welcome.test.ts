import { describe, expect, it } from 'vitest';
import { seatNames, toSeatMap, guestSeats } from '../src/seats';
import { autoSeats } from '../src/seat-plan';
import { GUESTS_MAX, stepWelcome, WELCOME_IDLE, WELCOME_LATE_MS, welcomeName, type Guest, type WelcomeRun } from '../src/seat-welcome';

const base = autoSeats(seatNames([], 20));
const map = { ...base, tables: base.tables.map((t, i) => (i === 0 ? { ...t, head: true as const } : (({ head: _, ...x }) => x)(t))) };
const HEAD = map.tables[0]!.n, SIDE = map.tables[5]!.n;
const g = (k: number, at: number, t: string | null = SIDE): Guest => ({ k, n: `來賓${k}`, t, at });
const who = (r: WelcomeRun) => r.now?.guests.map((x) => x.k) ?? [];

describe('大螢幕歡迎排隊', () => {
  it('AC-SEA-06 照到場順序一位一位；一般 5 秒、主桌 12 秒；主桌排到下一位，不打斷正在播的', () => {
    const line = [g(1, 0), g(2, 10), g(3, 20, HEAD)];
    let r = stepWelcome(WELCOME_IDLE, line.slice(0, 1), map, 100);
    expect(who(r)).toEqual([1]);
    expect(stepWelcome(r, line, map, 5_000), '還沒播完，主桌也不插隊').toBe(r);
    r = stepWelcome(r, line, map, 5_100);
    expect(who(r)).toEqual([3]);
    expect(r.now!.until).toBe(5_100 + 12_000);
    r = stepWelcome(r, line, map, 17_100);
    expect(who(r)).toEqual([2]);
    r = stepWelcome(r, line, map, 22_100);
    expect(who(r), '播完停在整張圖').toEqual([]);
    expect(stepWelcome(r, line, map, 23_000), '不重播').toBe(r);
  });
  it('秒數照設定；關掉就都不播，正在播的也收起來', () => {
    const slow = { ...map, show: { s: 8, h: 30 } };
    expect(stepWelcome(WELCOME_IDLE, [g(1, 0)], slow, 0).now!.until).toBe(8_000);
    const r = stepWelcome(WELCOME_IDLE, [g(1, 0, HEAD)], slow, 0);
    expect(r.now!.until).toBe(30_000);
    expect(stepWelcome(r, [g(1, 0, HEAD)], { ...map, show: { s: 8, h: 30, off: true } }, 100).now).toBeNull();
  });
  it('AC-SEA-07 一分鐘到 60 位：一次三位，每一位都在到場後 60 秒內播或只進名單，不重複', () => {
    const all = Array.from({ length: 60 }, (_, i) => g(i + 1, i * 1000));
    let r: WelcomeRun = WELCOME_IDLE;
    const seen: number[] = [];
    let most = 0;
    for (let now = 0; now <= 180_000; now += 250) {
      const next = stepWelcome(r, all.filter((x) => x.at <= now && now - x.at < 75_000), map, now);
      if (next.now && next.now !== r.now) { for (const x of next.now.guests) { seen.push(x.k); expect(now - x.at).toBeLessThanOrEqual(WELCOME_LATE_MS); } most = Math.max(most, next.now.guests.length); }
      r = next;
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect(most).toBe(3);
    expect(seen.length, '這個速度下沒有人被跳過').toBe(60);
    expect(r.seen.size, '播過的不會一直記著').toBeLessThanOrEqual(60);
  });
  it('AC-SEA-08、09 取消報到或改成不上大螢幕馬上收起；改了名字或桌次，正在播的跟著換', () => {
    const r = stepWelcome(WELCOME_IDLE, [g(1, 0)], map, 0);
    expect(stepWelcome(r, [], map, 1_000).now).toBeNull();
    const moved = stepWelcome(r, [{ ...g(1, 0, HEAD), n: '小明' }], map, 1_000);
    expect(moved.now).toEqual({ guests: [{ ...g(1, 0, HEAD), n: '小明' }], until: r.now!.until });
    expect(who(stepWelcome(r, [g(2, 900)], map, 1_000)), '收起來就換下一位').toEqual([2]);
  });
  it('名單滿了擠掉的人不當成取消；離開名單的主桌賓客照播完', () => {
    const r = stepWelcome(WELCOME_IDLE, [g(1, 0)], map, 0);
    expect(who(stepWelcome(r, Array.from({ length: GUESTS_MAX }, (_, i) => g(i + 2, 500)), map, 1_000))).toEqual([1]);
    const late = stepWelcome(WELCOME_IDLE, [g(1, 0, HEAD)], { ...map, show: { s: 5, h: 60 } }, 30_000);
    expect(who(stepWelcome(late, [], { ...map, show: { s: 5, h: 60 } }, 80_000))).toEqual([1]);
  });
  it('等超過五位時主桌先，同一輪的空位由其他人補滿', () => {
    const r = stepWelcome(WELCOME_IDLE, [g(1, 0), g(2, 1), g(3, 2), g(4, 3), g(5, 4), g(6, 5, HEAD)], map, 10);
    expect(who(r)).toEqual([6, 1, 2]);
    expect(r.now!.until).toBe(10 + 12_000);
  });
  it('AC-SEA-10 等超過 60 秒的不補播（斷線一陣子再連回來）', () => {
    expect(who(stepWelcome(WELCOME_IDLE, [g(1, 0), g(2, 50_000)], map, 61_000))).toEqual([2]);
  });
});

describe('大螢幕上怎麼稱呼', () => {
  it('AC-SEA-08 四種寫法；看不懂的設定不顯示', () => {
    expect(['off', 'nick', 'masked', 'full', 'x'].map((m) => welcomeName(m, '李小哲', '阿哲'))).toEqual(['', '阿哲', '李○哲', '李小哲', '']);
    expect(welcomeName('nick', '李小哲', null)).toBe('李○哲');
    expect(welcomeName('nick', '李小哲', '  ')).toBe('李○哲');
    for (const nick of ['李小哲', '李 小哲', '業務部李小哲']) expect(welcomeName('nick', '李小哲', nick), '暱稱欄填本名照樣遮').toBe('李○哲');
  });
});

describe('座位圖帶的大螢幕設定', () => {
  it('秒數超出範圍不收；賓客手機那一份不帶設定', () => {
    expect(toSeatMap({ ...map, show: { s: 5, h: 12 } })?.show).toEqual({ s: 5, h: 12 });
    for (const show of [{ s: 2, h: 12 }, { s: 5, h: 61 }, { s: 5 }, null, 'x']) expect(toSeatMap({ ...map, show }), JSON.stringify(show)).toBeNull();
    const out = guestSeats({ ...map, on: true, show: { s: 5, h: 12 } })!;
    expect(Object.keys(out)).not.toEqual(expect.arrayContaining(['show']));
    expect(out).not.toHaveProperty('plan');
    expect(out).not.toHaveProperty('on');
    expect(out.tables).toEqual(map.tables);
  });
});
