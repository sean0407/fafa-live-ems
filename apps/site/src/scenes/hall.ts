import * as THREE from 'three';
import { SCENE_WORDS as W, sceneText } from '@fafa/core/site-style';
import { DEMO_ROSTER } from '@fafa/core/demo';
import { canvas, damp, seeded, ticker, type Scene, type Setup, type Spot } from './scene';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

// A 整場宴會：一座宴會廳模型，每個小人是一位賓客。整頁只有這一個場景，由 mood（燈光）、count（人數）、view（鏡頭）三個值決定樣子。
// 桌椅、賓客、答題牌都用 InstancedMesh，幾千個人只畫十幾次。
const SEATS = 12,
  GAP = 3.35;
const NAMES = DEMO_ROSTER.map((p) => p.name);
const CLOTHES = ['#fff6f1', '#f7a8b8', '#8f1d2c', '#ffffff', '#e9c46a', '#3b0d17', '#f4d3cf', '#c2475a', '#5c7f86'];
const C = (h: string) => new THREE.Color(h);

interface View {
  az: number;
  el: number;
  fit: number;
  at: [number, number, number];
  dx?: number;
  dy?: number;
}

class Hall {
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
  confAt = -9;
  ledKey = '';
  constructor(canvas: HTMLCanvasElement, opt: { max: number }) {
    this.max = opt.max;
    this.r = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'high-performance', failIfMajorPerformanceCaveat: true });
    this.r.setPixelRatio(Math.min(devicePixelRatio, innerWidth < 700 ? 1.6 : 1.75));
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
    this.base = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), this.lit({ color: '#a51824' }));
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
    this.tables = new THREE.InstancedMesh(skirt, this.lit({ color: '#d8202b', side: THREE.DoubleSide }), T);
    this.tops = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.905, 0.905, 0.03, 48), this.lit({ color: '#e42e38' }), T);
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
    this.led.height = 640;
    this.ledTex = new THREE.CanvasTexture(this.led);
    this.ledTex.colorSpace = THREE.SRGBColorSpace;
    this.ledTex.anisotropy = 8;
    const add = (q: THREE.BufferGeometry, h: string, x: number, y: number, z: number) => {
      const m = new THREE.Mesh(q, this.lit({ color: h }));
      m.position.set(x, y, z);
      m.castShadow = m.receiveShadow = true;
      this.stage.add(m);
      return m;
    };
    add(new RoundedBoxGeometry(14.4, 0.7, 3.2, 3, 0.12), '#c21c28', 0, 0.35, 0);
    add(new THREE.BoxGeometry(14.41, 0.1, 3.21), '#ffe2e4', 0, 0.68, 0);
    add(new RoundedBoxGeometry(11.6, 5.2, 0.35, 3, 0.1), '#3b0d17', 0, 3.6, -0.9);
    const sc = new THREE.Mesh(new THREE.PlaneGeometry(11.1, 4.62), new THREE.MeshBasicMaterial({ map: this.ledTex }));
    sc.position.set(0, 3.6, -0.715);
    this.stage.add(sc);
    for (const s of [-1, 1]) {
      add(new THREE.CylinderGeometry(0.09, 0.09, 7.4, 12), '#7d1420', s * 6.6, 3.7, -0.3);
      add(new RoundedBoxGeometry(0.8, 2.3, 0.7, 2, 0.08), '#3b0d17', s * 6.55, 1.85, 0.4);
    }
    add(new THREE.BoxGeometry(13.6, 0.2, 0.2), '#7d1420', 0, 7.3, -0.3);
    for (let i = 0; i < 9; i++) add(new THREE.CylinderGeometry(0.13, 0.2, 0.42, 12), '#3b0d17', -5.6 + i * 1.4, 7.02, -0.2).rotation.x = -0.5;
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
  arrive(from: number) {
    const a = this.aOn.array as Float32Array;
    for (let i = 0; i < this.max; i++) {
      a[i] = 0;
      this.onTo[i] = 0;
    }
    const ord = Array.from({ length: this.count }, (_, i) => i),
      q = seeded(3);
    for (let i = ord.length - 1; i > 0; i--) {
      const j = Math.floor(q() * (i + 1));
      [ord[i], ord[j]] = [ord[j]!, ord[i]!];
    }
    this.order = ord;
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
  text(big: string, small: string, k = '') {
    const key = big + small + k;
    if (key === this.ledKey) return;
    this.ledKey = key;
    this.r.domElement.dataset.says = big;
    const g = this.led.getContext('2d')!,
      w = 1536,
      h = 640;
    g.fillStyle = '#d52029';
    g.fillRect(0, 0, w, h);
    g.fillStyle = '#bd1822';
    for (let i = 0; i < 12; i++) {
      const a = (i * Math.PI) / 6;
      g.beginPath();
      g.arc(w - 40 + 300 * Math.cos(a), h + 300 * Math.sin(a), 46, 0, 7);
      g.fill();
    }
    g.beginPath();
    g.arc(w - 40, h, 210, 0, 7);
    g.fill();
    g.fillStyle = '#fff';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.font = `900 ${big.length > 4 ? 200 : 300}px "FaFa Site"`;
    g.fillText(big, w / 2, h * 0.43);
    g.font = '900 84px "FaFa Site"';
    g.fillStyle = '#ffd7db';
    g.fillText(small, w / 2, h * 0.8);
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
      (b.material as THREE.ShaderMaterial).uniforms.k!.value = N * (i ? 0.5 : 0.75);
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
    const need = Math.max((f.w * 1.12) / Math.max(this.cam.aspect, 0.001), f.d * 0.72) * v.fit;
    const dist = need / (2 * Math.tan((this.cam.fov * Math.PI) / 360));
    const T = v.at;
    n.az = damp(n.az, v.az + Math.sin(t * 0.14) * 0.035, L, dt);
    n.el = damp(n.el, v.el, L, dt);
    n.d = damp(n.d, dist, L, dt);
    n.x = damp(n.x, T[0], L, dt);
    n.y = damp(n.y, T[1], L, dt);
    n.z = damp(n.z, T[2] + f.z * 0.5, L, dt);
    n.ox = damp(n.ox, v.dx ?? 0, L, dt);
    n.oy = damp(n.oy, v.dy ?? 0, L, dt);
    this.cam.position.set(n.x + Math.sin(n.az) * Math.cos(n.el) * n.d, n.y + Math.sin(n.el) * n.d, n.z + Math.cos(n.az) * Math.cos(n.el) * n.d);
    this.cam.lookAt(n.x, n.y, n.z);
    this.cam.far = n.d * 3;
    this.cam.near = n.d * 0.1;
    const w = this.r.domElement.clientWidth,
      h = this.r.domElement.clientHeight;
    this.cam.setViewOffset(w, h, n.ox * w, n.oy * h, w, h);
    this.r.render(this.scene, this.cam);
  }
}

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
