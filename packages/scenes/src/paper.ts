import { seeded, ticker, type Still } from './kit';

/** 揭曉時從上面撒下來的彩紙：蓋在字的前面，五秒內落完。 */
const COLORS = ['#ffd23f', '#ff8fa3', '#ffffff', '#ff5a4d', '#7fd1ae'];
const LASTS = 5.2;

export class Paper {
  private el = document.createElement('canvas');
  private g = this.el.getContext('2d')!;
  private at = -99;
  private bits: number[][] = [];
  private tick;
  /** 自己記有沒有跑不動：彩紙太慢只收掉彩紙，不能讓整個場景跟著停 */
  private own: Still;
  constructor(private host: HTMLElement, private setup: Still) {
    this.el.className = 'scene-paper';
    this.el.setAttribute('aria-hidden', 'true');
    host.append(this.el);
    this.own = { still: false, light: setup.light, get away() { return setup.away; } };
    this.tick = ticker(() => this.frame(), this.own, () => false);
    this.size();
  }
  size() { this.el.width = this.host.clientWidth; this.el.height = this.host.clientHeight; this.tick.wake(); }
  pop(seed: number) {
    if (this.setup.still || this.own.still) return;
    const r = seeded(seed * 131 + 7);
    this.bits = Array.from({ length: 150 }, () => [r(), r(), r(), r(), r()]);
    this.at = performance.now();
    this.tick.run(true); this.tick.wake();
  }
  clear() { this.at = -99_999; this.g.clearRect(0, 0, this.el.width, this.el.height); this.tick.run(false); }
  private frame() {
    const { g, el } = this, t = (performance.now() - this.at) / 1000, w = el.width, h = el.height;
    if (t > LASTS || this.setup.still || this.own.still) { this.clear(); return; }
    g.clearRect(0, 0, w, h);
    const s = w / 110;
    this.bits.forEach(([x, y, v, a, k], i) => {
      // 兩邊多、中間少：不擋名字
      const side = x! < 0.5 ? x! ** 1.5 * 0.9 : 1 - (1 - x!) ** 1.5 * 0.9;
      const fall = -0.25 - y! * 0.5 + t * (0.3 + v! * 0.22);
      g.save();
      g.translate((side + Math.sin(t * 2 + a! * 9) * 0.014) * w, fall * h);
      g.rotate(t * (2 + k! * 4) + a! * 6);
      g.scale(1, Math.cos(t * (5 + v! * 5) + a! * 6));
      g.globalAlpha = Math.min(1, (LASTS - t) * 1.4);
      g.fillStyle = COLORS[i % COLORS.length]!;
      g.fillRect(-s * 0.5, -s * 0.8, s, s * 1.6);
      g.restore();
    });
  }
  dispose() { this.tick.stop(); this.el.remove(); }
}
