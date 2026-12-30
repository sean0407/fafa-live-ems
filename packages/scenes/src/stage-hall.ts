import { canvas, sharp, ticker } from './kit';
import { Hall, type View } from './hall';
import { Paper } from './paper';
import { introMood, pinTo, type Show, type StageSetup, type StageShow } from './show';

// 宴會廳：待機與歡迎牆看得到整座會場，報到一位就坐下一位；抽獎、規則、名單時鏡頭推到場內的大螢幕前，字就貼在那面螢幕上。

const FONT = '"FaFa Sans", "PingFang TC", "Noto Sans TC", "Microsoft JhengHei", sans-serif';
/** 貼在大螢幕上的內容區多大（cqw）：和樣式表的 [data-live="hall"] .stage-panel 一樣 */
const PANEL = { w: 96, h: 46 };
/** 名單上的人就是椅子數，太大的場到 1,800 張為止。人少的場也擺 240 張，會場才不會空空的：坐下的比例還是照真的報到人數 */
const MAX = 1800;
const LEAST = 240;
/** 正對大螢幕時用的長鏡頭 */
const LONG = 7;

export async function start(setup: StageSetup): Promise<StageShow> {
  const { host, frame } = setup;
  let show = setup.show;
  await document.fonts.load(`900 80px ${FONT}`, `${show.hello}已報到共位0123456789`).catch(() => undefined);
  if (setup.gone()) throw new Error('gone');
  const el = canvas(host);
  let hall: Hall;
  try {
    hall = new Hall(el, { max: MAX, font: FONT, brand: show.brand, screen: (11.1 * PANEL.h) / PANEL.w, ratio: sharp(setup, host.clientWidth, 1.5) });
    if (setup.light) hall.r.shadowMap.autoUpdate = false;
  } catch (e) { el.remove(); throw e; }
  const paper = new Paper(setup.paper, setup);
  let pinned = '';
  let phase = '';
  const front = () => show.view === 'draw' || show.view === 'board' || show.view === 'intro';
  const tick = ticker((dt) => {
    hall.frame(dt, setup.still);
    if (!front()) return;
    const cq = host.clientWidth / 100;
    const m = pinTo(PANEL.w * cq, PANEL.h * cq, hall.corners());
    if (m !== pinned) { pinned = m; frame.style.setProperty('--led', m); }
  }, setup, (level) => {
    if (level > 1) { setup.fail(true); return false; }
    hall.r.setPixelRatio(1); hall.resize(); hall.r.shadowMap.autoUpdate = false; hall.r.shadowMap.needsUpdate = true;
    return true;
  }, () => show.view === 'standby' || show.view === 'welcome');
  const lost = () => setup.fail();
  el.addEventListener('webglcontextlost', lost);

  /** 有幾張椅子、坐了幾位。還沒有名單時當成一場坐滿的 */
  const seats = () => {
    if (show.total <= 0) return { chairs: 240, taken: 240 };
    const chairs = Math.max(LEAST, Math.min(MAX, show.total));
    const taken = show.n >= show.total ? chairs : Math.min(chairs - 1, Math.round((show.n / show.total) * chairs));
    return { chairs, taken: show.n > 0 ? Math.max(1, taken) : 0 };
  };
  const view = (): View => {
    if (show.view === 'draw' && show.draw) {
      const many = show.draw.phase === 'revealed' && !show.draw.single;
      return { az: 0, el: many ? 0.18 : 0.26, fit: 1, at: [0, 0, 0], fov: LONG, screen: many ? { wide: 0.9, y: 0.42 } : { wide: 0.8, y: 0.375 } };
    }
    if (show.view === 'board' || show.view === 'intro') return { az: 0, el: 0.16, fit: 1, at: [0, 0, 0], fov: LONG, screen: { wide: 0.9, y: 0.42 } };
    if (show.view === 'welcome') return show.qr
      ? { az: 0.36, el: 0.44, fit: 1.42, at: [0, 1.4, 0], dx: -0.19, dy: -0.02 }
      : { az: 0.42, el: 0.4, fit: 1.42, at: [0, 1.4, 0], dx: -0.19, dy: -0.02 };
    return { az: 0.5, el: 0.46, fit: 1.36, at: [0, 1.2, 0], dx: -0.16, dy: -0.2 };
  };
  /** 場內大螢幕上的字；正對大螢幕時字在網頁上，這裡只畫底 */
  const says = () => {
    if (front()) hall.text('', '');
    else if (show.view === 'welcome' && show.total > 0) hall.text(String(show.n), `已報到，共 ${show.total} 位`);
    else hall.text(show.hello, '');
  };
  const apply = (first: boolean) => {
    const { chairs, taken } = seats();
    if (chairs !== hall.count || first) {
      hall.layout(chairs, first);
      const had = first ? 0 : Math.min(hall.seated, chairs);
      hall.arrive(0, !first);
      // 一打開就有人的（中途重開舞台）直接坐好，不從頭演一遍入座
      hall.seat(first && show.view !== 'welcome' ? taken : had);
      while (hall.seated < hall.target) hall.onTo[hall.order[hall.seated++]!] = 1;
    }
    hall.seat(taken);
    hall.paint(show.brand);
    hall.view = view();
    hall.moodTo = front() ? 1 : 0;
    hall.beam = front() ? 0.4 : 1;
    hall.backdrop(show.photo, () => { says(); tick.wake(6000); });
    says();

    const d = show.view === 'draw' ? show.draw : null;
    const guest = show.view === 'intro' ? show.intro : null;
    const now = d ? `${d.id}:${d.phase}` : guest ? `intro:${guest.id}:${guest.kind}` : '';
    if (now !== phase) {
      const watched = d?.phase === 'revealed' && phase === `${d.id}:spinning`;
      phase = now;
      if (d?.phase !== 'revealed') paper.clear();
      hall.spinAt = -1;
      // 表演：燈光一直掃；主持人、貴賓：燈打在台上，全場鼓掌（貴賓久一點）
      const mood = guest ? introMood(guest.kind, setup.still) : null;
      hall.sweep = d?.phase === 'spinning' || !!mood?.sweep;
      if (mood?.cheer && !first) hall.cheer(mood.cheer);
      if (watched && d.live > 0) { hall.cheer(4.5); paper.pop(d.id.length + d.live * 17); }
    }
    if (!hall.r.shadowMap.autoUpdate) hall.r.shadowMap.needsUpdate = true;
  };
  const go = () => tick.run(show.view !== 'rest');
  apply(true);
  // 鏡頭一開始就在定位，不從遠處飛進來
  hall.frame(0.016, true);
  hall.frame(0.016, true);
  if (front()) { const cq = host.clientWidth / 100; frame.style.setProperty('--led', pinTo(PANEL.w * cq, PANEL.h * cq, hall.corners())); }
  go(); tick.wake();
  return {
    set(next) { show = next; if (show.view !== 'rest') apply(false); else paper.clear(); go(); tick.wake(6000); },
    size() { if (setup.light) hall.r.setPixelRatio(Math.min(hall.r.getPixelRatio(), sharp(setup, host.clientWidth, 1.5))); hall.resize(); paper.size(); tick.wake(); },
    stop() { el.removeEventListener('webglcontextlost', lost); tick.stop(); paper.dispose(); hall.dispose(); el.remove(); frame.style.removeProperty('--led'); },
  };
}
