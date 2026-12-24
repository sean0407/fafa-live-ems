import { SCENE_WORDS as W, sceneText } from '@fafa/core/site-style';
import { canvas, ticker } from '@fafa/scenes/kit';
import { Hall } from '@fafa/scenes/hall';
import type { Scene, Setup, Spot } from './scene';

// A 整場宴會：官網把同一座宴會廳用在首屏、抽獎、離線、報價、結尾五段。

export async function start(setup: Setup): Promise<Scene> {
  await document.fonts.load('900 80px "FaFa Site"', sceneText());
  const el = canvas(document.body);
  const { phone } = setup,
    max = phone ? 1000 : 3000;
  let hall: Hall;
  try {
    hall = new Hall(el, { max });
  } catch (e) {
    el.remove();
    throw e;
  }
  let spot: Spot = 'hero',
    cut = false,
    people = 300,
    drawn = false,
    last: { name: string; department: string; seat: number } | null = null;
  const tick = ticker(
    (dt) => {
      if (spot === 'hero' && hall.seated >= hall.target && hall.target < hall.count) hall.target += 1;
      look();
      hall.frame(dt, setup.still);
    },
    setup,
    (level) => {
      if (level > 1) {
        hall.fill();
        return false;
      }
      hall.r.setPixelRatio(1);
      hall.resize();
      hall.r.shadowMap.autoUpdate = false;
      return true;
    },
  );
  /** 鏡頭與燈：看到哪一段、有沒有人中獎 */
  /** 直式畫面的首屏：場景放在說明和按鈕中間空出來的那一塊，不壓到字。抽獎時字會讓開，整塊都給場景 */
  let room = { lead: 0, go: 0, end: 0 };
  const measure = () => {
    const y = (sel: string, side: 'top' | 'bottom') => (setup.spots[0]?.querySelector(sel)?.getBoundingClientRect()[side] ?? 0) + scrollY;
    const last = setup.spots.find((s) => s.dataset.scene === 'end');
    const end = (last?.querySelector('.btn')?.getBoundingClientRect().bottom ?? 0) - (last?.getBoundingClientRect().top ?? 0);
    room = { lead: y('.lead', 'bottom'), go: y('.go', 'top'), end };
  };
  measure();
  const upright = () => {
    const top = drawn ? 72 : room.lead + 12,
      tall = Math.max(96, room.go - 8 - top);
    return { az: 0.5, el: 0.7, fit: Math.min(2.6, Math.max(0.9, (0.98 * innerWidth) / tall)), at: [0, 1, 0] as [number, number, number], dy: 0.48 - (top + tall / 2) / innerHeight };
  };
  /** 直式畫面的最後一段：場景放在按鈕下面 */
  const last20 = () => {
    const top = Math.min(room.end + 12, innerHeight * 0.7),
      tall = innerHeight - top;
    return { az: 0.55, el: 0.5, fit: Math.max(0.8, (0.98 * innerWidth) / tall), at: [0, 0.6, 0] as [number, number, number], dy: 0.48 - (top + tall / 2) / innerHeight };
  };
  const look = () => {
    const close = drawn && (spot === 'hero' || spot === 'draw');
    if (close && last && hall.spinAt <= 0) hall.hold(last.name, last.department, last.seat);
    const w = hall.winner;
    const side = innerWidth >= 900;
    // 直式畫面窄：鏡頭靠近舞台中間，大螢幕上的名字才不會被切掉
    const seat: [number, number, number] = w >= 0 ? [hall.pos[w * 3]! * (side ? 1 : 0.3), 1, hall.pos[w * 3 + 2]! + 1] : [0, 1.5, 0];
    hall.moodTo = close || spot === 'draw' || (spot === 'offline' && cut) ? 1 : spot === 'offline' ? 0.45 : 0;
    hall.view =
      close && w >= 0
        ? { az: 0.3, el: 0.42, fit: side ? 0.62 : 0.74, at: seat, dx: side ? -0.2 : 0, dy: side ? -0.26 : -0.02 }
        : spot === 'hero'
          ? side
            ? { az: 0.5, el: 0.46, fit: 1.24, at: [0, 1.2, 0], dx: -0.1, dy: -0.29 }
            : upright()
          : spot === 'draw'
            ? { az: 0.42, el: 0.5, fit: side ? 1.24 : 1, at: [0, 1.5, 0], dx: side ? -0.22 : 0, dy: side ? -0.05 : 0.2 }
            : spot === 'offline'
              ? { az: -0.4, el: 0.52, fit: side ? 1.24 : 1, at: [0, 1, 0], dx: side ? 0.22 : 0, dy: side ? -0.05 : 0.2 }
              : spot === 'price'
                ? { az: 0.7, el: 0.72, fit: side ? 1.6 : 1.05, at: [0, 0, 0], dx: side ? -0.27 : 0, dy: side ? -0.03 : 0.2 }
                : side
                  ? { az: 0.55, el: 0.5, fit: 1.05, at: [0, 0.6, 0], dx: -0.2, dy: -0.17 }
                  : last20();
    if (hall.spinAt > 0 || (close && w >= 0)) return;
    if (spot === 'hero') hall.text(String(hall.seated), `${W.seated}，${W.of} ${hall.count} ${W.seats.slice(0, 1)}`);
    else if (spot === 'draw') hall.text(W.prize, W.trip);
    else if (spot === 'offline') hall.text(cut ? W.works : W.online, cut ? W.cut : W.welcome);
    else hall.text(String(spot === 'end' ? 20 : people), W.seats);
  };
  const seats = () => {
    const n = spot === 'price' ? Math.max(1, Math.min(max, people)) : spot === 'end' ? 20 : 300;
    if (n !== hall.count) {
      if (spot !== 'hero' || drawn) hall.clear();
      hall.layout(n);
    }
    if (spot !== 'hero' || setup.still) hall.fill();
    if (hall.r.shadowMap.autoUpdate === false) hall.r.shadowMap.needsUpdate = true;
  };
  if (setup.still) hall.fill();
  else hall.arrive(212);
  addEventListener('resize', () => {
    hall.resize();
    measure();
    tick.wake();
  });
  look();
  // 標題就在場景上面：鏡頭一開始就在定位，不從遠處飛進來壓到字，動的是入座的賓客
  hall.frame(0.016, true);
  tick.wake();
  requestAnimationFrame(() => requestAnimationFrame(setup.ready));
  return {
    at(s) {
      spot = s;
      seats();
      tick.wake();
    },
    run(v) {
      tick.run(v);
    },
    spin(ms) {
      drawn = true;
      last = null;
      hall.spin(ms / 1000);
      if (setup.still) hall.text(W.drawing, '');
      tick.wake(ms);
    },
    won(name, department, seq) {
      // 場景還沒載好就抽完了：不會先叫 spin
      drawn = true;
      last = { name, department, seat: seq * 89 + 40 };
      hall.won(name, department, last.seat);
      tick.wake(5000);
    },
    people(n) {
      people = n;
      if (spot === 'price') seats();
      tick.wake();
    },
    cut(v) {
      cut = v;
      tick.wake();
    },
  };
}
