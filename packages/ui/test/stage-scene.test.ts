import { describe, expect, it } from 'vitest';
import type { DrawView } from '@fafa/protocol';
import { LAYOUT_START } from '@fafa/core/stage-layout';
import { DEFAULT_WINNER_DISPLAY } from '@fafa/core/winner';
import { showDraw, toShow } from '../src/StageScene';

// 舞台的狀態交給立體場景之前的整理：場景不能提早知道得獎者，名字要照主辦的設定遮好。

const prize = { id: 'p1', name: '頭獎', animation: 'slot', image: null, quantity: 1, left: 1, kind: 'normal', provider: null } as const;
const ready = { phase: 'ready', prize, count: 1, eligible: 9 } as unknown as DrawView;
const spin = (over: object = {}) => ({ phase: 'spinning', prize, count: 1, id: 'd1', seq: 1, round: 1, sample: ['王小明', '林志強'], ...over }) as unknown as DrawView;
const won = (winners: object[], over: object = {}) => ({ phase: 'revealed', prize, count: winners.length, id: 'd1', seq: 1, round: 1, winners, ...over }) as unknown as DrawView;
const W = { id: 'w1', n: '歐陽志強', d: '業務部', e: '123' };
const MASK = { ...DEFAULT_WINNER_DISPLAY, mask: true };

describe('抽獎給場景的資料', () => {
  it('揭曉前沒有得獎者的名字，只有伺服器給的輪播名字', () => {
    expect(showDraw(ready, DEFAULT_WINNER_DISPLAY, false)).toMatchObject({ phase: 'ready', single: true, name: null, sample: [], live: 0 });
    // 就算收到的資料裡多了得獎者（不該發生），轉動時也不會交給場景
    const leak = showDraw(spin({ winners: [W] }), DEFAULT_WINNER_DISPLAY, false);
    expect(leak).toMatchObject({ phase: 'spinning', name: null, sample: ['王小明', '林志強'] });
    expect(JSON.stringify(leak)).not.toContain('歐陽志強');
  });
  it('主辦選了遮名：輪播的名字、得獎者都遮', () => {
    expect(showDraw(spin(), MASK, false).sample).toEqual(['王○明', '林○強']);
    expect(JSON.stringify(showDraw(won([W]), MASK, false))).not.toContain('歐陽志強');
  });
  it('一位才用大字；作廢的標出來、不算人數；很多位時不交出名字', () => {
    expect(showDraw(won([W]), DEFAULT_WINNER_DISPLAY, false)).toMatchObject({ single: true, name: '歐陽志強', voided: false, live: 1 });
    expect(showDraw(won([{ ...W, v: true }]), DEFAULT_WINNER_DISPLAY, false)).toMatchObject({ single: true, voided: true, live: 0 });
    expect(showDraw(won([W, { ...W, id: 'w2', v: true }]), DEFAULT_WINNER_DISPLAY, false)).toMatchObject({ single: false, name: null, live: 1 });
  });
  it('系統開了減少動態：不跑大字輪播', () => {
    expect(showDraw(spin(), DEFAULT_WINNER_DISPLAY, true).single).toBe(false);
  });
});

describe('哪個畫面演什麼', () => {
  const base = { own: null, photo: null, name: '春酒', brand: '#d9232e', feed: { n: 3, total: 10 }, recent: ['王○明'], qr: false, draw: null, display: DEFAULT_WINNER_DISPLAY, reduced: false };
  it('待機、歡迎牆、抽獎各演各的；規則與名單共用一種；問答、圖片、全黑時場景休息', () => {
    const at = (view: string) => toShow({ ...base, view }).view;
    expect(['standby', 'welcome', 'draw', 'rules', 'winners', 'quiz', 'team', 'image', 'blackout'].map(at)).toEqual(['standby', 'welcome', 'draw', 'board', 'board', 'rest', 'rest', 'rest', 'rest']);
  });
  it('抽獎的資料只在抽獎畫面給；還沒有人數時是 0', () => {
    expect(toShow({ ...base, view: 'welcome', draw: won([W]) }).draw).toBeNull();
    expect(toShow({ ...base, view: 'draw', draw: won([W]) }).draw).toMatchObject({ name: '歐陽志強' });
    expect(toShow({ ...base, view: 'welcome', feed: null })).toMatchObject({ n: 0, total: 0 });
  });
  it('審查回歸：主辦自己寫的待機大標與歡迎牆標題，畫在場景裡的字也要換；別的畫面照用活動名稱', () => {
    const own = { ...base, own: { texts: { title: '沃克思之夜', welcome: '歡迎回家' } } };
    expect(toShow({ ...own, view: 'standby' })).toMatchObject({ title: '沃克思之夜', hello: '歡迎回家' });
    expect(toShow({ ...own, view: 'draw' }).title).toBe('春酒');
    expect(toShow({ ...base, view: 'standby' })).toMatchObject({ title: '春酒', hello: '歡迎光臨' });
  });
  it('自己排位置的畫面：字放在網頁上，場景不再畫一次', () => {
    const own = { texts: { title: '沃克思之夜' }, layout: { standby: LAYOUT_START.standby, intro: LAYOUT_START.intro } };
    expect(toShow({ ...base, own, view: 'standby' })).toMatchObject({ title: '', bare: true });
    expect(toShow({ ...base, own, view: 'welcome' }).bare).toBe(false);
    expect(toShow({ ...base, own, view: 'draw' }).title).toBe('春酒');
    const intro = { id: 'i', kind: 'host', name: '林主持', title: '', line: '', photo: null } as const;
    expect(toShow({ ...base, own, view: 'intro', intro }).intro?.big).toBeNull();
    expect(toShow({ ...base, view: 'intro', intro }).intro?.big).toBe('林主持');
  });
});
