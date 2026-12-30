import { describe, expect, it } from 'vitest';
import { applySong, newPartyFlow, PARTY_DEFAULTS, partyMain, tickParty, toPartyOptions, type PartyFlow } from '../src/party.js';
import { BUZZ_LAG_MS, buzzMs, isSongList, mergeBuzz, rankSongs } from '../src/song.js';

const opts = { ...PARTY_DEFAULTS, limit: 30 };
const at = (over: object = {}) => ({ total: 2, who: false, next: false, won: 0, delay: 500, ...over });
const flow = (over: Partial<PartyFlow>): PartyFlow => ({ ...newPartyFlow(3, 0), ...over });

describe('前奏搶答：規則（AC-GAM-08）', () => {
  it('比前奏開始到按下的時間：網路慢不吃虧，也不能謊報很早就按', () => {
    expect(buzzMs(800, 1_400)).toBe(800);
    expect(buzzMs(2_000, 1_400)).toBe(1_400);
    expect(buzzMs(0, 5_000)).toBe(5_000 - BUZZ_LAG_MS);
    expect(buzzMs(100, -5)).toBeNull();
  });
  it('反應快的在前；每人只算第一次；答過的不能再搶', () => {
    const q = mergeBuzz([['b', 900]], [['a', 700], ['b', 100], ['c', 950], ['a', 1]], ['c']);
    expect(q).toEqual([['a', 700], ['b', 900]]);
    expect(mergeBuzz([], [['z', 5], ['y', 5]], [])).toEqual([['y', 5], ['z', 5]]);
  });
  it('同分同名次', () => {
    expect(rankSongs([{ a: 'x', c: 1 }, { a: 'y', c: 3 }, { a: 'z', c: 1 }]).map((p) => [p.a, p.r])).toEqual([['y', 1], ['x', 2], ['z', 2]]);
  });
  it('一首一首走：搶到、答錯換下一位、沒人就繼續放、答對、下一首、名次', () => {
    let f = applySong(flow({}), 'next', flow({}).step, 0, opts, at()) as PartyFlow;
    expect(f.phase).toBe('ready');
    f = tickParty(f, f.readyUntil!, 'song', opts, 0, 500)!;
    expect(f).toMatchObject({ phase: 'open', no: 1, round: 4, end: f.at! + 30_000 });
    f = applySong(f, 'close', f.step, 0, opts, at()) as PartyFlow;
    expect(f.phase).toBe('closed');
    expect(applySong(f, 'next', f.step, 0, opts, at({ who: true }))).toBe('bad_state');
    expect(applySong(f, 'right', f.step, 0, opts, at())).toBe('bad_state');
    f = applySong(f, 'wrong', f.step, 0, opts, at({ who: true, next: true })) as PartyFlow;
    expect(f).toMatchObject({ phase: 'closed', round: 4 });
    f = applySong(f, 'wrong', f.step, 1_000, opts, at({ who: true })) as PartyFlow;
    expect(f).toMatchObject({ phase: 'open', no: 1, round: 5, at: 1_500, end: 31_500 });
    f = applySong(applySong(f, 'close', f.step, 0, opts, at()) as PartyFlow, 'right', f.step + 1, 0, opts, at({ who: true, won: 1 })) as PartyFlow;
    expect(f).toMatchObject({ phase: 'reveal', won: 1 });
    expect(applySong(f, 'end', f.step, 0, opts, at())).toBe('bad_state');
    expect(applySong(f, 'close', f.step, 0, opts, at())).toMatchObject({ phase: 'final' });
    f = tickParty(applySong(f, 'next', f.step, 0, opts, at()) as PartyFlow, 9e9, 'song', opts, 0, 500)!;
    expect(f).toMatchObject({ phase: 'open', no: 2, round: 6 });
    f = applySong(applySong(f, 'close', f.step, 0, opts, at()) as PartyFlow, 'next', f.step + 1, 0, opts, at()) as PartyFlow;
    expect(f.phase).toBe('reveal');
    expect(applySong(f, 'next', f.step, 0, opts, at())).toMatchObject({ phase: 'final' });
    expect(applySong({ ...f, won: 0 }, 'next', f.step, 0, opts, at())).toMatchObject({ phase: 'ended' });
    expect(applySong(f, 'next', f.step - 1, 0, opts, at())).toBe('stale');
  });
  it('控台的大按鈕：搶到了是「答對」，沒人搶是「公布歌名」', () => {
    const v = (phase: PartyFlow['phase'], song: object, over: object = {}) => partyMain({ ...flow({ phase, no: 1, ...over }), song: { total: 2, ...song } } as never, opts, 'song')?.label;
    expect(v('lobby', {}, { no: 0 })).toBe('放第 1 首');
    expect(v('open', {})).toBe('停');
    expect(v('closed', { who: {} })).toBe('答對');
    expect(v('closed', {})).toBe('公布歌名');
    expect(v('reveal', {})).toBe('放第 2 首');
    expect(v('reveal', {}, { no: 2, won: 1 })).toBe('公布名次');
  });
  it('歌單只收這台自己的音樂；舊的控台沒送歌單也能開別的遊戲', () => {
    expect(isSongList(['my-0123abcd'])).toBe(true);
    for (const bad of [['can-can'], ['my-0123abcd', 'my-0123abcd'], 'x', Array.from({ length: 21 }, (_, i) => `my-000000${String(i).padStart(2, '0')}`)]) expect(isSongList(bad)).toBe(false);
    expect(toPartyOptions({ limit: 10, keep: 1, tie: false, range: 0 })).toMatchObject({ songs: [], buzz: true, licensed: false });
  });
});
