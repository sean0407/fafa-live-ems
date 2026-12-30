import { contrast } from '@fafa/core/color';
import { seeded } from './kit';
import { AMBER, big, font, guest, rays, Wall, WHITE, wallFont, type Draw } from './wall';
import { bigLines, drawKey, introWho, lit as litColor, rolling, type Show, type StageSetup, type StageShow } from './show';

// LED 牆：整面都是燈珠。活動名稱、已報到人數、獎項、滾動的名字、得獎的那一位都用燈珠排出來；
// 小字（部門、幾位得獎、說明）和一次抽很多位的名單用一般的字，才看得清楚。

const FONT = '"FaFa Sans", "PingFang TC", "Noto Sans TC", "Microsoft JhengHei", sans-serif';
/** 牆面橫向幾顆燈珠 */
const CELLS = 240;
/** 字最小要幾顆燈珠高才認得出筆畫 */
const LEAST = 17;
/** 每秒滾過幾個名字 */
const ROLL = 8;

/** 大字放在哪裡：底下留一條給一般的字 */
const area = (h: number) => ({ mid: h * 0.43, tall: h * 0.68 });
/** 顏色加深或變亮 */
const tone = (hex: string, k: number) => `#${[1, 3, 5].map((i) => Math.min(255, Math.round(parseInt(hex.slice(i, i + 2), 16) * k)).toString(16).padStart(2, '0')).join('')}`;
const inkOn = (hex: string) => (contrast(hex, WHITE) >= 3 ? WHITE : '#1a0508');

export async function start(setup: StageSetup): Promise<StageShow> {
  const { host, frame } = setup;
  let show = setup.show;
  const face = show.font ?? FONT;
  await document.fonts.load(`900 40px ${face}`, '抽獎中0123456789').catch(() => undefined);
  if (setup.gone()) throw new Error('gone');
  wallFont(face);
  const wall = new Wall(setup, host, CELLS, () => setup.fail(true));
  const lost = () => setup.fail();
  wall.el.addEventListener('webglcontextlost', lost);
  const rows = CELLS / (16 / 9);
  const fits = (text: string, most: number) => bigLines(text, CELLS * 0.94, rows * 0.68, most, LEAST);

  const lit = (lines: string[], color: (g: CanvasRenderingContext2D, w: number, t: number) => string | CanvasGradient, glow: string): Draw => (g, w, h, t) => {
    const { mid, tall } = area(h);
    rays(g, w, mid, t, glow);
    if (!lines.length) return;
    const fill = color(g, w, t);
    big(g, lines, w * 0.99, mid, tall, () => fill);
  };
  /** 光從左掃到右 */
  const sweep = (base: string) => (g: CanvasRenderingContext2D, w: number, t: number) => {
    const x = ((t * 0.24) % 1.8) * w * 1.3 - w * 0.4, s = g.createLinearGradient(x, 0, x + w * 0.3, 0);
    s.addColorStop(0, base); s.addColorStop(0.5, '#ffe9c4'); s.addColorStop(1, base);
    return s;
  };
  const people = { n: show.n };
  /** 報到一位就多一個小人 */
  const crowd: Draw = (g, w, h, t) => {
    const left = show.qr ? w * 0.4 : 0, room = w - left, { mid, tall } = area(h);
    people.n = setup.still ? show.n : people.n + (show.n - people.n) * 0.12;
    const total = Math.max(show.total, 1), n = Math.min(Math.round(people.n), 3000);
    const s = Math.max(3.4, Math.min(13, Math.sqrt((room * h * 0.55) / Math.min(total, 3000)))), per = Math.max(1, Math.floor((room - 2) / s)), off = left + (room - per * s) / 2;
    for (let i = 0; i < n; i += 1) {
      const y = h * 0.79 - (Math.floor(i / per) + 1) * s; if (y < 0) break;
      const hop = i >= n - 6 ? Math.abs(Math.sin(t * 4 + i)) * s * 0.3 : 0;
      guest(g, off + (i % per) * s, y - hop, s, [tone(show.brand, 0.55), tone(show.brand, 0.42), '#6b3a10'][(i * 7) % 3]!);
    }
    g.save(); g.translate(left, 0); big(g, [show.n.toLocaleString('en-US')], room * 0.94, mid, tall * 0.8, () => WHITE); g.restore();
  };
  const reel = (sample: readonly string[]): Draw => (g, w, h, t) => {
    const { mid, tall } = area(h);
    if (setup.still || !sample.length) { big(g, ['抽獎中'], w * 0.94, mid, tall * 0.7, () => AMBER); return; }
    const long = Math.max(3, ...sample.map((s) => Math.min(8, [...s].length))), size = Math.min((w * 0.95) / long, tall * 0.94), row = size * 1.12, pos = t * ROLL, brand = litColor(show.brand);
    font(g, size);
    for (let i = -3; i <= 3; i += 1) { const at = Math.floor(pos) + i; g.fillStyle = i === 0 ? AMBER : brand; g.fillText(rolling(sample, at)!, w / 2, mid + (at - pos) * row + size * 0.04, w * 0.97); }
    // 底下那一條留給一般的字
    g.fillStyle = '#0a0206'; g.fillRect(0, h * 0.8, w, h);
  };
  const field = (bits: boolean, name: string[] | null, voided: boolean): Draw => {
    const r = seeded(11), dots = Array.from({ length: 90 }, () => [r(), r(), r(), Math.floor(r() * 3)] as const);
    return (g, w, h, t) => {
      const { mid, tall } = area(h), base = voided ? '#3a3034' : tone(show.brand, name ? 0.92 : 0.5);
      g.fillStyle = base; g.fillRect(0, 0, w, h); rays(g, w, mid, t * 2, tone(base, 1.12));
      if (bits) for (const [x, y, v, c] of dots) { g.fillStyle = [AMBER, '#ffd9a0', '#ff9db0'][c]!; g.fillRect(((x + Math.sin(t + y * 9) * 0.02) % 1) * w, ((y + t * (0.12 + v * 0.22)) % 1.1) * h, 1.6, 1.6); }
      if (!name) return;
      const ink = voided ? '#b9aeb2' : inkOn(base);
      const size = big(g, name, w * 0.98, mid, tall, () => ink);
      // 筆畫多的名字會和亮底黏成一塊：先鋪一圈暗的，再把字蓋回去
      if (ink === WHITE) {
        g.lineJoin = 'round'; g.lineWidth = size * 0.05; g.strokeStyle = tone(base, 0.32);
        name.forEach((l, i) => g.strokeText(l, w / 2, mid + (i - (name.length - 1) / 2) * size + size * 0.04));
        big(g, name, w * 0.98, mid, tall, () => ink);
      }
      if (voided) { g.fillStyle = '#ff6a5e'; g.fillRect(w * 0.06, mid - 2, w * 0.88, 4); }
    };
  };

  /** 進場：主持人是聚光燈打開、貴賓是幕從中間拉開、表演是字衝到定位 */
  const enter = (kind: 'host' | 'show' | 'guest', then: Draw): Draw => (g, w, h, t) => {
    // 第一格的時間可能比換節目的時間早一點點（負的）
    const k = setup.still ? 1 : Math.max(0, Math.min(1, t / 0.9)), e = 1 - (1 - k) ** 3, { mid } = area(h);
    if (k >= 1) { then(g, w, h, t); return; }
    g.save();
    if (kind === 'show') { const s = 2.4 - 1.4 * e; g.translate(w / 2, mid); g.scale(s, s); g.translate(-w / 2, -mid); } else {
      g.beginPath();
      if (kind === 'host') g.arc(w / 2, mid, e * w * 0.62, 0, Math.PI * 2); else g.rect(w / 2 - (e * w) / 2, 0, e * w, h);
      g.clip();
    }
    then(g, w, h, t);
    g.restore();
  };

  /** 燈牆排得出這段字就收起網頁上的同一段（報讀軟體仍讀得到） */
  const light = (on: boolean) => frame.toggleAttribute('data-lit', on);
  let was = '';
  /** 正在台上的那一位 */
  let entered = '';
  const apply = () => {
    const who = introWho(show), again = who === entered;
    entered = who;
    const d = show.view === 'draw' ? show.draw : null;
    if (d) {
      const key = drawKey(d), watched = d.phase === 'revealed' && was === `${d.id}:spinning`;
      was = `${d.id}:${d.phase}`;
      if (d.phase === 'ready') {
        const lines = d.image ? null : fits(d.prize, 3);
        light(lines !== null);
        wall.play(key, lines ? lit(lines, () => AMBER, '#1d0510') : field(false, null, false));
      } else if (d.phase === 'spinning') {
        light(d.single);
        wall.play(key, d.single ? reel(d.sample) : lit([], () => AMBER, tone(show.brand, 0.3)), true);
      } else {
        const lines = d.single && d.name ? fits(d.name, 3) : null;
        light(lines !== null);
        wall.play(key, field(d.live > 0, lines, d.voided), true);
        if (watched && d.live > 0) wall.pop();
      }
      return;
    }
    was = '';
    if (show.view === 'welcome') { const full = show.total > 0 && !show.bare; light(full); wall.play(full ? 'crowd' : 'crowd-off', full ? crowd : field(false, null, false)); return; }
    if (show.view === 'intro' && show.intro) {
      const { id, kind, big: name } = show.intro, brand = litColor(show.brand);
      const lines = name === null ? null : fits(name, 3);
      light(lines !== null);
      // 主持人是白字、貴賓是琥珀色慢慢掃過光、表演是主色加上滿場的光點
      const body = !lines ? field(kind === 'show', null, false)
        : kind === 'host' ? lit(lines, () => WHITE, tone(show.brand, 0.32)) : kind === 'guest' ? lit(lines, sweep(AMBER), '#241005') : field(true, lines, false);
      // 同一位改了字、照片晚到：換內容就好，不再進場一次
      wall.play(`intro${who}${name}${brand}`, again ? body : enter(kind, body), true);
      return;
    }
    if (show.view === 'board') { light(false); wall.play('board', field(false, null, false)); return; }
    const lines = fits(show.title, 3);
    light(lines !== null);
    wall.play(`title${show.title}${show.brand}`, lines ? lit(lines, sweep(litColor(show.brand)), '#1d0510') : field(false, null, false));
  };
  const go = () => wall.tick.run(show.view !== 'rest');
  apply(); go(); wall.tick.wake();
  return {
    set(next) { show = next; if (show.view === 'rest') { light(false); entered = ''; } else apply(); go(); wall.tick.wake(3000); },
    size() { wall.size(); wall.tick.wake(); },
    stop() { wall.el.removeEventListener('webglcontextlost', lost); light(false); wall.dispose(); },
  };
}
