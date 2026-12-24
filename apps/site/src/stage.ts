import { isSiteStyle, type SiteStyle } from '@fafa/core/site-style';
import { onCue } from './cues';
import { drawsNow, setSpin, watchDraws } from './draws';
import type { Scene, Setup, Spot } from './scenes/scene';

// 官網的場景：看到哪一段，整頁的底色和場景就換到那一段。文字先出來，場景等網頁都載好才載。

const LOAD: Record<SiteStyle, () => Promise<{ start(setup: Setup): Scene | Promise<Scene> }>> = {
  hall: () => import('./scenes/hall'),
  box: () => import('./scenes/box'),
  wall: () => import('./scenes/wall'),
};
const SPIN: Record<SiteStyle, number> = { hall: 2400, box: 1300, wall: 2000 };

export function startStage() {
  const root = document.documentElement;
  const style = root.dataset.style;
  const spots = [...document.querySelectorAll<HTMLElement>('main [data-scene]')].filter((el) => !el.closest('.demo'));
  if (!isSiteStyle(style) || spots.length === 0) return;
  // 省流量模式不載；這台電腦沒有顯示卡可以畫也不載。先知道，版面才不會先撐開再縮回去
  const glKind = { hall: 'webgl2', wall: 'webgl', box: '' }[style];
  const canDraw = () => {
    if (!glKind) return true;
    const gl = document.createElement('canvas').getContext(glKind, { failIfMajorPerformanceCaveat: true }) as WebGLRenderingContext | null;
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
    return !!gl;
  };
  const off = !!(navigator as { connection?: { saveData?: boolean } }).connection?.saveData || !canDraw();
  if (off) root.dataset.stage = 'off';
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!still) setSpin(SPIN[style]);

  let scene: Scene | null = null;
  let spot: Spot = 'hero';
  let shown = false;
  /** 畫面上佔最多的那一段；全部被內容蓋住時維持原樣、場景停下來 */
  const look = () => {
    let best = 0;
    let to = spot;
    for (const el of spots) {
      const b = el.getBoundingClientRect();
      const seen = Math.min(b.bottom, innerHeight) - Math.max(b.top, 0);
      if (seen > best) { best = seen; to = el.dataset.scene as Spot; }
    }
    if (shown !== best > 0) { shown = best > 0; scene?.run(shown); }
    if (to !== spot || !root.dataset.at) { spot = to; root.dataset.at = spot; scene?.at(spot); }
  };
  addEventListener('scroll', look, { passive: true });
  addEventListener('resize', look);
  look();

  let seq = 0;
  watchDraws((s) => {
    root.toggleAttribute('data-drawn', s.phase !== 'ready');
    if (s.phase === 'spin' && s.seq !== seq) scene?.spin(still ? 300 : SPIN[style]);
    if (s.phase === 'done' && s.winner) scene?.won(s.winner.name, s.winner.department, s.seq);
    seq = s.seq;
  });
  onCue((c) => { root.toggleAttribute('data-cut', c.cut); scene?.people(c.people, c.total); scene?.cut(c.cut); });

  // 顯示卡把場景收走了（手機在背景放很久、顯示卡重置）：和畫不出來一樣，退回文字
  let lost = false;
  document.addEventListener('webglcontextlost', (e) => {
    const el = e.target as HTMLElement;
    if (!el.classList.contains('scene')) return;
    lost = true; scene?.run(false); scene = null;
    el.remove();
    root.dataset.stage = 'off';
  }, true);

  if (off) return;
  // 載不到或畫不出來就維持純色底
  const load = async () => {
    try {
      const m = await LOAD[style]();
      const made = await m.start({ still, phone: innerWidth < 760, spots, ready: () => { if (!lost) root.dataset.stage = ''; } });
      if (lost) return;
      scene = made;
      onCue((c) => { scene?.people(c.people, c.total); scene?.cut(c.cut); });
      scene.at(spot);
      scene.run(shown);
      // 場景還在載的時候就按了抽獎：接上現在的進度
      const s = drawsNow();
      if (s.phase === 'spin') scene.spin(still ? 300 : SPIN[style]);
      if (s.phase === 'done' && s.winner) scene.won(s.winner.name, s.winner.department, s.seq);
    } catch {
      // 載不到，或電腦沒有顯示卡可以畫：文字與按鈕都還在，把留給場景的空位收起來
      root.dataset.stage = 'off';
    }
  };
  const soon = () => ('requestIdleCallback' in window ? requestIdleCallback(() => void load(), { timeout: 800 }) : setTimeout(() => void load(), 200));
  if (document.readyState === 'complete') soon(); else addEventListener('load', soon, { once: true });
}
