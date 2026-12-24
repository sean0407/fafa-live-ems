import { SCENE_WORDS as W, sceneText, SHOUTS } from '@fafa/core/site-style';
import { DEMO_ROSTER } from '@fafa/core/demo';
import { canvas, damp, seeded, ticker, type Scene, type Setup, type Spot } from './scene';

// C LED 牆：整頁背景是一面燈牆。節目畫在一張很小的畫布上（一格就是一顆燈珠），再由顯示卡把每一格畫成會發光的燈珠。

const VS = 'attribute vec2 p; void main(){gl_Position=vec4(p,0.,1.);}';
// 指標附近的燈珠變大變亮；zoom 越大離牆面越近（開場從近處拉遠到整面牆）
const FS = `precision highp float;
uniform vec2 res,m,grid; uniform float cell,t,zoom,flash,mixv; uniform sampler2D a,b;
float h(vec2 p){return fract(sin(dot(p,vec2(12.98,78.23)))*43758.5);}
void main(){
 vec2 px=gl_FragCoord.xy, c=(px-res*.5)/zoom+res*.5, id=floor(c/cell), f=fract(c/cell)-.5;
 vec2 uv=(id+.5)/grid; uv.y=1.-uv.y;
 float n=h(id), w=smoothstep(n*.7,n*.7+.3,mixv);
 vec3 col=mix(texture2D(a,uv).rgb,texture2D(b,uv).rgb,w);
 col+=vec3(1.,.8,.55)*2.*w*(1.-w)*step(.02,mixv)*step(mixv,.98);
 float d=distance(px,m)/res.y, near=exp(-d*d*38.), lum=max(col.r,max(col.g,col.b));
 float r=mix(.17,.45,smoothstep(.02,.55,lum))+near*.05, dotm=smoothstep(r+.06,r-.06,length(f));
 vec3 off=vec3(.15,.035,.07)*(1.+near*1.6);
 vec3 o=mix(vec3(.055,.012,.03),max(col*(1.+near*.35+flash),off),dotm)+col*.16;
 gl_FragColor=vec4(o,1.);
}`;
const BLACK = '#0a0206', RED = '#ff3b30', AMBER = '#ffb000', WHITE = '#fff4ea', DIM = '#3a0a18';

type Draw = (g: CanvasRenderingContext2D, w: number, h: number, t: number) => void;

class Wall {
  private el = canvas(document.body);
  private gl: WebGLRenderingContext;
  private u: Record<string, WebGLUniformLocation | null> = {};
  private src: { c: HTMLCanvasElement; g: CanvasRenderingContext2D }[];
  private cur = 0; private mix = 1; private zoom: number; private flash = 0;
  private cols = 160; private rows = 90; private cell = 9; private d = 1;
  private says = ''; private show: Draw = () => undefined; private key = ''; private from = 0;
  private mouse = { x: -9999, y: -9999 };
  tick;
  constructor(private setup: Setup) {
    const gl = this.el.getContext('webgl', { antialias: false, powerPreference: 'high-performance', failIfMajorPerformanceCaveat: true });
    if (!gl) { this.el.remove(); throw new Error('no webgl'); }
    this.gl = gl;
    this.zoom = setup.still ? 1 : 2.6;
    const make = (kind: number, text: string) => { const s = gl.createShader(kind)!; gl.shaderSource(s, text); gl.compileShader(s); return s; };
    const p = gl.createProgram()!;
    gl.attachShader(p, make(gl.VERTEX_SHADER, VS)); gl.attachShader(p, make(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) { this.el.remove(); throw new Error('shader'); }
    gl.useProgram(p);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const at = gl.getAttribLocation(p, 'p');
    gl.enableVertexAttribArray(at); gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);
    for (const n of ['res', 'm', 'grid', 'cell', 't', 'zoom', 'flash', 'mixv', 'a', 'b']) this.u[n] = gl.getUniformLocation(p, n);
    this.src = [0, 1].map((i) => {
      const c = document.createElement('canvas');
      gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
      for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]] as const) gl.texParameteri(gl.TEXTURE_2D, k, v);
      return { c, g: c.getContext('2d')! };
    });
    gl.uniform1i(this.u.a!, 0); gl.uniform1i(this.u.b!, 1);
    this.tick = ticker((dt, now) => this.frame(dt, now), setup, (level) => { if (level > 1) return false; this.d = 1; this.size(); return true; });
    this.d = Math.min(devicePixelRatio, 2);
    this.size();
    addEventListener('resize', () => { this.size(); this.tick.wake(); });
    addEventListener('pointermove', (e) => { const r = this.el.getBoundingClientRect(); this.mouse = { x: (e.clientX - r.left) * this.d, y: (r.height - (e.clientY - r.top)) * this.d }; }, { passive: true });
  }
  private size() {
    const w = this.el.clientWidth, h = this.el.clientHeight;
    this.el.width = Math.round(w * this.d); this.el.height = Math.round(h * this.d);
    this.gl.viewport(0, 0, this.el.width, this.el.height);
    this.cell = Math.max(2, Math.round((w < 700 ? 2.5 : Math.max(5, w / 280)) * this.d));
    this.cols = this.el.width / this.cell; this.rows = this.el.height / this.cell;
    for (const s of this.src) { s.c.width = Math.ceil(this.cols); s.c.height = Math.ceil(this.rows); }
  }
  /** 換節目：舊的那一張停在最後的樣子，新的一顆一顆亮起來 */
  play(key: string, show: Draw, quick = false, says = '') {
    if (key === this.key) return;
    this.key = key; this.says = says; this.show = show; this.from = performance.now();
    this.cur = 1 - this.cur; this.mix = this.setup.still || quick ? 1 : 0;
    this.tick.wake();
  }
  pop() { this.flash = this.setup.still ? 0 : 1; }
  private frame(dt: number, now: number) {
    const { gl, u } = this, s = this.src[this.cur]!;
    const t = this.setup.still ? 2 : (now - this.from) / 1000;
    s.g.setTransform(1, 0, 0, 1, 0, 0); s.g.globalAlpha = 1;
    s.g.fillStyle = BLACK; s.g.fillRect(0, 0, s.c.width, s.c.height);
    this.show(s.g, s.c.width, s.c.height, t);
    gl.activeTexture(gl.TEXTURE0 + this.cur);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, s.c);
    this.mix = Math.min(1, this.mix + dt * 1.8);
    this.zoom = this.setup.still ? 1 : damp(this.zoom, 1, 2.6, dt); if (this.zoom < 1.003) this.zoom = 1;
    this.flash = damp(this.flash, 0, 3, dt);
    gl.uniform2f(u.res!, this.el.width, this.el.height); gl.uniform2f(u.m!, this.mouse.x, this.mouse.y);
    gl.uniform2f(u.grid!, Math.ceil(this.cols), this.rows); gl.uniform1f(u.cell!, this.cell); gl.uniform1f(u.t!, now / 1000);
    gl.uniform1f(u.zoom!, this.zoom); gl.uniform1f(u.flash!, this.flash); gl.uniform1f(u.mixv!, this.cur === 1 ? this.mix : 1 - this.mix);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this.el.dataset.says = this.says;
  }
}

/** 首屏的文字面板從畫面的哪裡開始（0 到 1）：窄的手機面板比較高，抽完多一行字也會變高 */
let panel = 1;
/** 牆面上看得到的那一塊：上面有選單、下面有文字面板 */
const area = (w: number, h: number, spot: Spot) => {
  const phone = h > w, top = h * (phone ? 0.09 : 0.08);
  const bottom = spot === 'hero' ? h * Math.min(phone ? 0.68 : 0.83, panel - 0.01) : spot === 'end' ? h * (phone ? 0.66 : 0.7) : h * (phone ? 0.45 : 0.51);
  return { phone, top, mid: (top + bottom) / 2, tall: bottom - top };
};
const font = (g: CanvasRenderingContext2D, size: number) => { g.font = `900 ${size}px "FaFa Site", sans-serif`; g.textAlign = 'center'; g.textBaseline = 'middle'; };
/** 一行或多行大字，放到剛好塞滿 */
function big(g: CanvasRenderingContext2D, lines: string[], w: number, mid: number, tall: number, fill: (line: number) => string | CanvasGradient) {
  font(g, 100);
  const widest = Math.max(...lines.map((l) => g.measureText(l).width)) / 100;
  const size = Math.min((w * 0.95) / widest, (tall * 0.94) / lines.length);
  font(g, size);
  lines.forEach((l, i) => { g.fillStyle = fill(i); g.fillText(l, w / 2, mid + (i - (lines.length - 1) / 2) * size + size * 0.04); });
  return size;
}
const rays = (g: CanvasRenderingContext2D, w: number, mid: number, t: number, color: string, n = 14) => {
  const r = w * 1.3;
  g.fillStyle = color;
  for (let i = 0; i < n; i += 1) { const a = (i / n) * Math.PI * 2 + t * 0.16; g.beginPath(); g.moveTo(w / 2, mid); g.lineTo(w / 2 + r * Math.cos(a), mid + r * Math.sin(a)); g.lineTo(w / 2 + r * Math.cos(a + Math.PI / n), mid + r * Math.sin(a + Math.PI / n)); g.fill(); }
};
/** 一位賓客：頭和身體 */
const guest = (g: CanvasRenderingContext2D, x: number, y: number, s: number, color: string) => { g.fillStyle = color; g.fillRect(x + s * 0.3, y, s * 0.4, s * 0.38); g.fillRect(x + s * 0.12, y + s * 0.5, s * 0.76, s * 0.4); };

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
  const wall = new Wall(setup);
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
