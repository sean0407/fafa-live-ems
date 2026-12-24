import { Bodies, Body, Composite, Engine, Sleeping } from 'matter-js';
import { canvas, damp, seeded, sharp, ticker, type Still } from './kit';

// 摸彩箱：一疊真的會掉、會撞、撥得動的摸彩券。官網與現場大螢幕用的是同一疊。

export const PAPER = ['#f04e23', '#ffc928', '#1f8a5b', '#f7a6bd', '#2f56c6', '#fffaf0'];
export const INK = ['#fff', '#2b1400', '#fff', '#5a0c22', '#fff', '#c8200f'];
const TEETH = 7;

interface Ticket { body: Body; name: string; no: string; k: number; face: HTMLCanvasElement }

interface Fonts { name: string; no: string }
export interface PileOptions extends Partial<Fonts> {
  count: number;
  /** 第 i 張券上寫什麼 */
  label(i: number): { name: string; no: string };
  phone?: boolean;
  /** 放在箱底的大券：小券堆在它旁邊和上面，不會蓋到字 */
  desk: HTMLElement | null;
  /** 券最寬幾像素（不給就照放得下的地方決定） */
  width?(host: number): number;
  slow?(): void;
}

/** 一張券：左邊存根有編號，右邊是名字，右緣有齒孔 */
function face(name: string, no: string, k: number, w: number, h: number, d: number, fonts: Fonts) {
  const el = document.createElement('canvas');
  el.width = Math.ceil(w * d); el.height = Math.ceil(h * d);
  const g = el.getContext('2d')!;
  g.scale(d, d);
  g.fillStyle = PAPER[k]!;
  g.beginPath(); g.moveTo(0, 0); g.lineTo(w, 0);
  const step = h / TEETH;
  for (let i = 0; i < TEETH; i += 1) { g.lineTo(w, i * step); g.arc(w, (i + 0.5) * step, step * 0.28, -Math.PI / 2, Math.PI / 2, true); }
  g.lineTo(w, h); g.lineTo(0, h); g.closePath(); g.fill();
  g.fillStyle = INK[k]!;
  g.globalAlpha = 0.3;
  for (let y = h * 0.06; y < h * 0.95; y += h * 0.075) g.fillRect(w * 0.27, y, Math.max(1.4, w * 0.008), h * 0.04);
  g.globalAlpha = 1;
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.font = `900 ${h * 0.5}px ${fonts.name}`;
  g.fillText(name, w * 0.625, h * 0.53, w * 0.66);
  g.translate(w * 0.14, h / 2); g.rotate(-Math.PI / 2);
  g.font = `600 ${h * 0.3}px ${fonts.no}`;
  g.fillText(no, 0, h * 0.01);
  return el;
}

export class Pile {
  readonly el: HTMLCanvasElement; private g: CanvasRenderingContext2D;
  private engine = Engine.create({ enableSleeping: true });
  private walls: Body[] = [];
  private w = 0; private h = 0; private d = 1;
  private tw: number; private th: number;
  tickets: Ticket[] = [];
  private held: { name: string; t: Ticket; x: number; y: number; a: number; s: number; at: number; big: HTMLCanvasElement } | null = null;
  tick;
  private fonts: Fonts;
  private desk: HTMLElement | null;
  private phone: boolean;
  private off = new AbortController();
  constructor(private host: HTMLElement, private setup: Still, private opt: PileOptions) {
    const { count, desk } = opt;
    this.desk = desk; this.phone = opt.phone ?? false;
    this.fonts = { name: opt.name ?? '"FaFa Site Serif", serif', no: opt.no ?? '"FaFa Num", sans-serif' };
    this.el = canvas(host); this.g = this.el.getContext('2d')!;
    this.engine.gravity.y = 1.1;
    this.size();
    // 券的大小照放得下的地方決定：一堆疊起來不會蓋到上面的大字
    const box = host.getBoundingClientRect(), side = desk?.getBoundingClientRect();
    const top = (host.querySelector(desk ? '.shout' : '.btn')?.getBoundingClientRect().bottom ?? box.top) - box.top;
    const floor = side ? side.top - box.top : this.h;
    const room = Math.max(0, floor - top) * this.w + (side ? (this.w - side.width) * (this.h - floor) : 0);
    this.tw = opt.width?.(this.w) ?? Math.min(this.phone ? 104 : 168, Math.max(64, Math.sqrt((room * 0.5) / count / 0.41))); this.th = this.tw * 0.41;
    const r = seeded(5);
    this.tickets = Array.from({ length: count }, (_, i) => {
      const { name, no } = opt.label(i);
      const body = Bodies.rectangle(this.tw / 2 + r() * (this.w - this.tw), -80 - i * (this.phone ? 46 : 32), this.tw, this.th, { angle: (r() - 0.5) * 2.4, friction: 0.5, frictionAir: 0.012, restitution: 0.12, density: 0.001 });
      return { body, name, no, k: i % 6, face: face(name, no, i % 6, this.tw, this.th, this.d, this.fonts) };
    });
    Composite.add(this.engine.world, this.tickets.map((t) => t.body));
    this.tick = ticker((dt, now) => this.frame(dt, now), setup, (level) => { if (level > 1) { opt.slow?.(); return false; } this.d = 1; this.fit(); return true; });
    // 一出現就已經有券在半空中，不從一片空白開始
    for (let i = 0; i < (setup.still ? 700 : 70); i += 1) Engine.update(this.engine, 1000 / 61);
    // 這一段的大小變了（手機網址列收起來不會變）：牆跟著移，券重新鬆開
    addEventListener('resize', () => { if (host.clientWidth === this.w && host.clientHeight === this.h) return; this.size(); this.loosen(); this.tick.wake(); }, { signal: this.off.signal });
    host.addEventListener('pointermove', (e) => this.brush(e), { passive: true, signal: this.off.signal });
  }
  private fit() { this.el.width = Math.round(this.w * this.d); this.el.height = Math.round(this.h * this.d); }
  private size() {
    this.w = this.host.clientWidth; this.h = this.host.clientHeight; this.d = sharp(this.setup, this.w, 2);
    this.fit();
    Composite.remove(this.engine.world, this.walls);
    const wall = (x: number, y: number, w: number, h: number) => Bodies.rectangle(x, y, w, h, { isStatic: true, friction: 0.6 });
    this.walls = [wall(this.w / 2, this.h + 40, this.w * 3, 80), wall(-40, this.h / 2 - 2000, 80, this.h + 6000), wall(this.w + 40, this.h / 2 - 2000, 80, this.h + 6000)];
    // 首屏的說明是一張放在箱底的大券：小券會堆在它旁邊和上面，不會蓋到字
    if (this.desk) {
      const a = this.desk.getBoundingClientRect(), b = this.host.getBoundingClientRect();
      this.walls.push(wall(a.left - b.left + a.width / 2, a.top - b.top + a.height / 2 + 200, a.width, a.height + 400));
    }
    Composite.add(this.engine.world, this.walls);
  }
  /** 換券上的字（給的是第幾張和現在的名字） */
  write(label: (i: number, was: string) => { name: string; no: string }) {
    this.tickets.forEach((t, i) => {
      const { name, no } = label(i, t.name);
      if (t.name === name && t.no === no) return;
      t.name = name; t.no = no; t.face = face(name, no, t.k, this.tw, this.th, this.d, this.fonts);
    });
    this.tick.wake();
  }
  /** 從上面再掉一張進來（最舊的那一張換成它） */
  add(name: string, no: string) {
    const t = this.tickets.shift()!;
    this.tickets.push(t);
    t.name = name; t.no = no; t.face = face(name, no, t.k, this.tw, this.th, this.d, this.fonts);
    Sleeping.set(t.body, false);
    Body.setPosition(t.body, { x: this.w * (0.3 + 0.4 * seeded(this.tickets.length * 31 + name.length * 977 + (this.added += 1))()), y: -this.th });
    Body.setVelocity(t.body, { x: 0, y: 4 });
    this.tick.wake(4000);
  }
  private added = 0;
  dispose() { this.off.abort(); this.tick.stop(); Engine.clear(this.engine); this.el.remove(); }
  private loosen() { for (const t of this.tickets) { Sleeping.set(t.body, false); if (t.body.position.x > this.w || t.body.position.y > this.h) Body.setPosition(t.body, { x: this.w * 0.5, y: -100 }); } }
  private seen = { x: 0, y: 0, at: 0 };
  /** 手或滑鼠撥過去，附近的券會被帶開 */
  private brush(e: PointerEvent) {
    const r = this.el.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    const fresh = e.timeStamp - this.seen.at > 120;
    const vx = fresh ? 0 : x - this.seen.x, vy = fresh ? 0 : y - this.seen.y;
    this.seen = { x, y, at: e.timeStamp };
    if (this.setup.still) return;
    const reach = this.phone ? 70 : 120, cap = (v: number, m: number) => Math.max(-m, Math.min(m, v));
    for (const { body: b } of this.tickets) {
      const dx = b.position.x - x, dy = b.position.y - y, dist = Math.hypot(dx, dy) || 1;
      if (dist > reach) continue;
      Sleeping.set(b, false);
      Body.setVelocity(b, { x: b.velocity.x + cap(vx * 0.14, 9) + (dx / dist) * 0.8, y: b.velocity.y + cap(vy * 0.14, 6) - 0.4 });
    }
  }
  /** k：拋多高。現場從大螢幕看，拋太高整箱都飛出畫面就沒得看了 */
  toss(seq: number, k = 1) {
    this.drop();
    const r = seeded(seq * 7919 + 13), up = Math.sqrt(this.h / 900);
    for (const { body: b } of this.tickets) {
      Sleeping.set(b, false);
      Body.setVelocity(b, { x: (r() - 0.5) * 22, y: -(13 + r() * 17) * up * k });
      Body.setAngularVelocity(b, (r() - 0.5) * 0.3);
    }
    this.tick.wake(4000);
  }
  private drop() {
    if (!this.held) return;
    const b = this.held.t.body;
    this.held = null;
    Composite.add(this.engine.world, b);
    Body.setPosition(b, { x: this.w / 2, y: this.h * 0.3 });
  }
  catch(name: string) {
    this.drop();
    const mine = this.tickets.filter((t) => t.name === name && t.body.position.y > -200).sort((a, b) => a.body.position.y - b.body.position.y)[0] ?? this.tickets.find((t) => t.name === name) ?? this.tickets[0]!;
    // 換成抽到的人（券上的名字和紀錄要一樣）
    const t = { ...mine, name };
    const s = this.grown(), b = mine.body;
    Composite.remove(this.engine.world, b);
    this.held = { name, t: mine, x: b.position.x, y: Math.max(-100, b.position.y), a: b.angle, s: 1, at: performance.now(), big: face(t.name, mine.no, mine.k, this.tw * s, this.th * s, this.d, this.fonts) };
    this.tick.wake(2500);
  }
  private grown() { return this.phone ? (this.w * 0.86) / this.tw : Math.min((this.w * 0.5) / this.tw, (this.h * 0.38) / this.th); }
  private frame(dt: number, now: number) {
    const { g, tw, th, d } = this;
    // 一步最多 16 毫秒，慢的電腦分兩步走，券才不會穿過牆；縮圖畫得少，要多走幾步才和大螢幕一樣快
    const steps = this.setup.light ? Math.max(1, Math.ceil(dt * 61)) : dt > 0.017 ? 2 : 1;
    for (let i = 0; i < steps; i += 1) Engine.update(this.engine, Math.min(1000 / 61, Math.max(6, (dt * 1000) / steps)));
    g.setTransform(d, 0, 0, d, 0, 0);
    g.clearRect(0, 0, this.w, this.h);
    g.imageSmoothingQuality = 'high';
    for (const t of this.tickets) {
      if (t === this.held?.t) continue;
      const { position: p, angle } = t.body;
      if (p.y < -th * 2) continue;
      g.save(); g.translate(p.x, p.y); g.rotate(angle);
      g.fillStyle = '#4a0a0038'; g.fillRect(-tw / 2 + 2, -th / 2 + 4, tw - 2, th);
      g.drawImage(t.face, -tw / 2, -th / 2, tw, th);
      g.restore();
    }
    const h = this.held;
    this.el.dataset.says = h?.name ?? '';
    if (!h) return;
    const speed = this.setup.still ? 1e6 : 6;
    h.x = damp(h.x, this.w / 2, speed, dt); h.y = damp(h.y, this.h * (this.phone ? 0.36 : 0.36), speed, dt);
    h.a = damp(h.a, -0.05 + Math.sin(now / 900) * 0.012, speed, dt); h.s = damp(h.s, this.grown(), speed, dt);
    const flip = this.setup.still ? 1 : Math.abs(Math.cos(Math.min(1, (now - h.at) / 700) * Math.PI * 2));
    g.save(); g.translate(h.x, h.y); g.rotate(h.a); g.scale(h.s * Math.max(0.04, flip), h.s);
    g.shadowColor = '#3c0a0073'; g.shadowBlur = 40 * d; g.shadowOffsetY = 18 * d;
    g.drawImage(h.big, -tw / 2, -th / 2, tw, th);
    g.restore();
  }
}

