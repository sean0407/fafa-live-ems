import { useEffect, useRef, useState } from 'react';
import type { DrawView } from '@fafa/protocol';
import type { SceneKind } from '@fafa/core/color';
import { maskName, winnerLine, type WinnerDisplay } from '@fafa/core/winner';
import type { Show, ShowDraw, StageShow } from '@fafa/scenes/show';
import { useReducedMotion } from './motion';

const LOAD = {
  hall: () => import('@fafa/scenes/stage-hall'),
  box: () => import('@fafa/scenes/stage-box'),
  wall: () => import('@fafa/scenes/stage-wall'),
};

/** 抽獎現在的樣子整理給場景用。名字照主辦的設定遮好；揭曉前拿不到得獎者（DrawView 裡就沒有）。 */
export function showDraw(draw: DrawView, display: WinnerDisplay, reduced: boolean): ShowDraw {
  const id = draw.phase === 'ready' ? `ready:${draw.prize.id}` : draw.id;
  const base = { id, phase: draw.phase, prize: draw.prize.name, image: !!draw.prize.image, name: null, voided: false, live: 0, sample: [] as string[] };
  if (draw.phase === 'ready') return { ...base, single: draw.count === 1 };
  if (draw.phase === 'spinning') return { ...base, single: draw.count === 1 && draw.prize.animation === 'slot' && !reduced, sample: display.mask ? draw.sample.map(maskName) : draw.sample };
  const one = draw.winners.length === 1 ? draw.winners[0]! : null;
  return { ...base, single: one !== null, name: one && winnerLine(one, display).name, voided: !!one?.v, live: draw.winners.filter((w) => !w.v).length };
}

/** 舞台（或後台預覽）現在的樣子整理給場景用。畫面名稱照舞台的；問答、圖片、全黑時場景休息。 */
export function toShow({ view, name, brand, feed, recent, qr, draw, display, reduced }: {
  view: string; name: string; brand: string; feed: { n: number; total: number } | null; recent: readonly string[]; qr: boolean;
  draw: DrawView | null; display: WinnerDisplay; reduced: boolean;
}): Show {
  const at = view === 'rules' || view === 'winners' ? 'board' : view === 'standby' || view === 'welcome' || view === 'draw' ? view : 'rest';
  return { view: at, title: name || '發發互動', n: feed?.n ?? 0, total: feed?.total ?? 0, recent, qr, brand, draw: at === 'draw' && draw ? showDraw(draw, display, reduced) : null };
}

/** 開了省流量模式：場景要多抓約 200 KB 的程式，不抓 */
const thrifty = () => !!(navigator as { connection?: { saveData?: boolean } }).connection?.saveData;

/** 顯示卡偶爾會把畫面收走（電腦睡醒、換螢幕）：自己重來一次；第二次還是不行就留在平面版 */
const TRIES = 2;

/**
 * 立體場景的畫布。文字與按鈕都在別的地方：場景還沒載好、畫不出來、或電腦跑不動時，原本的平面版就在下面。
 * onLive：場景開始畫了（true）或收起來了（false）。onGone：這台電腦演不動，不再試了（true）。
 */
export function StageScene({ kind, show, onLive, onGone }: { kind: SceneKind; show: Show; onLive: (on: boolean) => void; onGone?: (gone: boolean) => void }) {
  const host = useRef<HTMLDivElement>(null);
  const paper = useRef<HTMLDivElement>(null);
  const running = useRef<StageShow | null>(null);
  const latest = useRef(show);
  latest.current = show;
  const live = useRef(onLive);
  live.current = onLive;
  const given = useRef(onGone);
  given.current = onGone;
  const still = useReducedMotion();
  const [tries, setTries] = useState(0);
  useEffect(() => { setTries(0); }, [kind]);
  useEffect(() => { given.current?.(tries >= TRIES || thrifty()); }, [tries]);
  useEffect(() => {
    const el = host.current;
    if (!el || tries >= TRIES || thrifty()) return;
    let gone = false;
    let made: StageShow | null = null;
    const drop = () => { if (gone) return; gone = true; live.current(false); made?.stop(); made = null; running.current = null; };
    const fail = (forGood = false) => { if (gone) return; drop(); setTries((n) => (forGood ? TRIES : n + 1)); };
    void LOAD[kind]().then((m) => m.start({ host: el, paper: paper.current!, frame: el.parentElement!, show: latest.current, still, fail })).then((s) => {
      if (gone) { s.stop(); return; }
      made = s; running.current = s;
      s.set(latest.current);
      live.current(true);
    }).catch(() => fail());
    const sized = new ResizeObserver(() => made?.size());
    sized.observe(el);
    return () => { sized.disconnect(); drop(); };
  }, [kind, tries, still]);
  // 內容變了才告訴場景（畫框重畫不算）
  const key = JSON.stringify(show);
  useEffect(() => { running.current?.set(latest.current); }, [key]);
  return (
    <>
      <div ref={host} className="stage-scene" aria-hidden="true" data-testid="stage-scene3d" data-kind={kind} />
      <div ref={paper} className="stage-paper" aria-hidden="true" />
    </>
  );
}
