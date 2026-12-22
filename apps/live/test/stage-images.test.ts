import { describe, expect, it } from 'vitest';
import type { StageImage } from '@fafa/protocol';
import { mediaUrls, type OfflinePack } from '../src/offline-store';
import { imageGone, sceneToShow, type Shown } from '../src/stage-images';

const image = (ref: string): StageImage => ({ id: ref, name: ref, ref, image: `/api/look/e/stage-${ref}` });

describe('舞台切到自訂圖片（AC-LIV-01）', () => {
  const before: Shown = { scene: 'welcome', image: null };

  it('圖還沒載入好：留著上一個畫面（不閃白）；載入好才換上去', () => {
    expect(sceneToShow({ scene: 'image', image: 'a' }, 'loading', before)).toEqual(before);
    expect(sceneToShow({ scene: 'image', image: 'a' }, 'ready', before)).toEqual({ scene: 'image', image: 'a' });
    // 從一張圖換到另一張：前一張留到新的好了為止
    expect(sceneToShow({ scene: 'image', image: 'b' }, 'loading', { scene: 'image', image: 'a' })).toEqual({ scene: 'image', image: 'a' });
  });

  it('載不到、沒說是哪一張：回到待機，不留空白或壞圖', () => {
    expect(sceneToShow({ scene: 'image', image: 'a' }, 'failed', { scene: 'image', image: 'a' })).toEqual({ scene: 'standby', image: null });
    expect(sceneToShow({ scene: 'image', image: null }, 'loading', before)).toEqual({ scene: 'standby', image: null });
  });

  it('切到別的場景：馬上切，不管圖片載入得怎樣', () => {
    for (const load of ['loading', 'ready', 'failed'] as const) expect(sceneToShow({ scene: 'blackout', image: 'a' }, load, { scene: 'image', image: 'a' })).toEqual({ scene: 'blackout', image: null });
  });

  it('清單裡沒有這張就是被刪掉了；但只信開始顯示之後才問到的清單（剛上傳就切過去時，手上的是舊清單）', () => {
    const want = { ref: 'a', since: 1000 };
    expect(imageGone(want, { images: [image('b')], asked: 1000 })).toBe(true);
    expect(imageGone(want, { images: [], asked: 2000 })).toBe(true);
    expect(imageGone(want, { images: [image('a')], asked: 2000 })).toBe(false);
    expect(imageGone(want, { images: [image('b')], asked: 999 })).toBe(false);
    expect(imageGone(want, null)).toBe(false);
    expect(imageGone(null, { images: [], asked: 2000 })).toBe(false);
  });
});

describe('離線資料的圖片', () => {
  const pack = (images?: StageImage[]) => ({ look: { logo: '/api/look/e/logo-1', bg: null, bgSmall: null, seatmap: null }, prizes: [], quizzes: [], ...(images ? { images } : {}) }) as unknown as OfflinePack;
  it('舞台圖片也要存到這台電腦（沒存好就不算離線就緒）；舊的資料包沒有清單也不會壞', () => {
    expect(mediaUrls(pack([image('a'), image('b')]))).toEqual(['/api/look/e/logo-1', '/api/look/e/stage-a', '/api/look/e/stage-b']);
    expect(mediaUrls(pack())).toEqual(['/api/look/e/logo-1']);
  });
});
