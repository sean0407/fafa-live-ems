import { describe, expect, it } from 'vitest';
import { lampOf } from '../src/lamp';

const fine = { fatal: false, status: 'online' as const, offline: false, holder: 'me' as const, stages: 1, sound: null, ready: true };
describe('控台的狀態燈（AC-CON-04）', () => {
  it('都正常時是一句話', () => expect(lampOf(fine)).toEqual({ k: 'ok', text: '一切正常' }));
  it('同時有好幾件事時，只說最要緊的那一件', () => {
    const all = { fatal: true, status: 'reconnecting' as const, offline: true, holder: 'other' as const, stages: 0, sound: '沒聲音', ready: false };
    const steps: [Partial<typeof fine> | object, string][] = [
      [{}, '不能操作'], [{ fatal: false }, '離線進行中'], [{ offline: false }, '重新連線中'], [{ status: 'online' }, '這台只能看'],
      [{ holder: 'me' }, '大螢幕還沒連上'], [{ stages: 1 }, '舞台沒有聲音'], [{ sound: null }, '斷網備援準備中'], [{ ready: true }, '一切正常'],
    ];
    let now = all as Parameters<typeof lampOf>[0];
    for (const [fix, text] of steps) { now = { ...now, ...fix }; expect(lampOf(now).text).toBe(text); }
  });
  it('沒有權限、還沒確認主控、離線紀錄沒補傳、大螢幕畫面有問題時，不會說正常', () => {
    const all = { ...fine, denied: true, confirmed: false, unsynced: true, screen: '大螢幕沒收到' };
    expect(lampOf(all)).toEqual({ k: 'bad', text: '沒有操作權限' });
    expect(lampOf({ ...all, denied: false }).text).toBe('確認主控中');
    expect(lampOf({ ...all, denied: false, confirmed: true }).text).toBe('離線紀錄補傳中');
    expect(lampOf({ ...all, denied: false, confirmed: true, unsynced: false })).toEqual({ k: 'warn', text: '大螢幕沒收到' });
  });
  it('還不知道有沒有舞台、還沒問到主控時，不說有問題', () => {
    expect(lampOf({ ...fine, stages: null }).k).toBe('ok');
    expect(lampOf({ ...fine, holder: null }).k).toBe('wait');
    expect(lampOf({ ...fine, holder: 'none' }).text).toBe('還沒有主控');
  });
});
