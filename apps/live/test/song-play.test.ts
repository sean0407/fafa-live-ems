import { describe, expect, it } from 'vitest';
import type { PartyView } from '@fafa/protocol';
import { songWant } from '../src/song-play';
import { forStage, localSongView } from '../src/SongGame';
import { newPartyFlow } from '@fafa/core/party';

const v = (phase: PartyView['phase'], over: object = {}) => ({ game: 'g', kind: 'song', step: 1, phase, round: 1, no: 1, n: 0, keep: 1, tie: false, left: null, at: 100, song: { total: 2, buzz: true, track: 'my-0000000a' }, ...over }) as PartyView;
describe('前奏搶答：舞台放什麼（AC-GAM-08）', () => {
  it('倒數時安靜，時間一到才放；有人搶到就停；公布歌名時接著放；沒在玩照平常', () => {
    expect(songWant(v('ready'), 'party', 0)).toEqual({ track: 'none', on: false });
    expect(songWant(v('open'), 'party', 99)).toEqual({ track: 'my-0000000a', on: false });
    expect(songWant(v('open'), 'party', 100)).toEqual({ track: 'my-0000000a', on: true });
    expect(songWant(v('closed'), 'party', 500)!.on).toBe(false);
    expect(songWant(v('reveal'), 'party', 500)!.on).toBe(true);
    for (const p of ['lobby', 'final', 'ended'] as const) expect(songWant(v(p), 'party', 0)).toBeNull();
    expect(songWant({ ...v('open'), kind: 'rps' } as PartyView, 'party', 500)).toBeNull();
  });
  it('救場、全黑：停下來但記得放到哪；換到別的畫面放平常的音樂', () => {
    expect(songWant(v('open'), 'hold', 500)).toEqual({ track: 'my-0000000a', on: false });
    expect(songWant(v('open'), 'welcome', 500)).toBeNull();
  });
  it('離線：公布之前給舞台的資料沒有歌名', () => {
    const g = { game: 'g', list: [{ id: 'my-0000000a', name: '朋友' }], limit: 30, flow: { ...newPartyFlow(0, 0), phase: 'open' as const, no: 1, at: 1, end: 2 } };
    expect(localSongView(g).song!.title).toBe('朋友');
    expect(forStage(localSongView(g)).song).toEqual({ total: 1, buzz: false, track: 'my-0000000a' });
  });
});
