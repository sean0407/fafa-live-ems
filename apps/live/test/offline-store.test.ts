import { describe, expect, it } from 'vitest';
import { SOUND_SET } from '@fafa/core/music';
import { LOCAL_OFFLINE_MAX_MS, localExpired, offlineReady, reportSince, staleLocalOffline, type OfflinePack } from '../src/offline-store';

const HOUR = 3_600_000;
const pack = (date: string, rehearsal = false) => ({ event: { date }, look: { rehearsal } }) as unknown as OfflinePack;
const at = (iso: string) => new Date(iso).getTime();

describe('離線就緒（AC-OFF-01）', () => {
  it('程式、活動資料、圖片、長期保存、沒過期：全部到齊才算，少任何一項都不算', () => {
    const day = at('2027-01-15T00:00:00');
    const local = { pack: pack('2027-01-15'), savedAt: day, media: true, tunes: SOUND_SET };
    expect(offlineReady(true, true, local, day)).toBe(true);
    expect(offlineReady(false, true, local, day), '程式沒存好').toBe(false);
    expect(offlineReady(true, false, local, day), '瀏覽器不肯長期保存').toBe(false);
    expect(offlineReady(true, null, local, day), '還不知道肯不肯').toBe(false);
    expect(offlineReady(true, true, null, day), '沒有活動資料').toBe(false);
    expect(offlineReady(true, true, { ...local, media: false }, day), '圖片沒存好').toBe(false);
    expect(offlineReady(true, true, { ...local, tunes: undefined }, day), '音樂沒存好').toBe(false);
    // 審查回歸：上一版記的 true、別版的清單都不算，換過的曲子還沒下載
    for (const tunes of [true, 'cue-old.m4a']) expect(offlineReady(true, true, { ...local, tunes }, day), '存的是別的版本').toBe(false);
    expect(offlineReady(true, true, local, day + 49 * HOUR), '過期').toBe(false);
  });
});

describe('這台電腦存的離線資料什麼時候該刪', () => {
  it('活動日結束後 24 小時以內留著，超過就刪；日期讀不出來的也刪', () => {
    const day = new Date('2027-01-15T00:00:00').getTime();
    expect(localExpired({ pack: pack('2027-01-15'), savedAt: day }, day - 3 * 24 * HOUR)).toBe(false);
    expect(localExpired({ pack: pack('2027-01-15'), savedAt: day }, day + 47 * HOUR)).toBe(false);
    expect(localExpired({ pack: pack('2027-01-15'), savedAt: day }, day + 49 * HOUR)).toBe(true);
    expect(localExpired({ pack: pack('不是日期'), savedAt: day }, day)).toBe(true);
  });

  it('審查回歸：彩排分身的資料存了超過 24 小時就刪（就算活動日還很久）；正式活動不受這條影響', () => {
    const saved = at('2026-12-20T10:00:00');
    expect(localExpired({ pack: pack('2027-03-01', true), savedAt: saved }, saved + 23 * HOUR)).toBe(false);
    expect(localExpired({ pack: pack('2027-03-01', true), savedAt: saved }, saved + 25 * HOUR)).toBe(true);
    expect(localExpired({ pack: pack('2027-03-01', false), savedAt: saved }, saved + 25 * HOUR)).toBe(false);
  });
});

describe('審查回歸：沒有網路時在這台切的離線，連上後能不能自動補報', () => {
  const now = at('2027-01-15T19:00:00');
  const since = new Date(now - 10 * 60_000).toISOString();

  it('同一個主控世代、剛剛切的：可以補報', () => {
    expect(staleLocalOffline({ since, epoch: 3 }, { holder: 'me', epoch: 3 }, now)).toBe(false);
  });

  it('中間換過主控（世代不一樣）——就算又換回這台——不自動套用', () => {
    expect(staleLocalOffline({ since, epoch: 3 }, { holder: 'me', epoch: 5 }, now)).toBe(true);
  });

  it('這台已經不是主控：不補報', () => {
    expect(staleLocalOffline({ since, epoch: 3 }, { holder: 'other', epoch: 4 }, now)).toBe(true);
    expect(staleLocalOffline({ since, epoch: 3 }, { holder: 'none', epoch: 3 }, now)).toBe(true);
  });

  it('放太久的（例如前一天彩排留下的）、讀不出來的：不補報', () => {
    expect(staleLocalOffline({ since: new Date(now - LOCAL_OFFLINE_MAX_MS - 60_000).toISOString(), epoch: 3 }, { holder: 'me', epoch: 3 }, now)).toBe(true);
    expect(staleLocalOffline({ since: '亂寫', epoch: 3 }, { holder: 'me', epoch: 3 }, now)).toBe(true);
  });

  it('切的時候時鐘快了、後來校正好：同一個世代照樣補報，開始時間算現在', () => {
    const later = new Date(now + 2 * HOUR).toISOString();
    expect(staleLocalOffline({ since: later, epoch: 3 }, { holder: 'me', epoch: 3 }, now)).toBe(false);
    expect(staleLocalOffline({ since: later, epoch: 3 }, { holder: 'me', epoch: 5 }, now)).toBe(true);
    expect(reportSince(later, now)).toBe(new Date(now).toISOString());
    expect(reportSince(since, now)).toBe(since);
  });

  it('沒有記世代的舊紀錄：只看是不是主控與時間', () => {
    expect(staleLocalOffline({ since }, { holder: 'me', epoch: 9 }, now)).toBe(false);
    expect(staleLocalOffline({ since: new Date(now + HOUR).toISOString() }, { holder: 'me', epoch: 9 }, now)).toBe(true);
  });
});
