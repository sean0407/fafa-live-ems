import { useEffect, useState } from 'react';
import type { PartyView } from '@fafa/protocol';
import { NO_MUSIC, musicStops } from '@fafa/core/music';
import type { SongWant } from './bgm';

/** 前奏搶答現在這台該放什麼（AC-GAM-08）。不是這個遊戲、或大螢幕換到別的畫面時是 null，照平常放背景音樂。 */
export function songWant(v: PartyView | null, scene: string, now: number): SongWant | null {
  if (v?.kind !== 'song' || !['ready', 'open', 'closing', 'closed', 'reveal'].includes(v.phase)) return null;
  const here = scene === 'party';
  if (!here && !musicStops(scene)) return null;
  // 預備倒數時安靜；也忘掉上一次放到哪裡，同一首再玩一次會從頭放
  if (v.phase === 'ready' || !v.song?.track) return { track: NO_MUSIC, on: false };
  return { track: v.song.track, on: here && (v.phase === 'reveal' || (v.phase === 'open' && now >= (v.at ?? 0))) };
}
/** 開始放的那一刻準時換過去 */
export function useSongWant(v: PartyView | null, scene: string, skew: number): SongWant | null {
  const [, tick] = useState(0);
  const wait = v?.kind === 'song' && v.phase === 'open' ? (v.at ?? 0) - (Date.now() + skew) : 0;
  useEffect(() => {
    if (wait <= 0) return;
    const t = setTimeout(() => tick((n) => n + 1), wait + 5);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 同一次開始只等一次
  }, [v?.game, v?.round, v?.phase, skew]);
  return songWant(v, scene, Date.now() + skew);
}
