import { describe, expect, it } from 'vitest';
import type { StageImage, StageIntro } from '@fafa/protocol';
import { mediaUrls, photoExpired, type OfflinePack } from '../src/offline-store';
import { airedOld, imageGone, introNow, keepAired, oldPhotos, sceneToShow, toList, type Shown } from '../src/stage-images';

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
    expect(imageGone(want, { images: [image('b')], intros: [], asked: 1000 })).toBe(true);
    expect(imageGone(want, { images: [], intros: [], asked: 2000 })).toBe(true);
    expect(imageGone(want, { images: [image('a')], intros: [], asked: 2000 })).toBe(false);
    expect(imageGone(want, { images: [image('b')], intros: [], asked: 999 })).toBe(false);
    expect(imageGone(want, null)).toBe(false);
    expect(imageGone(null, { images: [], intros: [], asked: 2000 })).toBe(false);
  });
});

describe('舞台切到出場頁（AC-ENT-01、02、03）', () => {
  const before: Shown = { scene: 'welcome', image: null };
  const intro = (id: string, photo: string | null = null): StageIntro => ({ id, kind: 'guest', name: '林美華', title: '總經理', line: '', photo });
  const want: Shown = { scene: 'intro', image: 'a' };

  it('沒有照片：馬上換；有照片：載好才換，載不到就放沒有照片的版面', () => {
    expect(sceneToShow(want, 'loading', before, intro('a'))).toEqual({ scene: 'intro', image: 'a', intro: intro('a'), photo: null });
    const withPhoto = intro('a', '/p');
    expect(sceneToShow(want, 'loading', before, withPhoto)).toEqual(before);
    expect(sceneToShow(want, 'ready', before, withPhoto)).toEqual({ scene: 'intro', image: 'a', intro: withPhoto, photo: '/p' });
    expect(sceneToShow(want, 'failed', before, withPhoto)).toEqual({ scene: 'intro', image: 'a', intro: withPhoto, photo: null });
  });

  it('那一頁被刪掉：回到待機；清單還沒讀到：留著上一個畫面', () => {
    expect(sceneToShow(want, 'loading', before, null)).toEqual({ scene: 'standby', image: null });
    expect(sceneToShow(want, 'loading', before, undefined)).toEqual(before);
    expect(sceneToShow({ scene: 'intro', image: null }, 'ready', before, undefined)).toEqual({ scene: 'standby', image: null });
  });

  it('審查回歸：舊的伺服器沒有給出場頁：當作沒有，不會壞掉', () => {
    expect(toList({ images: [image('a')] }, 5)).toEqual({ images: [image('a')], intros: [], music: { mode: 'auto', spots: {} }, seats: null, asked: 5 });
  });

  it('審查回歸：刪掉或換過的照片從這台電腦清掉；別場活動的、還在用的、全螢幕圖片不動', () => {
    const kept = ['/api/look/e/intro-a-1', '/api/look/e/intro-a-2', '/api/look/e/intro-b-1', '/api/look/f/intro-c-1', '/api/look/e/stage-x'];
    expect(oldPhotos('e', kept, [intro('a', '/api/look/e/intro-a-2')])).toEqual(['/api/look/e/intro-a-1', '/api/look/e/intro-b-1']);
  });

  it('審查回歸：沒有離線資料的電腦，出場照片存超過 7 天就清掉', () => {
    const [id, other] = ['11111111-2222-4333-8444-555555555555', '21111111-2222-4333-8444-555555555555'];
    const now = Date.parse('2027-02-10T00:00:00Z');
    const old = 'Mon, 01 Feb 2027 00:00:00 GMT';
    expect(photoExpired(`/api/look/${id}/intro-a`, old, new Set(), now)).toBe(true);
    expect(photoExpired(`/api/look/${id}/intro-a`, null, new Set(), now)).toBe(true);
    expect(photoExpired(`/api/look/${id}/intro-a`, 'Tue, 09 Feb 2027 00:00:00 GMT', new Set([other]), now)).toBe(false);
    expect(photoExpired(`/api/look/${id}/intro-a`, old, new Set([id]), now)).toBe(false);
    expect(photoExpired(`/api/look/${id}/stage-a`, old, new Set(), now)).toBe(false);
  });

  it('是哪一頁：同一台電腦的控台給的先用；清單比較舊就再等一下，新的清單也沒有才算刪掉', () => {
    const at = { ref: 'a', since: 1000 };
    const list = (asked: number, ...ids: string[]) => ({ images: [], intros: ids.map((i) => intro(i)), asked });
    expect(introNow(at, null, intro('a'))).toEqual(intro('a'));
    expect(introNow(at, list(2000, 'a'), intro('b'))).toEqual(intro('a'));
    expect(introNow(at, list(999, 'b'), null)).toBeUndefined();
    expect(introNow(at, null, null)).toBeUndefined();
    expect(introNow(at, list(1000, 'b'), null)).toBeNull();
    expect(introNow(null, list(2000), null)).toBeUndefined();
  });
});

describe('離線資料的圖片', () => {
  const pack = (images?: StageImage[], intros?: { photo: string | null }[]) => ({ look: { logo: '/api/look/e/logo-1', bg: null, bgSmall: null, seatmap: null }, prizes: [], quizzes: [], ...(images ? { images } : {}), ...(intros ? { intros } : {}) }) as unknown as OfflinePack;
  it('全螢幕圖片也要存到這台電腦（沒存好就不算離線就緒）；舊的資料包沒有清單也不會壞', () => {
    expect(mediaUrls(pack([image('a'), image('b')]))).toEqual(['/api/look/e/logo-1', '/api/look/e/stage-a', '/api/look/e/stage-b']);
    expect(mediaUrls(pack())).toEqual(['/api/look/e/logo-1']);
    // 各畫面的背景只有空白主題用得到；換回別的主題就不下載
    const withBgs = (theme: string) => { const p = pack(); return { ...p, look: { ...p.look, theme, bgs: { draw: '/api/look/e/bg_draw-1' } } } as OfflinePack; };
    expect(mediaUrls(withBgs('blank'))).toContain('/api/look/e/bg_draw-1');
    expect(mediaUrls(withBgs('ticket'))).not.toContain('/api/look/e/bg_draw-1');
    // 出場頁的照片也要（沒有照片的那幾頁不算）
    expect(mediaUrls(pack([], [{ photo: '/api/look/e/intro-1' }, { photo: null }]))).toEqual(['/api/look/e/logo-1', '/api/look/e/intro-1']);
  });
});

describe('正在播的出場頁（AC-ONE-09）', () => {
  const page = (name: string) => ({ id: 'a', kind: 'host' as const, name, title: '', line: '', photo: null });
  const want = (n: number, since: number) => ({ ref: 'a', n, since });
  it('播出之後問到的內容留著，後來改的不換；再播一次才換', () => {
    const first = keepAired(null, want(1, 1000), page('舊'), 900)!;
    expect(first).toMatchObject({ sure: false });
    // 按播出之前問到的清單可能是舊的：還能換成剛問到的
    const sure = keepAired(first, want(1, 1000), page('剛存的'), 1001)!;
    expect(sure).toMatchObject({ sure: true, intro: { name: '剛存的' } });
    const kept = keepAired(sure, want(1, 1000), page('新'), 2000)!;
    expect(kept).toBe(sure);
    expect(airedOld(kept, page('新'))).toBe(true);
    expect(airedOld(kept, page('剛存的'))).toBe(false);
    expect(keepAired(kept, want(2, 3000), page('新'), 2000)).toMatchObject({ sure: false, intro: { name: '新' } });
  });
  it('整頁刪掉就收掉；沒有網路時照手上的', () => {
    const sure = keepAired(null, want(1, 1000), page('舊'), 1001)!;
    expect(keepAired(sure, want(1, 1000), null, 2000)).toBeNull();
    expect(keepAired(sure, null, page('舊'), 2000)).toBeNull();
    expect(keepAired(null, want(1, 1000), page('舊'), null)).toMatchObject({ sure: false });
  });
});
