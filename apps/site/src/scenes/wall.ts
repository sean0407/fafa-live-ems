import { SCENE_WORDS as W, sceneText, SHOUTS } from '@fafa/core/site-style';
import { DEMO_ROSTER } from '@fafa/core/demo';
import { seeded } from '@fafa/scenes/kit';
import { AMBER, big, DIM, font, guest, rays, RED, Wall, WHITE, type Draw } from '@fafa/scenes/wall';
import type { Scene, Setup, Spot } from './scene';

// C LED 牆：整頁背景是一面燈牆。節目畫在一張很小的畫布上（一格就是一顆燈珠），再由顯示卡把每一格畫成會發光的燈珠。

/** 首屏的文字面板從畫面的哪裡開始（0 到 1）：窄的手機面板比較高，抽完多一行字也會變高 */
let panel = 1;
/** 牆面上看得到的那一塊：上面有選單、下面有文字面板 */
const area = (w: number, h: number, spot: Spot) => {
  const phone = h > w, top = h * (phone ? 0.09 : 0.08);
  const bottom = spot === 'hero' ? h * Math.min(phone ? 0.68 : 0.83, panel - 0.01) : spot === 'end' ? h * (phone ? 0.66 : 0.7) : h * (phone ? 0.45 : 0.51);
  return { phone, top, mid: (top + bottom) / 2, tall: bottom - top };
};
const hero = (lines: string[][]): Draw => (g, w, h, t) => {
  const { phone, mid, tall } = area(w, h, 'hero');
  rays(g, w, mid, t, '#1d0510');
  // 光從左掃到右
  const x = ((t * 0.32) % 1.6) * w * 1.3 - w * 0.4, shine = g.createLinearGradient(x, 0, x + w * 0.3, 0);
  shine.addColorStop(0, RED); shine.addColorStop(0.5, '#ffd9a0'); shine.addColorStop(1, RED);
  big(g, phone ? lines[0]! : lines[1]!, w, mid, tall, () => shine);
};
const names = DEMO_ROSTER.map((p) => p.name);
/** 名字直的滾過去，越來越慢 */
const reel = (spot: Spot, ms: number, setup: Setup): Draw => (g, w, h, t) => {
  // 不做動畫時名字會停在畫面上，看起來像已經抽中那個人：只寫「抽獎中」
  if (setup.still) { const a = area(w, h, spot); big(g, [W.drawing], w * 0.94, a.mid, a.tall * 0.7, () => AMBER); return; }
  const { mid, tall } = area(w, h, spot), k = Math.min(1, (t * 1000) / ms), pos = 26 * (1 - (1 - k) ** 2.4), size = Math.min((w * 0.95) / 3, tall * 0.94), row = size * 1.12;
  g.save(); g.beginPath(); g.rect(0, mid - tall / 2, w, tall); g.clip(); font(g, size);
  for (let i = -3; i <= 3; i += 1) { const at = Math.floor(pos) + i, y = mid + (at - pos) * row; g.fillStyle = i === 0 ? AMBER : RED; g.fillText(names[((at % names.length) + names.length) % names.length]!, w / 2, y + size * 0.04); }
  g.restore();
};
const winner = (spot: Spot, name: string): Draw => {
  const r = seeded(11), bits = Array.from({ length: 90 }, () => [r(), r(), r(), Math.floor(r() * 3)] as const);
  return (g, w, h, t) => {
    const { mid, tall } = area(w, h, spot);
    g.fillStyle = '#e02219'; g.fillRect(0, 0, w, h); rays(g, w, mid, t * 2, '#f0301f');
    for (const [x, y, v, c] of bits) { g.fillStyle = [AMBER, '#ffd9a0', '#ff9db0'][c]!; g.fillRect(((x + Math.sin(t + y * 9) * 0.02) % 1) * w, ((y + t * (0.12 + v * 0.22)) % 1.1) * h, 1.6, 1.6); }
    const size = big(g, [name], w, mid, tall, () => WHITE);
    // 筆畫多的名字會和亮底黏成一塊：先鋪一圈暗的，再把白字蓋回去
    g.lineJoin = 'round'; g.lineWidth = size * 0.05; g.strokeStyle = '#4a0406'; g.strokeText(name, w / 2, mid + size * 0.04);
    big(g, [name], w, mid, tall, () => WHITE);
  };
};
const ready: Draw = (g, w, h, t) => {
  const { mid, tall } = area(w, h, 'draw');
  // 底下一排名字慢慢走過去：都在箱子裡
  font(g, tall * 0.2); g.textAlign = 'left'; g.fillStyle = DIM;
  const line = names.join('　'), long = g.measureText(line).width + tall * 0.2;
  for (const [y, v] of [[mid - tall * 0.42, 9], [mid + tall * 0.44, -7]] as const) for (let x = -(((t * v) % long) + long) % long; x < w; x += long) g.fillText(line, x, y);
  big(g, [W.ready], w * 0.94, mid, tall * 0.62, () => AMBER);
};
const link = (cut: boolean): Draw => (g, w, h, t) => {
  const { mid, tall } = area(w, h, 'offline');
  if (!cut) {
    const n = Math.floor(w / 5);
    for (let i = 0; i < n; i += 1) { const v = (Math.sin(i * 0.7 + t * 3) + Math.sin(i * 0.31 - t * 2.1) + 2) / 4, tallOne = tall * (0.12 + 0.75 * v); g.fillStyle = '#0c4a34'; g.fillRect(i * 5 + 1, mid + tall / 2 - tallOne, 3, tallOne); }
    big(g, [W.online], w * 0.9, mid, tall * 0.7, () => '#4be3a0');
    return;
  }
  // 斷掉那一下整面雜訊，接著照樣亮
  if (t < 0.55) { const r = seeded(Math.floor(t * 30) + 3); for (let i = 0; i < 240; i += 1) { g.fillStyle = [RED, WHITE, DIM][i % 3]!; g.fillRect(r() * w, r() * h, r() * 14, 1); } return; }
  g.fillStyle = '#3a1500'; g.fillRect(0, 0, w, h); rays(g, w, mid, t, '#4d1f00');
  big(g, [W.works], w * 0.94, mid, tall, () => AMBER);
};
/** 一個人一個小人，人數改了就多坐幾位 */
const crowd = (now: { n: number; to: number }): Draw => (g, w, h) => {
  const { mid, tall, phone } = area(w, h, 'price'), label = `${Math.round(now.to).toLocaleString('en-US')}`;
  const n = Math.min(now.n, 3000), s = Math.max(phone ? 3 : 4, Math.min(12, Math.sqrt((w * h * 0.72) / Math.max(n, 1)))), per = Math.floor((w - 2) / s), off = (w - per * s) / 2;
  for (let i = 0; i < n; i += 1) { const y = mid + tall / 2 - (Math.floor(i / per) + 1) * s; if (y < 0) break; guest(g, off + (i % per) * s, y, s, ['#7a1f33', '#8f3a1c', '#6b1a40'][(i * 7) % 3]!); }
  big(g, [`${label}${W.people}`], w * 0.94, mid, tall * 0.8, () => WHITE);
};
const trial: Draw = (g, w, h, t) => {
  const { mid, tall, phone } = area(w, h, 'end'), s = phone ? w / 10.6 : w / 21, per = phone ? 10 : 20;
  for (let i = 0; i < 20; i += 1) guest(g, (w - per * s) / 2 + (i % per) * s, mid + tall * 0.5 - s * (phone ? 2 - Math.floor(i / per) : 1.1) - Math.abs(Math.sin(t * 3 + i * 0.8)) * s * 0.35, s * 0.9, i % 2 ? AMBER : RED);
  big(g, phone ? [W.trial, `20${W.people}`] : [`${W.trial}20${W.people}`], w * 0.94, mid - tall * 0.12, tall * 0.7, () => WHITE);
};

export async function start(setup: Setup): Promise<Scene> {
  await document.fonts.load('900 40px "FaFa Site"', sceneText());
  const desk = setup.spots.find((s) => s.dataset.scene === 'hero')?.querySelector('.pitch');
  const measure = () => { if (desk) panel = (desk.getBoundingClientRect().top + scrollY) / innerHeight; };
  measure();
  const wall = new Wall(setup, document.body);
  if (desk) new ResizeObserver(() => { measure(); wall.tick.wake(); }).observe(desk);
  const head = hero([[...SHOUTS.wall], [SHOUTS.wall.join('')]]);
  const count = { n: 300, to: 300 };
  let spot: Spot = 'hero', cut = false, spinning = 0;
  let won: { name: string; seq: number } | null = null;
  const crowdShow = crowd(count);
  const pick = (quick = false) => {
    if (spinning) return;
    const s = spot;
    if ((s === 'hero' || s === 'draw') && won) wall.play(`won${won.seq}${s}`, winner(s, won.name), quick, won.name);
    else if (s === 'hero') wall.play('hero', head);
    else if (s === 'draw') wall.play('ready', ready);
    else if (s === 'offline') wall.play(`link${String(cut)}`, link(cut), cut);
    else if (s === 'price') wall.play('crowd', (g, w, h, t) => { count.n = setup.still ? count.to : count.n + (count.to - count.n) * 0.14; crowdShow(g, w, h, t); });
    else wall.play('trial', trial);
  };
  pick();
  wall.tick.wake();
  requestAnimationFrame(() => setup.ready());
  return {
    at(s) { spot = s; pick(); },
    run(v) { wall.tick.run(v); },
    spin(ms) { won = null; const s = spot === 'draw' ? 'draw' : 'hero'; spinning += 1; const mine = spinning; wall.play(`spin${performance.now()}`, reel(s, ms, setup), true, setup.still ? W.drawing : ''); setTimeout(() => { if (spinning === mine) spinning = 0; }, ms + 400); },
    won(name, _department, seq) { spinning = 0; if (won?.seq === seq) return; won = { name, seq }; pick(true); if (spot === 'hero' || spot === 'draw') wall.pop(); },
    people(n) { count.to = n; wall.tick.wake(); },
    cut(v) { cut = v; pick(); },
  };
}
