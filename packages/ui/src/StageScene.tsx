import { useEffect, useRef, useState } from 'react';
import type { DrawView, StageIntro } from '@fafa/protocol';
import type { SceneKind } from '@fafa/core/color';
import { maskName, winnerLine, type WinnerDisplay } from '@fafa/core/winner';
import type { Show, ShowDraw, StageSetup, StageShow } from '@fafa/scenes/show';
import { STAGE_TEXTS, stageFontStack, type StageFont, type StageTexts } from '@fafa/core/stage-custom';
import type { StageLayout } from '@fafa/core/stage-layout';
import { useReducedMotion } from './motion';
import { denseIntro } from './StageIntro';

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
export function toShow({ view, name, brand, feed, recent, qr, draw, intro = null, photo, display, reduced, own, font = null, fontReady = true }: { /** 公司字型載好了沒 */ fontReady?: boolean; /** 主辦選的字體 */ font?: StageFont | null; /** 主辦自己改的標題與位置；救場與斷線的待機給 null */ own: { texts?: StageTexts; layout?: StageLayout } | null;
  view: string; name: string; brand: string; feed: { n: number; total: number } | null; recent: readonly string[]; qr: boolean;
  draw: DrawView | null; /** 正在出場的那一頁；photo 是真的顯示得出來的照片 */ intro?: StageIntro | null; /** 主辦的背景圖（core 的 scenePhoto） */ photo: Show['photo']; display: WinnerDisplay; reduced: boolean;
}): Show {
  const texts = own?.texts ?? {};
  // 自己排位置時，字照排的位置放在網頁上，場景（LED 牆）不再畫一次
  const placed = !!own?.layout?.[view as 'standby'];
  const at = view === 'rules' || view === 'winners' ? 'board' : view === 'standby' || view === 'welcome' || view === 'draw' || (view === 'intro' && intro) ? view as Show['view'] : 'rest';
  return { view: at, bare: placed, title: placed ? '' : (at === 'standby' && texts.title) || name || '發發互動', hello: texts.welcome ?? STAGE_TEXTS.welcome.was, n: feed?.n ?? 0, total: feed?.total ?? 0, recent, qr, brand, font: stageFontStack(font, fontReady), photo, draw: at === 'draw' && draw ? showDraw(draw, display, reduced) : null, intro: at === 'intro' && intro ? { id: intro.id, kind: intro.kind, big: placed || intro.photo || denseIntro(intro) ? null : intro.name } : null };
}

/** 開了省流量模式：場景要多抓約 200 KB 的程式，不抓 */
const thrifty = () => !!(navigator as { connection?: { saveData?: boolean } }).connection?.saveData;

/** 顯示卡偶爾會把畫面收走（電腦睡醒、換螢幕）：自己重來一次；第二次還是不行就留在平面版 */
const TRIES = 2;
/** 重來之後穩定演了這麼久，就當作沒事了：整晚下來隔很久的兩次不算連續 */
const CALM_MS = 10 * 60_000;

/**
 * 立體場景的畫布。文字與按鈕都在別的地方：場景還沒載好、畫不出來、或電腦跑不動時，原本的平面版就在下面。
 * onLive：場景開始畫了（true）或收起來了（false）。onGone：這台電腦演不動，不再試了（true）。
 */
export function StageScene({ kind, show, light = false, onLive, onGone }: { kind: SceneKind; show: Show; /** 控台的小縮圖 */ light?: boolean; onLive: (on: boolean) => void; onGone?: (gone: boolean) => void }) {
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
  /** 失敗幾次了；round 只用來叫它重來 */
  const tries = useRef(0);
  const [round, setRound] = useState(0);
  useEffect(() => { tries.current = 0; }, [kind]);
  useEffect(() => { given.current?.(tries.current >= TRIES || thrifty()); }, [kind, round]);
  useEffect(() => {
    const el = host.current;
    if (!el || tries.current >= TRIES || thrifty()) return;
    let gone = false;
    let made: StageShow | null = null;
    let calm: ReturnType<typeof setTimeout> | undefined;
    const drop = () => { if (gone) return; gone = true; clearTimeout(calm); live.current(false); made?.stop(); made = null; running.current = null; };
    const fail = (forGood = false) => { if (gone) return; drop(); tries.current = forGood ? TRIES : tries.current + 1; setRound((n) => n + 1); };
    const setup: StageSetup = { gone: () => gone, host: el, paper: paper.current!, frame: el.parentElement!, show: latest.current, still, light, fail };
    void LOAD[kind]().then((m) => (gone ? null : m.start(setup))).then((s) => {
      if (!s || gone) { s?.stop(); return; }
      made = s; running.current = s;
      s.set(latest.current);
      live.current(true);
      calm = setTimeout(() => { tries.current = 0; }, CALM_MS);
    }).catch(() => fail());
    const sized = new ResizeObserver(() => made?.size());
    sized.observe(el);
    // 縮圖捲出畫面就停，回來再接著演
    const near = light ? new IntersectionObserver(([e]) => { const away = !e?.isIntersecting; if (setup.away === away) return; setup.away = away; if (!away) { made?.set(latest.current); made?.size(); } }) : null;
    near?.observe(el);
    return () => { sized.disconnect(); near?.disconnect(); drop(); };
  }, [kind, round, still, light, show.font]);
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
