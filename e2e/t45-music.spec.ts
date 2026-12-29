import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { CUES, LOOP_FROM, RECOMMENDED, SFX, trackOf, TRACKS } from '../packages/core/src/music';
import { FAKE_EVENT, fakeConsole, fakeIntro, fakeRef, serveConsole, type FakeOptions } from './fake-console';

// 舞台的背景音樂與氣氛音效（T45、T48）：不用後端，房間由 fake-console.ts 假裝。
// 聲音真的有沒有出來、有沒有壓低，直接量舞台送到喇叭的音量。

let server: ViteDevServer;
let base = '';
test.beforeAll(async () => { ({ server, base } = await serveConsole()); });
test.afterAll(async () => { await server?.close(); });

/** 在喇叭前面接一個量測點：window.level() 是現在的音量（均方根），window.quietest() 是這段時間裡最長的無聲（毫秒） */
const meter = () => {
  const real = AudioNode.prototype.connect as (...a: unknown[]) => AudioNode;
  const w = window as unknown as { level: () => number; peak: () => number; live: () => number; most: () => number; hush: () => Promise<void>; wake: () => Promise<void> };
  /** 每個聲音從第幾秒響到第幾秒（照排定的時間） */
  const spans: { from: number; to: number }[] = [];
  const mine = new WeakMap<AudioBufferSourceNode, { from: number; to: number }>();
  let ctx: AudioContext | null = null;
  let tap: AnalyserNode | null = null;
  let live = 0;
  const start = AudioBufferSourceNode.prototype.start as (...a: unknown[]) => void;
  AudioBufferSourceNode.prototype.start = function (this: AudioBufferSourceNode, ...a: unknown[]) { const from = Math.max(Number(a[0] ?? 0), this.context.currentTime); const s = { from, to: this.loop ? Infinity : from + this.buffer!.duration }; spans.push(s); mine.set(this, s); live += 1; this.addEventListener('ended', () => { live -= 1; }); start.apply(this, a); } as never;
  const stop = AudioBufferSourceNode.prototype.stop as (...a: unknown[]) => void;
  AudioBufferSourceNode.prototype.stop = function (this: AudioBufferSourceNode, ...a: unknown[]) { const s = mine.get(this); if (s) s.to = Number(a[0] ?? 0); stop.apply(this, a); } as never;
  AudioNode.prototype.connect = function (this: AudioNode, ...a: unknown[]) {
    if (a[0] === this.context.destination && this !== tap) {
      ctx = this.context as AudioContext;
      tap = this.context.createAnalyser();
      tap.fftSize = 2048;
      real.call(tap, this.context.destination);
      return real.call(this, tap);
    }
    return real.apply(this, a);
  } as never;
  const read = () => { const b = new Float32Array(2048); tap?.getFloatTimeDomainData(b); return b; };
  w.level = () => Math.sqrt(read().reduce((s, v) => s + v * v, 0) / 2048);
  w.peak = () => read().reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  w.live = () => live;
  w.most = () => Math.max(0, ...spans.map((s) => spans.filter((o) => o.from <= s.from && o.to > s.from && o.to > o.from && s.to > s.from).length));
  w.hush = async () => { await ctx!.suspend(); };
  w.wake = async () => { await ctx!.resume(); };
};
async function openStage(context: BrowserContext, o: FakeOptions = {}, click = true) {
  const page = await context.newPage();
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.addInitScript(meter);
  const fake = await fakeConsole(page, { report: true, intros: 3, images: 1, ...o });
  await page.goto(`${base}/live/stage/${FAKE_EVENT}`);
  await expect(page.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');
  if (click) await page.mouse.click(640, 360);
  const sound = page.getByTestId('stage-sound');
  return { page, fake, bgm: page.locator('[data-bgm]'), sound };
}
/** 取一小段時間的平均音量 */
const level = (page: Page, ms = 600) => page.evaluate(async (ms) => {
  const w = window as unknown as { level: () => number };
  const all: number[] = [];
  for (const end = performance.now() + ms; performance.now() < end;) { all.push(w.level()); await new Promise((r) => setTimeout(r, 25)); }
  return all.reduce((a, b) => a + b, 0) / all.length;
}, ms);

test('自動：跟著畫面換首，同一首不重頭播；全黑與救場安靜、結束後接回來（AC-BGM-03、05）', async ({ context }) => {
  const { page, fake, bgm } = await openStage(context);
  await page.route(/\/api\/look\/.*\/stage-/, (route) => route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="9"/>' }));
  await expect(bgm).toHaveAttribute('data-bgm', RECOMMENDED.standby[0]);
  await expect.poll(() => level(page), { timeout: 8000 }).toBeGreaterThan(0.01);
  // 迎賓和待機是同一首：不另外起一個聲音
  const live = () => page.evaluate(() => (window as unknown as { live: () => number }).live());
  expect(await live()).toBe(1);
  fake.say({ t: 'scene', s: 'welcome' });
  await page.waitForTimeout(300);
  expect(await live()).toBe(1);
  const t = Date.now();
  fake.say({ t: 'scene', s: 'draw' });
  await expect(bgm).toHaveAttribute('data-bgm', RECOMMENDED.draw[0]);
  expect(Date.now() - t).toBeLessThan(2000);
  // 淡出之後，舊的那一首真的停了
  await expect.poll(live, { timeout: 3000 }).toBe(1);
  fake.say({ t: 'scene', s: 'image', i: fakeRef(0) });
  await expect(page.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'image');
  await page.waitForTimeout(300);
  await expect(bgm).toHaveAttribute('data-bgm', RECOMMENDED.draw[0]);
  for (const s of ['blackout', 'hold']) {
    fake.say({ t: 'scene', s });
    await expect(bgm).toHaveAttribute('data-bgm', '');
    await expect.poll(() => level(page, 200), { timeout: 2000 }).toBeLessThan(0.0005);
    fake.say({ t: 'scene', s: 'draw' });
    await expect(bgm).toHaveAttribute('data-bgm', RECOMMENDED.draw[0]);
    await expect.poll(() => level(page)).toBeGreaterThan(0.005);
  }
  // 出場：貴賓用貴賓的
  fake.say({ t: 'scene', s: 'intro', i: fakeIntro(2) });
  await expect(bgm).toHaveAttribute('data-bgm', RECOMMENDED.guest[0]);
});

test('控台：暫停、音量、換首；手動時換場景不動音樂（AC-BGM-03、04）', async ({ context }) => {
  const { page, fake, bgm } = await openStage(context);
  await expect(bgm).toHaveAttribute('data-bgm', RECOMMENDED.standby[0]);
  await page.waitForTimeout(2500);
  const loud = await level(page, 1500);
  fake.say({ t: 'music', v: { on: true, vol: 20, picks: {} } });
  await page.waitForTimeout(600);
  expect(await level(page, 1500)).toBeLessThan(loud * 0.4);
  fake.say({ t: 'music', v: { on: false, vol: 70, picks: {} } });
  await expect(bgm).toHaveAttribute('data-bgm', '');
  await expect.poll(() => level(page, 200), { timeout: 2500 }).toBeLessThan(0.0005);
  fake.say({ t: 'music', v: { on: true, vol: 70, picks: { standby: 'triumph' } } });
  await expect(bgm).toHaveAttribute('data-bgm', 'triumph');
  await page.close();

  const manual = await openStage(context, { music: { mode: 'manual', spots: {} } });
  await manual.page.waitForTimeout(800);
  await expect(manual.bgm).toHaveAttribute('data-bgm', '');
  manual.fake.say({ t: 'music', v: { on: true, vol: 70, picks: { manual: 'quickfire' } } });
  await expect(manual.bgm).toHaveAttribute('data-bgm', 'quickfire');
  manual.fake.say({ t: 'scene', s: 'quiz' });
  await manual.page.waitForTimeout(400);
  await expect(manual.bgm).toHaveAttribute('data-bgm', 'quickfire');
});

test('氣氛音效：每一個都響得出來、0.5 秒內；連按不破音；背景音樂先壓低再回來（AC-BGM-05、06）', async ({ context }) => {
  const { page, fake, bgm } = await openStage(context, { music: { mode: 'manual', spots: {} } });
  // 等音效解開
  await page.waitForTimeout(3500);
  for (const [i, k] of ['applause', 'cheer', 'drumroll', 'fanfare', 'boom', 'correct', 'wrong', 'trombone'].entries()) {
    // 等上一個響完
    await expect.poll(() => level(page, 100), { timeout: 8000 }).toBeLessThan(0.001);
    fake.say({ t: 'sfx', k });
    await expect.poll(() => level(page, 60), { timeout: 500, intervals: [20], message: k }).toBeGreaterThan(0.004);
    await expect(bgm).toHaveAttribute('data-sfx-count', String(i + 1));
  }
  const peak = page.evaluate(async () => {
    let m = 0;
    for (const end = performance.now() + 2500; performance.now() < end;) { m = Math.max(m, (window as unknown as { peak: () => number }).peak()); await new Promise((r) => setTimeout(r, 15)); }
    return m;
  });
  for (let i = 0; i < 12; i++) fake.say({ t: 'sfx', k: i % 2 ? 'applause' : 'fanfare' });
  expect(await peak, '疊在一起也不超過滿格').toBeLessThanOrEqual(1);
  await expect.poll(() => page.evaluate(() => (window as unknown as { live: () => number }).live())).toBeLessThanOrEqual(3);
  // 審查回歸：被擠掉的那個先收完，新的才開始
  expect(await page.evaluate(() => (window as unknown as { most: () => number }).most()), '同時響的個數').toBeLessThanOrEqual(3);
});

test('審查回歸：舞台還沒開始出聲時按的音效，之後不會一起補放', async ({ context }) => {
  const { page, fake, bgm } = await openStage(context, { music: { mode: 'manual', spots: {} } });
  await page.waitForTimeout(3500);
  await page.evaluate(() => (window as unknown as { hush: () => Promise<void> }).hush());
  for (const k of ['applause', 'cheer', 'fanfare']) fake.say({ t: 'sfx', k });
  await page.waitForTimeout(500);
  await page.evaluate(() => (window as unknown as { wake: () => Promise<void> }).wake());
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => (window as unknown as { live: () => number }).live())).toBe(0);
  await expect(bgm).toHaveAttribute('data-sfx-count', '0');
});

test('審查回歸：剛換首就全黑，上一首也要馬上停；選了「不放音樂」，換到自訂圖片也不會自己放起來', async ({ context }) => {
  const { page, fake, bgm } = await openStage(context, { music: { mode: 'auto', spots: { quiz: 'none' } } });
  await page.route(/\/api\/look\/.*\/stage-/, (route) => route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="9"/>' }));
  await expect(bgm).toHaveAttribute('data-bgm', RECOMMENDED.standby[0]);
  await page.waitForTimeout(3000);
  // 這一首先解開，換過去才是馬上
  fake.say({ t: 'scene', s: 'draw' });
  await expect(bgm).toHaveAttribute('data-bgm', RECOMMENDED.draw[0]);
  await page.waitForTimeout(1800);
  fake.say({ t: 'scene', s: 'standby' });
  await expect(bgm).toHaveAttribute('data-bgm', RECOMMENDED.standby[0]);
  fake.say({ t: 'scene', s: 'blackout' });
  await expect(bgm).toHaveAttribute('data-bgm', '');
  await expect.poll(() => page.evaluate(() => (window as unknown as { live: () => number }).live()), { timeout: 700, intervals: [50] }).toBe(0);
  fake.say({ t: 'scene', s: 'quiz' });
  await page.waitForTimeout(300);
  fake.say({ t: 'scene', s: 'image', i: fakeRef(0) });
  await expect(page.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'image');
  await page.waitForTimeout(800);
  await expect(bgm).toHaveAttribute('data-bgm', '');
});

test('審查回歸：這台舞台不能再用了（登入或配對失效）就馬上安靜；下載不到的曲子過一下會再試', async ({ context }) => {
  const { page, fake, bgm } = await openStage(context);
  await expect(bgm).toHaveAttribute('data-bgm', RECOMMENDED.standby[0]);
  let down = true;
  await page.route(`**/music/${trackOf(RECOMMENDED.draw[0])!.file}`, (route) => (down ? route.abort() : route.fallback()));
  await page.waitForTimeout(3500);
  await page.evaluate(() => caches.delete('fafa-live-music'));
  fake.say({ t: 'scene', s: 'draw' });
  await page.waitForTimeout(1000);
  await expect(bgm).toHaveAttribute('data-bgm', RECOMMENDED.standby[0]);
  down = false;
  await expect(bgm).toHaveAttribute('data-bgm', RECOMMENDED.draw[0], { timeout: 12_000 });
  await page.route('**/room-token', (route) => route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"請重新登入"}' }));
  fake.drop();
  fake.back();
  await expect.poll(() => page.evaluate(() => (window as unknown as { live: () => number }).live()), { timeout: 15_000 }).toBe(0);
  await expect(page.locator('[data-bgm]:not([data-bgm=""])')).toHaveCount(0);
});

test('舞台回報有沒有聲音：還沒點過是等人點、關掉是關著（AC-BGM-09）', async ({ context }) => {
  const { page, fake } = await openStage(context);
  await expect.poll(() => fake.shown.at(-1)).toMatchObject({ snd: 'on', bgm: RECOMMENDED.standby[0] });
  await page.keyboard.press('KeyS');
  await page.getByTestId('stage-sound-toggle').click();
  await expect.poll(() => fake.shown.at(-1)).toMatchObject({ snd: 'off' });
  await expect.poll(() => level(page, 200)).toBeLessThan(0.0005);
});

test('倒數與揭曉時背景音樂壓低再回來；連換 30 次也只留一個在響（AC-BGM-05、10）', async ({ context }) => {
  const { page, fake, bgm } = await openStage(context);
  await page.route('**/music/cue-*', (r) => r.abort());
  await expect(bgm).toHaveAttribute('data-bgm', RECOMMENDED.standby[0]);
  // 只看背景音樂那一路：錄音的提示音不給它，再把合成的靜音，量到的就是背景音樂
  await page.evaluate(() => { OscillatorNode.prototype.start = () => {}; OscillatorNode.prototype.stop = () => {}; });
  const prize = { id: 'p', name: '頭獎', animation: 'slot', image: null, quantity: 1, left: 1, kind: 'normal', provider: null };
  const draw = { phase: 'spinning', prize, count: 1, id: 'd1', seq: 1, round: 1, sample: ['王小明', '林小美'] };
  fake.say({ t: 'scene', s: 'draw' });
  fake.say({ t: 'draw', d: draw });
  await expect(bgm).toHaveAttribute('data-bgm', RECOMMENDED.draw[0]);
  await page.waitForTimeout(2500);
  const before = await level(page, 1500);
  fake.say({ t: 'draw', d: { ...draw, phase: 'revealed', winners: [{ id: 'w', n: '王小明', d: '業務部' }] } });
  await expect.poll(() => level(page, 300), { timeout: 5000 }).toBeLessThan(before * 0.5);
  await expect.poll(() => level(page, 1000), { timeout: 9000 }).toBeGreaterThan(before * 0.6);
  for (let i = 0; i < 30; i++) { fake.say({ t: 'scene', s: i % 2 ? 'quiz' : 'winners' }); await page.waitForTimeout(40); }
  await expect(bgm).toHaveAttribute('data-bgm', RECOMMENDED.quiz[0]);
  await expect.poll(() => page.evaluate(() => (window as unknown as { live: () => number }).live()), { timeout: 5000 }).toBe(1);
});

test('接頭聽不出中斷：循環接回開頭之後，和檔案裡原本接著的內容是同一段（AC-BGM-10）', async ({ page }) => {
  await page.goto(`${base}/live/stage/${FAKE_EVENT}`);
  for (const track of TRACKS) {
    const m = await page.evaluate(async ({ file, loop, from }) => {
      const data = await (await fetch(`/live/music/${file}`)).arrayBuffer();
      const buffer = await new OfflineAudioContext(2, 1, 48_000).decodeAudioData(data);
      const ctx = new OfflineAudioContext(1, 48_000 * 0.4, 48_000);
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.loop = true;
      src.loopStart = from;
      src.loopEnd = from + loop;
      src.connect(ctx.destination);
      src.start(0, from + loop - 0.2);
      const straight = new OfflineAudioContext(1, 48_000 * 0.4, 48_000);
      const plain = straight.createBufferSource();
      plain.buffer = buffer;
      plain.connect(straight.destination);
      plain.start(0, from + loop - 0.2);
      const [a, b] = [(await ctx.startRendering()).getChannelData(0), (await straight.startRendering()).getChannelData(0)];
      const rms = (f: (i: number) => number) => { let s = 0; for (let i = 0; i < a.length; i++) s += f(i) ** 2; return Math.sqrt(s / a.length); };
      let jump = 0;
      let usual = 0;
      for (let i = 1; i < a.length; i++) { const d = Math.abs(a[i]! - a[i - 1]!); if (Math.abs(i - 9600) < 50) jump = Math.max(jump, d); else usual = Math.max(usual, d); }
      return { length: buffer.duration, sound: rms((i) => a[i]!), diff: rms((i) => a[i]! - b[i]!), jump, usual };
    }, { file: track.file, loop: track.loop, from: LOOP_FROM });
    expect(m.length, `${track.name}：檔案後面還有多的一段`).toBeGreaterThan(LOOP_FROM + track.loop + 0.2);
    // 名曲是收尾淡出、停一秒再從頭：接頭前本來就沒聲音，只看有沒有爆音
    if (track.by !== '程式合成') { expect(m.jump, `${track.name}：接頭沒有爆音`).toBeLessThanOrEqual(Math.max(m.usual * 1.2, 0.01)); continue; }
    expect(m.sound, `${track.name}：接頭附近有聲音`).toBeGreaterThan(0.003);
    expect(m.diff / m.sound, `${track.name}：和原本接著的內容差多少`).toBeLessThan(0.2);
    expect(m.jump, `${track.name}：接頭沒有爆音`).toBeLessThanOrEqual(m.usual * 1.2);
  }
});

test('提示音放的是錄音，存過以後斷網也有；下載不到時當場合成一個，過一下再補（AC-CON-20）', async ({ context }) => {
  const prize = { id: 'p1', name: '頭獎', animation: 'slot', image: null, quantity: 1, left: 1, kind: 'normal', provider: null };
  // 先測下載不到的（存過一次就有了），再測存好以後網路不通
  for (const round of ['壞', '好', '存過以後斷網']) {
    const { page, fake } = await openStage(context, { prizes: ['頭獎'] });
    const cues = new Set<string>();
    page.on('requestfinished', (r) => { if (r.url().includes('/music/cue-')) cues.add(r.url()); });
    // 畫面出來兩秒後才開始下載
    if (round !== '好') await page.route('**/music/**', (r) => r.abort());
    await page.evaluate(() => {
      const w = window as unknown as { osc: number };
      w.osc = 0;
      const start = OscillatorNode.prototype.start as (...a: unknown[]) => void;
      OscillatorNode.prototype.start = function (this: OscillatorNode, ...a: unknown[]) { w.osc += 1; start.apply(this, a); } as never;
    });
    const osc = async () => {
      const last = await page.evaluate(() => { const w = window as unknown as { osc: number }; const n = w.osc; w.osc = 0; return n; });
      return last;
    };
    if (round === '好') await expect.poll(() => cues.size, { timeout: 10_000 }).toBe(Object.keys(CUES).length);
    else await page.waitForTimeout(3_000);
    await page.waitForTimeout(300);
    fake.say({ t: 'scene', s: 'draw' });
    fake.say({ t: 'draw', d: { phase: 'spinning', prize, count: 1, id: 'd1', seq: 1, round: 1, sample: ['王小明', '林小美'] } });
    await expect(page.getByTestId('stage-sound')).toHaveAttribute('data-last', 'tick');
    if (round === '壞') {
      expect(await osc()).toBeGreaterThan(0);
      // 審查回歸：網路好了之後不必重開舞台，過一下就換成錄音
      await page.unroute('**/music/**');
      await expect.poll(async () => { await osc(); await page.waitForTimeout(600); return osc(); }, { timeout: 15_000 }).toBe(0);
      await page.evaluate(() => caches.delete('fafa-live-music'));
    } else expect(await osc(), round).toBe(0);
    await page.close();
  }
});

test('每一個提示音與音效的檔案都解得開，倒數聲夠響（AC-CON-20）', async ({ page }) => {
  await page.goto(`${base}/live/stage/${FAKE_EVENT}`);
  for (const file of [...Object.values(CUES), ...SFX.map((s) => s.file)]) {
    const m = await page.evaluate(async (f) => {
      const b = await new OfflineAudioContext(2, 1, 48_000).decodeAudioData(await (await fetch(`/live/music/${f}`)).arrayBuffer());
      const d = b.getChannelData(0).subarray(0, 48_000 * 0.15);
      return { secs: b.duration, rms: Math.sqrt(d.reduce((s, v) => s + v * v, 0) / d.length) };
    }, file);
    expect(m.secs, file).toBeGreaterThan(0.05);
    // 審查回歸：原本只有 20 毫秒的滴答，會場吵的時候聽不到
    if (file === CUES.count) expect(m.rms, '倒數').toBeGreaterThan(0.08);
  }
});

test('審查回歸：按救場時，正在響的長音效也馬上停（AC-BGM-05）', async ({ context }) => {
  const { page, fake, bgm } = await openStage(context, { music: { mode: 'manual', spots: {} } });
  await page.waitForTimeout(3500);
  fake.say({ t: 'sfx', k: 'applause' });
  await expect(bgm).toHaveAttribute('data-sfx-count', '1');
  await expect.poll(() => level(page, 100), { timeout: 2000 }).toBeGreaterThan(0.004);
  fake.say({ t: 'scene', s: 'hold' });
  await page.waitForTimeout(600);
  expect(await level(page, 300)).toBeLessThan(0.001);
});
