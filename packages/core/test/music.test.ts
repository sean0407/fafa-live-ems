import { describe, expect, it } from 'vitest';
import { isBuiltIn, isOwnTrack, isTrackId, MUSIC_SPOTS, MUSIC_START, TRACK_USES, TRACKS, musicNow, musicUsed, newOwnId, NO_MUSIC, OWN_LIMIT, ownName, pickKey, RECOMMENDED, toMusicSettings, toMusicState, withoutLost, withPick } from '../src/index';

const auto = toMusicSettings(null);
const id = '11111111-2222-4333-8444-555555555555';
const page = (music: string | null = null) => ({ scene: 'intro', intro: { id, kind: 'guest' as const, music } });

describe('內建曲子（AC-CON-21）', () => {
  it('至少 20 首，七種用途各至少 3 首；代號與名稱不重複', () => {
    expect(TRACKS.length).toBeGreaterThanOrEqual(20);
    for (const u of TRACK_USES) expect(TRACKS.filter((t) => t.use === u).length, u).toBeGreaterThanOrEqual(3);
    expect(new Set(TRACKS.map((t) => t.id)).size).toBe(TRACKS.length);
    expect(new Set(TRACKS.map((t) => t.name)).size).toBe(TRACKS.length);
  });
});

describe('現在該放哪一首（AC-BGM-02、03）', () => {
  it('自動：每種場景有自己的；後台選過的優先；抽獎規則和抽獎同一首', () => {
    expect(musicNow(auto, MUSIC_START, { scene: 'draw' })).toBe(RECOMMENDED.draw[0]);
    expect(musicNow(auto, MUSIC_START, { scene: 'rules' })).toBe(RECOMMENDED.draw[0]);
    expect(musicNow({ mode: 'auto', spots: { draw: 'quickfire', quiz: NO_MUSIC } }, MUSIC_START, { scene: 'draw' })).toBe('quickfire');
    expect(musicNow({ mode: 'auto', spots: { quiz: NO_MUSIC } }, MUSIC_START, { scene: 'quiz' })).toBe(NO_MUSIC);
  });
  it('出場：後台指定給這一頁的 → 這一類的；控台今晚換過的最優先，只影響這一頁', () => {
    expect(musicNow(auto, MUSIC_START, page())).toBe(RECOMMENDED.guest[0]);
    expect(musicNow(auto, MUSIC_START, page('starlight'))).toBe('starlight');
    const state = { ...MUSIC_START, picks: { [pickKey('auto', page())]: 'quickfire' } };
    expect(musicNow(auto, state, page('starlight'))).toBe('quickfire');
    expect(musicNow(auto, state, { scene: 'intro', intro: { id: 'x', kind: 'guest' } })).toBe(RECOMMENDED.guest[0]);
  });
  it('自訂圖片、全黑、救場不換曲子；自訂圖片時在控台換了就照換', () => {
    for (const scene of ['image', 'blackout', 'hold']) expect(musicNow(auto, MUSIC_START, { scene }), scene).toBeUndefined();
    expect(musicNow(auto, { ...MUSIC_START, picks: { image: 'starlight' } }, { scene: 'image' })).toBe('starlight');
  });
  it('手動：換場景不動音樂；還沒選就安靜', () => {
    const manual = toMusicSettings({ mode: 'manual', spots: { draw: 'quickfire' } });
    expect(musicNow(manual, MUSIC_START, { scene: 'draw' })).toBe(NO_MUSIC);
    const state = { ...MUSIC_START, picks: { [pickKey('manual', { scene: 'draw' })]: 'triumph' } };
    for (const scene of ['draw', 'quiz', 'standby', 'blackout']) expect(musicNow(manual, state, { scene })).toBe('triumph');
  });
  it('要先下載的：每種場景、每一頁、今晚換過的，不重複；不放音樂的不算', () => {
    expect(musicUsed({ mode: 'auto', spots: { quiz: NO_MUSIC } }, MUSIC_START, [{ music: null }]).sort()).toEqual([...new Set(MUSIC_SPOTS.filter((k) => k !== 'quiz').map((k) => RECOMMENDED[k][0]))].sort());
  });
  it('換一首：暫停中會接著播；記滿 12 個就忘掉最早的，最長的一份也放得進 1 KB 的即時訊息', () => {
    let state = { ...MUSIC_START, on: false };
    for (let i = 10; i < 30; i++) state = withPick(state, `11111111-2222-4333-8444-5555555555${i}`, 'a'.repeat(24));
    expect(state.on).toBe(true);
    expect(Object.keys(state.picks).map((k) => k.slice(-2))).toEqual(Array.from({ length: 12 }, (_, i) => String(i + 18)));
    expect(toMusicState(state)).toEqual(state);
    expect(JSON.stringify({ t: 'music', v: state }).length).toBeLessThan(1024);
    expect(withPick(withPick(MUSIC_START, 'draw', 'a'), 'draw', 'b').picks).toEqual({ draw: 'b' });
  });
  it('收到的資料看不懂就不用', () => {
    expect(toMusicSettings({ mode: 'x', spots: { draw: '../a', nope: 'a', quiz: 'quickfire' } })).toEqual({ mode: 'auto', spots: { quiz: 'quickfire' } });
    expect(toMusicState({ on: true, vol: 50, picks: { draw: 'suspense', [id]: 'none' } })).toEqual({ on: true, vol: 50, picks: { draw: 'suspense', [id]: 'none' } });
    for (const bad of [null, {}, { on: 1, vol: 5, picks: {} }, { on: true, vol: 101, picks: {} }, { on: true, vol: 1.5, picks: {} }, { on: true, vol: 5, picks: { draw: 'A B' } }, { on: true, vol: 5, picks: { '../x': 'a' } }, { on: true, vol: 5, picks: [] },
      { on: true, vol: 5, picks: Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`11111111-2222-4333-8444-5555555555${String(i).padStart(2, '0')}`, 'a'])) }]) expect(toMusicState(bad)).toBeNull();
  });
});

describe('自己的音樂（AC-BGM-08）', () => {
  it('曲名：去掉副檔名與會撐大訊息的字，太長的切短、不切壞表情符號；20 首最長的也放得進一則訊息', () => {
    expect(ownName('公司之歌.mp3')).toBe('公司之歌');
    expect(ownName('.mp3')).toBe('沒有名稱');
    expect(ownName('a"b\\c\n.m4a')).toBe('a b c');
    for (const long of ['很'.repeat(80), '🎉'.repeat(80), `a${'🎉'.repeat(80)}`, '"'.repeat(80) + 'x']) {
      const n = ownName(`${long}.mp3`);
      expect(n.length).toBeLessThanOrEqual(20);
      expect(() => encodeURIComponent(n)).not.toThrow();
      expect(JSON.stringify({ t: 'songs', v: Array(OWN_LIMIT).fill([newOwnId(), n]) }).length).toBeLessThan(1024);
    }
  });
  it('代號：控台選得到、後台不能選；放不出來的當作沒選過', () => {
    const id = newOwnId();
    expect(isOwnTrack(id) && isTrackId(id)).toBe(true);
    expect(isBuiltIn(id)).toBe(false);
    const state = { on: true, vol: 70, picks: { draw: id, quiz: 'triumph' } };
    expect(toMusicState(state)).toEqual(state);
    expect(musicNow(toMusicSettings(null), state, { scene: 'draw' })).toBe(id);
    expect(withoutLost(state, () => true)).toBe(state);
    expect(withoutLost(state, () => false).picks).toEqual({ quiz: 'triumph' });
    expect(musicNow(toMusicSettings(null), withoutLost(state, () => false), { scene: 'draw' })).toBe(RECOMMENDED.draw[0]);
    // 審查回歸：手動時也不會變成沒聲音
    const manual = { on: true, vol: 70, picks: { manual: id } };
    expect(musicNow(toMusicSettings({ mode: 'manual' }), withoutLost(manual, () => false), { scene: 'draw' })).toBe(RECOMMENDED.standby[0]);
  });
});

describe('審查回歸：控台比舞台新，送來這一版沒有的曲子', () => {
  const auto = { mode: 'auto' as const, spots: { draw: 'from-future' } };
  const at = { scene: 'draw' };
  it('當作沒選過，放推薦的，不會變成沒聲音；舊的曲子代號照樣能用', () => {
    expect(musicNow(auto, MUSIC_START, at)).toBe(RECOMMENDED.draw[0]);
    expect(musicNow(auto, { ...MUSIC_START, picks: { draw: 'from-future' } }, at)).toBe(RECOMMENDED.draw[0]);
    expect(musicNow({ mode: 'manual', spots: {} }, { ...MUSIC_START, picks: { manual: 'from-future' } }, at)).toBe(RECOMMENDED.standby[0]);
    expect(musicUsed(auto, MUSIC_START, [])).toContain(RECOMMENDED.draw[0]);
    for (const id of ['starlight', 'spotlight', 'triumph', 'suspense', 'quickfire']) expect(musicNow({ mode: 'auto', spots: { draw: id } }, MUSIC_START, at)).toBe(id);
  });
  it('不放音樂、自己的音樂照舊', () => {
    expect(musicNow({ mode: 'auto', spots: { draw: NO_MUSIC } }, MUSIC_START, at)).toBe(NO_MUSIC);
    expect(musicNow(auto, { ...MUSIC_START, picks: { draw: 'my-0123abcd' } }, at)).toBe('my-0123abcd');
  });
});
