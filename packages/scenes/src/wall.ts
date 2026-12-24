import { canvas, damp, sharp, ticker, type Still } from './kit';

// LED 牆：節目畫在一張很小的畫布上（一格就是一顆燈珠），再由顯示卡把每一格畫成會發光的燈珠。官網與現場大螢幕用的是同一面。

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
export const BLACK = '#0a0206', RED = '#ff3b30', AMBER = '#ffb000', WHITE = '#fff4ea', DIM = '#3a0a18';

export type Draw = (g: CanvasRenderingContext2D, w: number, h: number, t: number) => void;

export class Wall {
  readonly el: HTMLCanvasElement;
  private off = new AbortController();
  private gl: WebGLRenderingContext;
  private u: Record<string, WebGLUniformLocation | null> = {};
  private src: { c: HTMLCanvasElement; g: CanvasRenderingContext2D }[];
  private cur = 0; private mix = 1; private zoom: number; private flash = 0;
  private cols = 160; private rows = 90; private cell = 9; private d = 1;
  private says = ''; private show: Draw = () => undefined; private key = ''; private from = 0;
  private mouse = { x: -9999, y: -9999 };
  tick;
  /** cells：牆面橫向幾顆燈珠（不給就照畫面寬度決定） */
  constructor(private setup: Still, host: HTMLElement, private cells?: number, slow?: () => void) {
    this.el = canvas(host);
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
    this.tick = ticker((dt, now) => this.frame(dt, now), setup, (level) => { if (level > 1) { slow?.(); return false; } this.d = 1; this.size(); return true; });
    this.d = sharp(setup, host.clientWidth, 2);
    this.size();
    addEventListener('resize', () => { this.size(); this.tick.wake(); }, { signal: this.off.signal });
    addEventListener('pointermove', (e) => { const r = this.el.getBoundingClientRect(); this.mouse = { x: (e.clientX - r.left) * this.d, y: (r.height - (e.clientY - r.top)) * this.d }; }, { passive: true, signal: this.off.signal });
  }
  dispose() { this.off.abort(); this.tick.stop(); this.gl.getExtension('WEBGL_lose_context')?.loseContext(); this.el.remove(); }
  size() {
    const w = this.el.clientWidth, h = this.el.clientHeight;
    if (this.setup.light) this.d = Math.min(this.d, sharp(this.setup, w, 2));
    this.el.width = Math.round(w * this.d); this.el.height = Math.round(h * this.d);
    this.gl.viewport(0, 0, this.el.width, this.el.height);
    this.cell = Math.max(2, Math.round((this.cells ? w / this.cells : w < 700 ? 2.5 : Math.max(5, w / 280)) * this.d));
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

let family = '"FaFa Site", sans-serif';
/** 牆上的字用哪個字型 */
export const wallFont = (f: string) => { family = f; };
export const font = (g: CanvasRenderingContext2D, size: number) => { g.font = `900 ${size}px ${family}`; g.textAlign = 'center'; g.textBaseline = 'middle'; };
/** 一行或多行大字，放到剛好塞滿 */
export function big(g: CanvasRenderingContext2D, lines: string[], w: number, mid: number, tall: number, fill: (line: number) => string | CanvasGradient) {
  font(g, 100);
  const widest = Math.max(...lines.map((l) => g.measureText(l).width)) / 100;
  const size = Math.min((w * 0.95) / widest, (tall * 0.94) / lines.length);
  font(g, size);
  lines.forEach((l, i) => { g.fillStyle = fill(i); g.fillText(l, w / 2, mid + (i - (lines.length - 1) / 2) * size + size * 0.04); });
  return size;
}
export const rays = (g: CanvasRenderingContext2D, w: number, mid: number, t: number, color: string, n = 14) => {
  const r = w * 1.3;
  g.fillStyle = color;
  for (let i = 0; i < n; i += 1) { const a = (i / n) * Math.PI * 2 + t * 0.16; g.beginPath(); g.moveTo(w / 2, mid); g.lineTo(w / 2 + r * Math.cos(a), mid + r * Math.sin(a)); g.lineTo(w / 2 + r * Math.cos(a + Math.PI / n), mid + r * Math.sin(a + Math.PI / n)); g.fill(); }
};
/** 一位賓客：頭和身體 */
export const guest = (g: CanvasRenderingContext2D, x: number, y: number, s: number, color: string) => { g.fillStyle = color; g.fillRect(x + s * 0.3, y, s * 0.4, s * 0.38); g.fillRect(x + s * 0.12, y + s * 0.5, s * 0.76, s * 0.4); };
