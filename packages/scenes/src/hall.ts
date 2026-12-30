import * as THREE from 'three';
import { seatOrder } from './show';
import { SCENE_WORDS as W } from '@fafa/core/site-style';
import { DEMO_ROSTER } from '@fafa/core/demo';
import { contrast } from '@fafa/core/color';
import { damp, seeded } from './kit';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

// 宴會廳：一座模型，每個小人是一位賓客。官網與現場大螢幕用的是同一座，由 mood（燈光）、count（人數）、view（鏡頭）三個值決定樣子。
// 桌椅、賓客、答題牌都用 InstancedMesh，幾千個人只畫十幾次。
const SEATS = 12,
  GAP = 3.35;
const NAMES = DEMO_ROSTER.map((p) => p.name);
const CLOTHES = ['#fff6f1', '#f7a8b8', '#8f1d2c', '#ffffff', '#e9c46a', '#3b0d17', '#f4d3cf', '#c2475a', '#5c7f86'];
const C = (h: string) => new THREE.Color(h);

export interface View {
  az: number;
  el: number;
  fit: number;
  at: [number, number, number];
  dx?: number;
  dy?: number;
  /** 正對場內的大螢幕：wide 是螢幕佔畫面寬度的幾成，y 是螢幕中心在畫面的哪個高度（0 到 1） */
  screen?: { wide: number; y: number };
  /** 鏡頭視角（度）。愈小愈像從遠處用長鏡頭拍：大螢幕一樣大，前面坐著的人也看得到 */
  fov?: number;
}
/** 大螢幕在模型裡的寬度與中心 */
const LED = { w: 11.1, z: -0.715 };
export interface HallOptions {
  max: number;
  /** 場內大螢幕上的字型 */
  font?: string;
  /** 桌布、舞台、大螢幕的顏色 */
  brand?: string;
  /** 大螢幕的高（寬固定 11.1） */
  screen?: number;
  ratio?: number;
}

export class Hall {
  r: THREE.WebGLRenderer;
  scene = new THREE.Scene();
  cam = new THREE.PerspectiveCamera(24, 1, 1, 600);
  mood = 0;
  moodTo = 0;
  t = 0;
  view: View = { az: 0.62, el: 0.62, fit: 1, at: [0, 0, 0] };
  now = { az: 0.95, el: 0.9, d: 90, x: 0, y: 0, z: 0, ox: 0, oy: 0 };
  max: number;
  count = 300;
  shown = 300;
  side = 5;
  guests!: THREE.InstancedMesh;
  tables!: THREE.InstancedMesh;
  tops!: THREE.InstancedMesh;
  food!: THREE.InstancedMesh;
  chairs!: THREE.InstancedMesh;
  glow!: THREE.InstancedMesh;
  conf!: THREE.InstancedMesh;
  aOn!: THREE.InstancedBufferAttribute;
  aHop!: THREE.InstancedBufferAttribute;
  onTo!: Float32Array;
  hopTo!: Float32Array;
  pos!: Float32Array;
  u = { uTime: { value: 0 } };
  hemi = new THREE.HemisphereLight('#fff4f2', '#f2a0b0', 1.5);
  sun = new THREE.DirectionalLight('#fffaf2', 2.6);
  spot = new THREE.SpotLight('#fff1d6', 0, 60, 0.075, 0.35, 0);
  spot2 = new THREE.SpotLight('#ffd9e0', 0, 60, 0.09, 0.4, 0);
  beams: THREE.Mesh[] = [];
  aim = [new THREE.Vector3(3, 0, 2), new THREE.Vector3(-3, 0, -2)];
  led!: HTMLCanvasElement;
  ledTex!: THREE.CanvasTexture;
  stage = new THREE.Group();
  floor!: THREE.Mesh;
  base!: THREE.Mesh;
  winner = -1;
  spinAt = -1;
  spinFor = 2.4;
  /** 一直掃，掃到揭曉為止（現場什麼時候揭曉由主持人決定） */
  sweep = false;
  /** 光束多亮：正對大螢幕時調暗，不要蓋過螢幕上的字 */
  beam = 1;
  confAt = -9;
  ledKey = '\0';
  private photo: { url: string; veil: string; ink: string; img: HTMLImageElement } | null = null;
  private brand: THREE.Color;
  private led3 = { h: 4.62, y: 3.6 };
  private painted: { m: THREE.MeshLambertMaterial; from: THREE.Color }[] = [];
  constructor(canvas: HTMLCanvasElement, private opt: HallOptions) {
    this.max = opt.max;
    this.brand = C(opt.brand ?? '#d52029');
    if (opt.screen) this.led3 = { h: opt.screen, y: 1.29 + opt.screen / 2 };
    this.r = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'high-performance', failIfMajorPerformanceCaveat: true });
    this.r.setPixelRatio(opt.ratio ?? Math.min(devicePixelRatio, innerWidth < 700 ? 1.6 : 1.75));
    this.r.shadowMap.enabled = true;
    this.r.shadowMap.type = THREE.PCFShadowMap;
    this.r.toneMapping = THREE.NoToneMapping;
    this.build();
    this.layout(300, true);
    this.resize();
  }
  private lit(o: THREE.MeshLambertMaterialParameters) {
    return new THREE.MeshLambertMaterial(o);
  }
  /** 跟著主辦主色走的材質：原本是紅色系的深淺，換成主色的深淺 */
  private cloth(h: string, side: THREE.Side = THREE.FrontSide) {
    const m = this.lit({ color: h, side });
    this.painted.push({ m, from: C(h) });
    return m;
  }
  /** 換主色 */
  paint(hex: string) {
    const red = C('#d52029');
    this.brand = C(hex);
    const same = this.brand.equals(red);
    const light = (c: THREE.Color) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
    for (const { m, from } of this.painted) {
      if (same) m.color.copy(from);
      else m.color.copy(this.brand).multiplyScalar(Math.min(1.25, light(from) / light(red)));
    }
    this.ledKey = '\0';
  }
  private build() {
    const { scene, sun } = this;
    scene.add(this.hemi, sun, sun.target, this.spot, this.spot.target, this.spot2, this.spot2.target);
    sun.position.set(-14, 26, 12);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.bias = -0.0006;
    sun.shadow.normalBias = 0.03;
    sun.shadow.radius = 5;
    // 地毯：重複的圓桌紋
    const c = document.createElement('canvas');
    c.width = c.height = 256;
    const g = c.getContext('2d')!;
    g.fillStyle = '#fbdfe3';
    g.fillRect(0, 0, 256, 256);
    const ros = (x: number, y: number) => {
      g.fillStyle = '#f7c6cf';
      for (let i = 0; i < 12; i++) {
        const a = (i * Math.PI) / 6;
        g.beginPath();
        g.arc(x + 46 * Math.cos(a), y + 46 * Math.sin(a), 6.5, 0, 7);
        g.fill();
      }
      g.beginPath();
      g.arc(x, y, 30, 0, 7);
      g.fill();
    };
    ros(64, 64);
    ros(192, 192);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.anisotropy = 8;
    this.floor = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), this.lit({ map: tex }));
    this.floor.rotation.x = -Math.PI / 2;
    this.floor.receiveShadow = true;
    this.base = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), this.cloth('#a51824'));
    scene.add(this.floor, this.base);
    // 桌子：桌巾有波浪摺
    const T = Math.ceil(this.max / SEATS);
    const skirt = (() => {
      const seg = 96,
        rows = 7,
        p: number[] = [],
        ix: number[] = [];
      for (let r = 0; r <= rows; r++)
        for (let s = 0; s <= seg; s++) {
          const v = r / rows,
            a = (s / seg) * Math.PI * 2,
            w = v * v * 0.075 * Math.cos(a * 16),
            R = 0.9 + v * 0.05 + w;
          p.push(R * Math.cos(a), 0.78 - v * 0.75, R * Math.sin(a));
        }
      for (let r = 0; r < rows; r++)
        for (let s = 0; s < seg; s++) {
          const a = r * (seg + 1) + s,
            b = a + seg + 1;
          ix.push(a, a + 1, b, b, a + 1, b + 1);
        }
      const q = new THREE.BufferGeometry();
      q.setAttribute('position', new THREE.Float32BufferAttribute(p, 3));
      q.setIndex(ix);
      q.computeVertexNormals();
      return q;
    })();
    this.tables = new THREE.InstancedMesh(skirt, this.cloth('#d8202b', THREE.DoubleSide), T);
    this.tops = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.905, 0.905, 0.03, 48), this.cloth('#e42e38'), T);
    // 桌面：轉盤、菜、盤子合成一個形狀，頂點上色
    const paint = (q: THREE.BufferGeometry, h: string) => {
      const k = C(h),
        n = q.attributes.position!.count,
        a = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) a.set([k.r, k.g, k.b], i * 3);
      q.setAttribute('color', new THREE.BufferAttribute(a, 3));
      q.deleteAttribute('uv');
      return q.index ? q.toNonIndexed() : q;
    };
    const at = (q: THREE.BufferGeometry, x: number, y: number, z: number) => q.translate(x, y, z);
    const dish: THREE.BufferGeometry[] = [paint(at(new THREE.CylinderGeometry(0.5, 0.5, 0.03, 40), 0, 0.84, 0), '#ffe9ea')];
    ['#e07a2f', '#7a9b43', '#f3c84b', '#b5452e', '#f6ead7', '#5e8a4a'].forEach((h, i) => {
      const a = (i * Math.PI) / 3 + 0.2,
        x = 0.31 * Math.cos(a),
        z = 0.31 * Math.sin(a);
      dish.push(
        paint(at(new THREE.CylinderGeometry(0.125, 0.09, 0.03, 20), x, 0.87, z), '#ffffff'),
        paint(at(new THREE.SphereGeometry(0.085, 14, 8, 0, 7, 0, 1.4).scale(1, 0.55, 1), x, 0.875, z), h),
      );
    });
    dish.push(
      paint(at(new THREE.CylinderGeometry(0.13, 0.1, 0.07, 20), 0, 0.88, 0), '#ffffff'),
      paint(at(new THREE.CylinderGeometry(0.11, 0.11, 0.01, 20), 0, 0.917, 0), '#c9552b'),
    );
    for (let i = 0; i < SEATS; i++) {
      const a = ((i + 0.5) * Math.PI * 2) / SEATS;
      dish.push(paint(at(new THREE.CylinderGeometry(0.085, 0.07, 0.015, 16), 0.72 * Math.cos(a), 0.815, 0.72 * Math.sin(a)), '#ffffff'));
    }
    this.food = new THREE.InstancedMesh(mergeGeometries(dish)!, this.lit({ vertexColors: true }), T);
    // 賓客：身體、頭、頭髮一個形狀
    const part = (q: THREE.BufferGeometry, k: number) => {
      q = q.index ? q.toNonIndexed() : q;
      q.deleteAttribute('uv');
      q.setAttribute('aPart', new THREE.BufferAttribute(new Float32Array(q.attributes.position!.count).fill(k), 1));
      return q;
    };
    const lathe = new THREE.LatheGeometry(
      [
        [0, 0],
        [0.17, 0.0],
        [0.19, 0.12],
        [0.165, 0.32],
        [0.11, 0.44],
        [0.05, 0.48],
        [0, 0.48],
      ].map(([x, y]) => new THREE.Vector2(x, y)),
      14,
    );
    const guest = mergeGeometries([
      part(lathe, 0),
      part(new THREE.SphereGeometry(0.135, 14, 12).translate(0, 0.58, 0), 1),
      part(new THREE.SphereGeometry(0.148, 14, 9, 0, 7, 0, 1.75).rotateX(0.42).translate(0, 0.592, 0.01), 2),
    ])!;
    const N = this.max;
    this.onTo = new Float32Array(N).fill(1);
    this.hopTo = new Float32Array(N);
    this.pos = new Float32Array(N * 3);
    const col = new Float32Array(N * 3),
      hair = new Float32Array(N * 3),
      ph = new Float32Array(N),
      q = seeded(7);
    for (let i = 0; i < N; i++) {
      const a = C(CLOTHES[Math.floor(q() * CLOTHES.length)]!),
        b = C(['#2a1013', '#3a1a17', '#1d0c10', '#55281d'][Math.floor(q() * 4)]!);
      col.set([a.r, a.g, a.b], i * 3);
      hair.set([b.r, b.g, b.b], i * 3);
      ph[i] = q() * 6.28;
    }
    guest.setAttribute('aCol', new THREE.InstancedBufferAttribute(col, 3));
    guest.setAttribute('aHair', new THREE.InstancedBufferAttribute(hair, 3));
    guest.setAttribute('aPh', new THREE.InstancedBufferAttribute(ph, 1));
    this.aOn = new THREE.InstancedBufferAttribute(new Float32Array(N), 1);
    this.aHop = new THREE.InstancedBufferAttribute(new Float32Array(N), 1);
    this.aOn.setUsage(THREE.DynamicDrawUsage);
    this.aHop.setUsage(THREE.DynamicDrawUsage);
    guest.setAttribute('aOn', this.aOn);
    guest.setAttribute('aHop', this.aHop);
    const move = `transformed*=aOn; float hp=abs(sin(uTime*7.+aPh))*aHop; transformed.y+=hp*.42+sin(uTime*1.7+aPh)*.012; transformed.xz+=vec2(sin(uTime*1.3+aPh),cos(uTime*1.1+aPh))*.03*position.y;`;
    const head = 'attribute float aOn,aHop,aPh; uniform float uTime;\n';
    const gm = this.lit({ color: '#fff' });
    gm.onBeforeCompile = (s) => {
      Object.assign(s.uniforms, this.u);
      s.vertexShader =
        head +
        'attribute float aPart; attribute vec3 aCol,aHair; varying vec3 vC;\n' +
        s.vertexShader.replace('#include <begin_vertex>', `#include <begin_vertex>\n${move} vC=aPart<.5?aCol:aPart<1.5?vec3(.93,.62,.47):aHair;`);
      s.fragmentShader = 'varying vec3 vC;\n' + s.fragmentShader.replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.rgb*=vC;');
    };
    const dm = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
    dm.onBeforeCompile = (s) => {
      Object.assign(s.uniforms, this.u);
      s.vertexShader = head + s.vertexShader.replace('#include <begin_vertex>', `#include <begin_vertex>\n${move}`);
    };
    this.guests = new THREE.InstancedMesh(guest, gm, N);
    this.guests.customDepthMaterial = dm;
    // 椅子
    const chair = mergeGeometries(
      [
        new RoundedBoxGeometry(0.36, 0.08, 0.34, 2, 0.03).translate(0, 0.4, 0),
        new RoundedBoxGeometry(0.36, 0.5, 0.06, 2, 0.03).translate(0, 0.66, 0.17),
        new THREE.BoxGeometry(0.3, 0.38, 0.28).translate(0, 0.19, 0),
      ].map((k) => (k.index ? k.toNonIndexed() : k)),
    )!;
    this.chairs = new THREE.InstancedMesh(chair, this.lit({ color: '#fff3f1' }), N);
    // 夜裡桌上的暖光
    const gg = new THREE.PlaneGeometry(4.6, 4.6).rotateX(-Math.PI / 2);
    this.glow = new THREE.InstancedMesh(
      gg,
      new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        blending: THREE.CustomBlending,
        blendSrc: THREE.OneFactor,
        blendDst: THREE.OneFactor,
        blendSrcAlpha: THREE.ZeroFactor,
        blendDstAlpha: THREE.OneFactor,
        uniforms: { k: { value: 0 } },
        vertexShader: 'varying vec2 v; void main(){v=uv*2.-1.; gl_Position=projectionMatrix*modelViewMatrix*instanceMatrix*vec4(position,1.);}',
        fragmentShader: 'varying vec2 v; uniform float k; void main(){float d=length(v); float a=pow(max(0.,1.-d),2.2); gl_FragColor=vec4(vec3(1.,.42,.25)*a*k,1.);}',
      }),
      T,
    );
    const cf = new THREE.PlaneGeometry(0.13, 0.2);
    this.conf = new THREE.InstancedMesh(cf, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }), 260);
    for (let i = 0; i < 260; i++) this.conf.setColorAt(i, C(['#ffd23f', '#ff8fa3', '#ffffff', '#e42e38'][i % 4]!));
    this.conf.visible = false;
    for (const m of [this.tables, this.tops, this.food, this.guests, this.chairs]) {
      m.castShadow = true;
      m.receiveShadow = true;
    }
    for (const m of [this.tables, this.tops, this.food, this.guests, this.chairs, this.glow, this.conf]) {
      m.frustumCulled = false;
      scene.add(m);
    }
    // 舞台與大螢幕
    this.led = document.createElement('canvas');
    this.led.width = 1536;
    this.led.height = Math.round((1536 * this.led3.h) / LED.w);
    this.ledTex = new THREE.CanvasTexture(this.led);
    this.ledTex.colorSpace = THREE.SRGBColorSpace;
    this.ledTex.anisotropy = 8;
    const add = (q: THREE.BufferGeometry, h: string, x: number, y: number, z: number) => {
      const m = new THREE.Mesh(q, h === '#c21c28' ? this.cloth(h) : this.lit({ color: h }));
      m.position.set(x, y, z);
      m.castShadow = m.receiveShadow = true;
      this.stage.add(m);
      return m;
    };
    add(new RoundedBoxGeometry(14.4, 0.7, 3.2, 3, 0.12), '#c21c28', 0, 0.35, 0);
    add(new THREE.BoxGeometry(14.41, 0.1, 3.21), '#ffe2e4', 0, 0.68, 0);
    add(new RoundedBoxGeometry(11.6, this.led3.h + 0.58, 0.35, 3, 0.1), '#3b0d17', 0, this.led3.y, -0.9);
    const sc = new THREE.Mesh(new THREE.PlaneGeometry(LED.w, this.led3.h), new THREE.MeshBasicMaterial({ map: this.ledTex }));
    sc.position.set(0, this.led3.y, LED.z);
    this.stage.add(sc);
    for (const s of [-1, 1]) {
      add(new THREE.CylinderGeometry(0.09, 0.09, this.led3.y * 2 + 0.2, 12), '#7d1420', s * 6.6, this.led3.y + 0.1, -0.3);
      add(new RoundedBoxGeometry(0.8, 2.3, 0.7, 2, 0.08), '#3b0d17', s * 6.55, 1.85, 0.4);
    }
    add(new THREE.BoxGeometry(13.6, 0.2, 0.2), '#7d1420', 0, this.led3.y * 2 + 0.1, -0.3);
    for (let i = 0; i < 9; i++) add(new THREE.CylinderGeometry(0.13, 0.2, 0.42, 12), '#3b0d17', -5.6 + i * 1.4, this.led3.y * 2 - 0.18, -0.2).rotation.x = -0.5;
    add(new RoundedBoxGeometry(0.55, 1, 0.45, 2, 0.05), '#ffe2e4', -5.1, 1.2, 0.6);
    scene.add(this.stage);
    // 光束
    const bg = new THREE.CylinderGeometry(0.1, 1, 1, 48, 1, true).translate(0, -0.5, 0);
    for (let i = 0; i < 2; i++) {
      const m = new THREE.Mesh(
        bg,
        new THREE.ShaderMaterial({
          transparent: true,
          depthWrite: false,
          side: THREE.DoubleSide,
          blending: THREE.CustomBlending,
          blendSrc: THREE.OneFactor,
          blendDst: THREE.OneFactor,
          blendSrcAlpha: THREE.ZeroFactor,
          blendDstAlpha: THREE.OneFactor,
          uniforms: { k: { value: 0 }, c: { value: C(i ? '#ff9fb0' : '#fff0cf') } },
          vertexShader:
            'varying float y; varying vec3 n,e; void main(){y=-position.y; vec4 p=modelViewMatrix*vec4(position,1.); n=normalize(normalMatrix*normal); e=normalize(-p.xyz); gl_Position=projectionMatrix*p;}',
          fragmentShader:
            'varying float y; varying vec3 n,e; uniform float k; uniform vec3 c; void main(){float f=pow(abs(dot(n,e)),1.6); gl_FragColor=vec4(c*f*k*mix(.55,.08,y),1.);}',
        }),
      );
      this.beams.push(m);
      scene.add(m);
    }
  }
  seatXZ(i: number, side = this.side): [number, number, number] {
    const t = Math.floor(i / SEATS),
      s = i % SEATS,
      [x, z] = this.tableXZ(t, side),
      a = ((s + 0.5) * Math.PI * 2) / SEATS;
    return [x + 1.2 * Math.cos(a), z + 1.2 * Math.sin(a), a];
  }
  tableXZ(t: number, side = this.side): [number, number] {
    const r = Math.floor(t / side),
      c = t % side;
    return [(c - (side - 1) / 2) * GAP, (r - (side - 1) / 2) * GAP];
  }
  /** 換人數：桌子重排，會場跟著長大。舞台永遠在正前方。 */
  layout(n: number, fresh = false) {
    this.count = n;
    const tables = Math.ceil(n / SEATS),
      side = Math.max(2, Math.ceil(Math.sqrt(tables * 1.02)));
    this.side = side;
    const rows = Math.ceil(tables / side),
      m = new THREE.Matrix4(),
      T = Math.ceil(this.max / SEATS);
    {
      for (let t = 0; t < T; t++) {
        const [x, z] = this.tableXZ(t);
        m.makeRotationY((t * 1.7) % 1).setPosition(x, 0, z);
        this.tables.setMatrixAt(t, m);
        this.food.setMatrixAt(t, m);
        m.makeTranslation(x, 0.795, z);
        this.tops.setMatrixAt(t, m);
        m.makeTranslation(x, 0.05, z);
        this.glow.setMatrixAt(t, m);
      }
      for (let i = 0; i < this.max; i++) {
        const [x, z, a] = this.seatXZ(i);
        m.makeRotationY(-a + Math.PI / 2).setPosition(x, 0, z);
        this.chairs.setMatrixAt(i, m);
        m.makeRotationY(-a - Math.PI / 2).setPosition(x, 0.42, z);
        this.guests.setMatrixAt(i, m);
        this.pos.set([x, 0.9, z], i * 3);
      }
      for (const q of [this.tables, this.food, this.tops, this.glow, this.chairs, this.guests]) q.instanceMatrix.needsUpdate = true;
    }
    for (const q of [this.tables, this.food, this.tops, this.glow]) q.count = tables;
    for (const q of [this.chairs]) q.count = Math.min(tables * SEATS, this.max);
    this.guests.count = n;
    for (let i = 0; i < this.max; i++) this.onTo[i] = i < n ? 1 : 0;
    const w = side * GAP + 2.2,
      d = rows * GAP + 6.4,
      zc = ((rows - 1 - (side - 1)) / 2) * GAP - 2.0;
    this.floorTo = { w: Math.max(w, 16.4), d, z: zc };
    if (fresh) this.floorNow = { ...this.floorTo };
  }
  private floorTo = { w: 19, d: 23, z: -2 };
  floorNow = { w: 19, d: 23, z: -2 };
  private placeFloor(dt: number) {
    const f = this.floorNow,
      g = this.floorTo;
    f.w = damp(f.w, g.w, 7, dt);
    f.d = damp(f.d, g.d, 7, dt);
    f.z = damp(f.z, g.z, 7, dt);
    this.floor.scale.set(f.w, f.d, 1);
    this.floor.position.set(0, 0, f.z);
    const map = (this.floor.material as THREE.MeshLambertMaterial).map!;
    map.repeat.set(f.w / 2.6, f.d / 2.6);
    this.base.scale.set(f.w, 0.7, f.d);
    this.base.position.set(0, -0.36, f.z);
    const k = Math.max(1, (f.w / 19) * 0.86);
    this.stage.scale.setScalar(k);
    this.stage.position.set(0, 0, f.z - f.d / 2 + 1.75 * k);
    const R = Math.max(f.w, f.d) * 0.75 + 5,
      s = this.sun;
    s.position.set(-0.55 * R * 1.4, R * 1.7, 0.45 * R * 1.4 + f.z);
    s.target.position.set(0, 0, f.z);
    const c = s.shadow.camera;
    if (Math.abs(c.right - R) > 0.2) {
      c.left = c.bottom = -R;
      c.right = c.top = R;
      c.near = 1;
      c.far = R * 5;
      c.updateProjectionMatrix();
    }
  }
  /** 開場：客人陸續入座 */
  /** keep：椅子數變了，已經坐下的人照樣坐著，不從頭入座 */
  arrive(from: number, keep = false) {
    const a = this.aOn.array as Float32Array;
    for (let i = 0; i < this.max; i++) {
      if (!keep || i >= this.count) a[i] = 0;
      this.onTo[i] = 0;
    }
    this.order = seatOrder(this.count, this.max);
    this.seated = 0;
    this.target = from;
  }
  order: number[] = [];
  seated = 0;
  target = 0;
  nextAt = 0;
  fill() {
    this.target = this.count;
    this.seated = this.count;
    for (let i = 0; i < this.count; i++) {
      this.onTo[i] = 1;
      (this.aOn.array as Float32Array)[i] = 1;
    }
    this.aOn.needsUpdate = true;
  }
  /** 坐到第 n 位：報到的人一位一位入座，取消報到的人離席 */
  seat(n: number) {
    n = Math.max(0, Math.min(this.count, n));
    while (this.seated > n) this.onTo[this.order[--this.seated]!] = 0;
    this.target = n;
  }
  /** 全場歡呼幾秒 */
  cheer(seconds: number) {
    this.cheerTo = this.t + seconds;
    for (let i = 0; i < this.count; i++) this.hopTo[i] = i % 5 < 3 ? 1 : 0;
  }
  private cheerTo = 0;
  spin(seconds: number) {
    this.clear();
    this.spinAt = this.t;
    this.spinFor = seconds;
  }
  /** 聚光燈停在一位賓客身上。是誰由外面決定，這裡只挑坐在哪裡 */
  won(name: string, dept: string, seat: number) {
    this.spinAt = -1;
    this.hold(name, dept, seat);
    this.confAt = this.t;
  }
  /** 得獎的人站著、名字在大螢幕上。捲去別段再回來時，座位和螢幕可能都換過了，要放回去 */
  hold(name: string, dept: string, seat: number) {
    const i = seat % this.count;
    if (this.winner !== i) {
      this.clear();
      this.winner = i;
      this.hopTo[i] = 1;
    }
    this.text(name, `${W.prize}　${dept}`);
  }
  clear() {
    if (this.winner >= 0) this.hopTo[this.winner] = 0;
    this.winner = -1;
  }
  /** 場內大螢幕的底：主辦的背景圖蓋一層遮罩；圖載好以前（或載不到）是主色 */
  backdrop(photo: { url: string; veil: string; ink: string } | null, ready: () => void) {
    if (photo?.url === this.photo?.url && photo?.veil === this.photo?.veil && photo?.ink === this.photo?.ink) return;
    this.ledKey = '\0';
    if (!photo) { this.photo = null; return; }
    const img = this.photo?.url === photo.url ? this.photo.img : new Image();
    const mine = (this.photo = { ...photo, img });
    if (img.src) return;
    img.onload = () => { if (this.photo?.img !== mine.img) return; this.ledKey = '\0'; ready(); };
    // 網路閃斷沒載到：下一次換畫面時再試，不會整晚都是主色
    img.onerror = () => { if (this.photo?.img === mine.img) this.photo = null; };
    img.src = photo.url;
  }
  text(big: string, small: string, k = '') {
    const key = big + small + k;
    if (key === this.ledKey) return;
    this.ledKey = key;
    this.r.domElement.dataset.says = big;
    const g = this.led.getContext('2d')!,
      w = 1536,
      h = this.led.height,
      face = this.opt.font ?? '"FaFa Site"',
      tone = `#${this.brand.getHexString()}`,
      ink = contrast(tone, '#ffffff') >= 3 ? '#ffffff' : '#2a0610';
    g.fillStyle = tone;
    g.fillRect(0, 0, w, h);
    const pic = this.photo?.img;
    const shown = !!pic?.complete && pic.naturalWidth > 0;
    this.r.domElement.dataset.photo = shown ? 'on' : 'off';
    if (shown) {
      const k = Math.max(w / pic.naturalWidth, h / pic.naturalHeight), pw = pic.naturalWidth * k, ph = pic.naturalHeight * k;
      g.drawImage(pic, (w - pw) / 2, (h - ph) / 2, pw, ph);
      g.fillStyle = this.photo!.veil;
      g.fillRect(0, 0, w, h);
    }
    g.fillStyle = `#${this.brand.clone().multiplyScalar(0.76).getHexString()}`;
    for (let i = 0; i < 12 && !shown; i++) {
      const a = (i * Math.PI) / 6;
      g.beginPath();
      g.arc(w - 40 + 300 * Math.cos(a), h + 300 * Math.sin(a), 46, 0, 7);
      g.fill();
    }
    g.beginPath();
    g.arc(w - 40, h, 210, 0, 7);
    if (!shown) g.fill();
    // 遮罩的深淺是照主色上的字色算的：字要用同一個顏色，不然會白字配淺底
    g.fillStyle = shown ? this.photo!.ink : ink;
    this.r.domElement.dataset.ink = g.fillStyle;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    if (!small) g.translate(0, h * 0.07);
    // 主辦自己寫的招呼可能很長：超過 8 個字分兩行，還放不下就縮小
    const chars = [...big], cut = chars.length > 8 && !small ? Math.ceil(chars.length / 2) : chars.length;
    const rows = [chars.slice(0, cut).join('').trim(), chars.slice(cut).join('').trim()].filter(Boolean);
    let px = big.length > 4 ? 200 : 300;
    const wide = () => { g.font = `900 ${px}px ${face}`; return Math.max(0, ...rows.map((r) => g.measureText(r).width)); };
    const over = wide() / (w - 120);
    if (over > 1) { px = Math.floor(px / over); wide(); }
    this.r.domElement.dataset.wide = String(Math.round((wide() / w) * 100));
    rows.forEach((r, i) => g.fillText(r, w / 2, h * 0.43 + (i - (rows.length - 1) / 2) * px * 1.15));
    g.font = `900 84px ${face}`;
    if (!shown && ink === '#ffffff') g.fillStyle = '#fff1f2';
    g.fillText(small, w / 2, h * 0.8);
    g.setTransform(1, 0, 0, 1, 0, 0);
    this.ledTex.needsUpdate = true;
  }
  resize() {
    const c = this.r.domElement,
      w = c.clientWidth,
      h = c.clientHeight;
    if (!w || !h) return;
    this.r.setSize(w, h, false);
    this.cam.aspect = w / h;
    this.cam.updateProjectionMatrix();
  }
  frame(dt: number, snap = false) {
    // 直接跳到定位時速度是「無限大」：時間差剛好 0 會算出不是數字的位置，整個場景就不見了
    dt = Math.min(Math.max(dt, 0.001), 0.05);
    this.t += dt;
    const t = this.t,
      n = this.now,
      v = this.view,
      L = snap ? 1e6 : 3.2;
    this.u.uTime.value = t;
    if (this.cheerTo && t > this.cheerTo) {
      this.cheerTo = 0;
      this.hopTo.fill(0);
    }
    this.mood = damp(this.mood, this.moodTo, snap ? 1e6 : 4, dt);
    const N = this.mood;
    // 入座
    if (this.seated < this.target && t > this.nextAt) {
      const step = this.target - this.seated > 40 ? 5 : 1;
      for (let i = 0; i < step && this.seated < this.target; i++) this.onTo[this.order[this.seated++]!] = 1;
      this.nextAt = t + (step > 1 ? 0.016 : 0.32);
    }
    const on = this.aOn.array as Float32Array,
      hp = this.aHop.array as Float32Array;
    let dirty = false;
    for (let i = 0; i < this.max; i++) {
      const d = this.onTo[i]! - on[i]!;
      if (Math.abs(d) > 0.002) {
        on[i] = snap ? this.onTo[i]! : on[i]! + d * (1 - Math.exp(-9 * dt));
        dirty = true;
      }
      const e = this.hopTo[i]! - hp[i]!;
      if (Math.abs(e) > 0.002) {
        hp[i] = snap ? this.hopTo[i]! : hp[i]! + e * (1 - Math.exp(-6 * dt));
        this.aHop.needsUpdate = true;
      }
    }
    if (dirty) this.aOn.needsUpdate = true;
    this.placeFloor(snap ? 10 : dt);
    // 燈光
    this.hemi.intensity = THREE.MathUtils.lerp(1.75, 0.5, N);
    this.hemi.color.set('#fff4f2').lerp(C('#c43a62'), N);
    this.hemi.groundColor.set('#f6b8c4').lerp(C('#7a1230'), N);
    this.sun.intensity = THREE.MathUtils.lerp(2.2, 0.16, N);
    (this.glow.material as THREE.ShaderMaterial).uniforms.k!.value = N * 0.42;
    // 光束掃過全場，最後停在一個人
    const f = this.floorNow,
      sp = this.spinAt > 0 ? Math.min(0.999, (t - this.spinAt) / this.spinFor) : -1;
    const src = new THREE.Vector3(-f.w * 0.3, 15 + f.w * 0.1, f.z - f.d / 2 + 2);
    for (let i = 0; i < 2; i++) {
      const go = new THREE.Vector3(Math.sin(t * (0.5 + i * 0.13) + i * 2.4) * f.w * 0.36, 0.6, f.z + 2 + Math.cos(t * (0.41 + i * 0.1) + i) * f.d * 0.3);
      if (sp >= 0) {
        const q = 1 - sp;
        go.set(Math.sin(t * 7 * q + i * 3 + 1) * f.w * 0.42 * (0.25 + q), 0.6, f.z + 2 + Math.cos(t * 5.3 * q + i * 2) * f.d * 0.34 * (0.25 + q));
      }
      if (this.sweep) go.set(Math.sin(t * 3.1 + i * 3 + 1) * f.w * 0.4, 0.6, f.z - f.d * 0.12 + Math.cos(t * 2.3 + i * 2) * f.d * 0.2);
      if (this.winner >= 0) go.set(this.pos[this.winner * 3]!, 0.8, this.pos[this.winner * 3 + 2]!);
      this.aim[i]!.lerp(go, snap ? 1 : 1 - Math.exp(-(this.winner >= 0 ? 9 : 6) * dt));
      const s = i ? src.clone().setX(-src.x) : src,
        L2 = i ? this.spot2 : this.spot;
      L2.position.copy(s);
      L2.target.position.copy(this.aim[i]!);
      L2.angle = Math.atan(1.15 / s.distanceTo(this.aim[i]!));
      L2.distance = 0;
      L2.decay = 0;
      L2.intensity = N * (i ? 1.5 : 2.6);
      const b = this.beams[i]!,
        len = s.distanceTo(this.aim[i]!);
      b.position.copy(s);
      b.quaternion.setFromUnitVectors(new THREE.Vector3(0, -1, 0), this.aim[i]!.clone().sub(s).normalize());
      b.scale.set(1.15, len, 1.15);
      (b.material as THREE.ShaderMaterial).uniforms.k!.value = N * (i ? 0.5 : 0.75) * this.beam;
      b.visible = N > 0.02;
    }
    // 不做動畫時名字會停在畫面上，看起來像已經抽中那個人：只寫「抽獎中」
    if (sp >= 0) this.text(snap ? W.drawing : NAMES[Math.floor(t * 14) % NAMES.length]!, snap ? '' : W.drawing);
    // 彩紙
    const ca = t - this.confAt;
    this.conf.visible = ca < 5 && this.winner >= 0;
    if (this.conf.visible) {
      const m = new THREE.Matrix4(),
        e = new THREE.Euler(),
        q = new THREE.Quaternion(),
        s = new THREE.Vector3(1, 1, 1),
        p = new THREE.Vector3(),
        wx = this.pos[this.winner * 3]!,
        wz = this.pos[this.winner * 3 + 2]!;
      for (let i = 0; i < 260; i++) {
        const a = i * 2.399,
          r = 0.6 + ((i % 17) / 17) * 2.6,
          up = 5 + (i % 11) * 0.45;
        const k = 1 - Math.exp(-ca * 2.6);
        p.set(wx + Math.cos(a) * r * k + Math.sin(ca * 2 + i) * 0.15, Math.max(0.03, 1 + up * k * 0.9 - ca * ca * 0.5 - ca * (0.5 + (i % 5) * 0.1)), wz + Math.sin(a) * r * k);
        e.set(ca * 5 + i, i, ca * 4 + i * 2);
        m.compose(p, q.setFromEuler(e), s);
        this.conf.setMatrixAt(i, m);
      }
      this.conf.instanceMatrix.needsUpdate = true;
    }
    // 鏡頭：讓會場剛好放進指定的寬度
    this.cam.fov = damp(this.cam.fov, v.fov ?? 24, L, dt);
    const need = Math.max((f.w * 1.12) / Math.max(this.cam.aspect, 0.001), f.d * 0.72) * v.fit;
    const half = 2 * Math.tan((this.cam.fov * Math.PI) / 360),
      k = this.stage.scale.x,
      face = v.screen;
    const dist = face ? (LED.w * k) / (face.wide * half * this.cam.aspect) : need / half;
    const T = face ? ([0, this.led3.y * k, this.stage.position.z + LED.z * k - f.z * 0.5] as const) : v.at;
    n.az = damp(n.az, v.az + (face ? 0 : Math.sin(t * 0.14) * 0.035), L, dt);
    n.el = damp(n.el, v.el, L, dt);
    n.d = damp(n.d, dist, L, dt);
    n.x = damp(n.x, T[0], L, dt);
    n.y = damp(n.y, T[1], L, dt);
    n.z = damp(n.z, T[2] + f.z * 0.5, L, dt);
    n.ox = damp(n.ox, v.dx ?? 0, L, dt);
    n.oy = damp(n.oy, face ? 0.5 - face.y : (v.dy ?? 0), L, dt);
    this.cam.position.set(n.x + Math.sin(n.az) * Math.cos(n.el) * n.d, n.y + Math.sin(n.el) * n.d, n.z + Math.cos(n.az) * Math.cos(n.el) * n.d);
    this.cam.lookAt(n.x, n.y, n.z);
    this.cam.far = n.d * 3;
    this.cam.near = n.d * 0.1;
    const w = this.r.domElement.clientWidth,
      h = this.r.domElement.clientHeight;
    this.cam.setViewOffset(w, h, n.ox * w, n.oy * h, w, h);
    this.r.render(this.scene, this.cam);
  }
  /** 場內大螢幕的四個角在畫面上的位置（像素；左上、右上、右下、左下） */
  corners(): [number, number][] {
    const w = this.r.domElement.clientWidth,
      h = this.r.domElement.clientHeight,
      x = LED.w / 2,
      y = this.led3.h / 2;
    this.stage.updateWorldMatrix(true, false);
    return (
      [
        [-x, y],
        [x, y],
        [x, -y],
        [-x, -y],
      ] as const
    ).map(([a, b]) => {
      const p = new THREE.Vector3(a, this.led3.y + b, LED.z).applyMatrix4(this.stage.matrixWorld).project(this.cam);
      return [((p.x + 1) / 2) * w, ((1 - p.y) / 2) * h];
    });
  }
  dispose() {
    this.photo = null;
    this.scene.traverse((o) => {
      const m = o as THREE.Mesh;
      m.geometry?.dispose();
      for (const x of [m.material].flat()) x?.dispose();
    });
    this.ledTex.dispose();
    this.r.dispose();
  }
}
