import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { fakeAdmin, serveAdmin } from './fake-admin';
import { FAKE_EVENT, fakeConsole, serveConsole } from './fake-console';
import { expectMobileLayoutOk, openAdmin } from './helpers';
import { drawAnyway, SCENE_ON } from './scene-on';

// 公司字型（AC-CUS-04、05）：上傳前檢查、授權確認、預覽與舞台用同一套、斷網重開還在、載不到時照常顯示。伺服器是假的。設 SHOTS=資料夾 會存截圖。
test.use(SCENE_ON);

const SHOTS = process.env.SHOTS;
const FILE = 'apps/api/public/fonts/fafa-hand-400.woff2'; // 拿手寫體當公司字型，一看就知道有沒有換
const BYTES = readFileSync(FILE);
const HASH = createHash('sha256').update(BYTES).digest('hex').slice(0, 16);
let admin: { server: ViteDevServer; base: string };
let live: { server: ViteDevServer; base: string };
test.beforeAll(async () => { [admin, live] = await Promise.all([serveAdmin(), serveConsole()]); if (SHOTS) mkdirSync(SHOTS, { recursive: true }); });
test.afterAll(async () => { await admin?.server.close(); await live?.server.close(); });
const shot = async (page: Page, name: string) => { if (SHOTS) { await page.waitForTimeout(500); await page.screenshot({ path: `${SHOTS}/t68-${name}.png` }); } };

async function openLook(page: Page): Promise<void> {
  await fakeAdmin(page);
  await page.goto(`${admin.base}/app/`);
  await page.getByRole('button', { name: '管理' }).click();
  await expect(page.getByTestId('overview')).toHaveAttribute('data-ready', 'yes');
  await openAdmin(page, 'look');
  await page.getByTestId('look-texts').click();
}
/** 這個頁面有沒有載好公司字型 */
const loaded = (page: Page) => page.evaluate(() => [...document.fonts].some((f) => f.family.replace(/"/g, '') === 'FaFa Own' && f.status === 'loaded'));
const upload = async (page: Page) => {
  await page.getByTestId('own-font-open').click();
  await page.getByTestId('own-font-licensed').check();
  await page.getByTestId('own-font-file').setInputFiles({ name: '沃克思標準字_NotoSansTraditionalChinese_VariableFont_wght.woff2', mimeType: 'font/woff2', buffer: BYTES });
};

test('上傳：要先勾授權；不是字型、壞掉的說明原因且原本的設定不動；好的馬上用在預覽，可以換回、移除', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 900 });
  await openLook(page);
  const sent: string[] = [];
  page.on('request', (r) => { if (r.url().includes('/font') && r.method() === 'PUT') sent.push(r.url()); });
  await page.getByTestId('font-kai').check();
  await page.getByTestId('own-font-open').click();
  const file = page.getByTestId('own-font-file'), error = page.getByTestId('own-font-error');
  await expect(file).toBeDisabled();
  await page.getByTestId('own-font-licensed').check();
  await file.setInputFiles({ name: '照片.woff2', mimeType: 'font/woff2', buffer: Buffer.alloc(400, 7) });
  await expect(error).toContainText('只能上傳 WOFF2、TTF 或 OTF');
  // 檔頭與長度都對、內容是亂的：瀏覽器載不起來
  const junk = Buffer.from(BYTES.subarray(0, 4000)); junk.writeUInt32BE(junk.length, 8);
  await file.setInputFiles({ name: '壞掉.woff2', mimeType: 'font/woff2', buffer: junk });
  await expect(error).toContainText('壞掉或不完整');
  await file.setInputFiles({ name: '太大.ttf', mimeType: 'font/ttf', buffer: Buffer.alloc(10 * 1024 * 1024 + 1) });
  await expect(error).toContainText('上限 10 MB');
  expect(sent).toEqual([]);
  await expect(page.getByTestId('font-kai')).toBeChecked();
  await shot(page, 'error');

  await file.setInputFiles({ name: '沃克思標準字 Bold.woff2', mimeType: 'font/woff2', buffer: BYTES });
  await expect(page.getByTestId('font-own')).toBeChecked();
  await expect(page.getByTestId('font-picker')).toContainText('沃克思標準字 Bold');
  await expect(file).toHaveCount(0);
  const stage = page.getByTestId('preview-stage');
  await expect(stage).toHaveAttribute('data-font', 'own');
  expect(await stage.locator('.stage-title').first().evaluate((el) => getComputedStyle(el).fontFamily)).toMatch(/^"FaFa Own"/);
  await expect.poll(() => loaded(page)).toBe(true);
  await shot(page, 'uploaded');
  // 選別的再選回來
  await page.getByTestId('font-theme').check();
  await expect(stage).not.toHaveAttribute('data-font', /./);
  await page.getByTestId('font-own').check();
  await expect(stage).toHaveAttribute('data-font', 'own');
  await page.getByTestId('own-font-remove').click();
  await page.getByTestId('own-font-remove-yes').click();
  await expect(page.getByTestId('font-own')).toHaveCount(0);
  await expect(page.getByTestId('font-theme')).toBeChecked();
});

for (const width of [320, 375]) test(`手機寬度 ${width}：上傳與移除都按得到，沒有東西超出畫面 @layout`, async ({ page }) => {
  await page.setViewportSize({ width, height: 740 });
  await openLook(page);
  await page.getByTestId('own-font-open').click();
  await expectMobileLayoutOk(page);
  await page.getByTestId('company-font').scrollIntoViewIfNeeded();
  await shot(page, `open-${width}`);
  await page.getByTestId('own-font-open').click();
  await upload(page);
  await expect(page.getByTestId('font-own')).toBeChecked();
  await page.getByTestId('own-font-remove').click();
  await expectMobileLayoutOk(page);
  await page.getByTestId('company-font').scrollIntoViewIfNeeded();
  await shot(page, `remove-${width}`);
});

/** 開舞台：主視覺選了公司字型；mode 是讀字型那一支的狀態 */
async function openStage(page: Page, o: { solid?: boolean; theme?: string } = {}) {
  const net = { mode: 'ok' as 'ok' | 'fail' | 'wrong', asked: [] as { auth: string; hash: string }[] };
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await fakeConsole(page, { theme: 'roundtable', ...o });
  await page.route(/\/api\/look\/[0-9a-f-]+$/, async (route) => {
    const base = { theme: o.theme ?? 'roundtable', scene: null, primary: '#d9232e', onPrimary: '#ffffff', custom: false, trial: false, rehearsal: false, shade: 60, logo: null, bg: null, bgSmall: null, bgs: {}, seatmap: null, winner: { show: 'name_dept', mask: false }, rules: null, claim: null, texts: {}, layout: {} };
    await route.fulfill({ json: { name: '沃克思之夜 二〇二七', look: { ...base, scene: o.solid ? 'hall' : null, font: 'own', fontHash: HASH } } });
  });
  await page.route(/\/api\/live\/[0-9a-f-]+\/font$/, async (route) => {
    net.asked.push({ auth: (await route.request().headerValue('authorization')) ?? '', hash: (route.request().postDataJSON() as { hash: string }).hash });
    if (net.mode === 'fail') return route.fulfill({ status: 503, json: { error: 'x' } });
    return route.fulfill({ contentType: 'font/woff2', body: net.mode === 'wrong' ? BYTES.subarray(0, 5000) : BYTES });
  });
  await page.goto(`${live.base}/live/stage/${FAKE_EVENT}`);
  await expect(page.getByTestId('stage-scene')).toHaveAttribute('data-font', 'own');
  return net;
}

test('舞台：帶連線憑證去讀，載好就換上；讀不到也能重新開，用的是存在這台電腦的那一份', async ({ page }) => {
  const net = await openStage(page);
  await expect.poll(() => loaded(page)).toBe(true);
  expect(net.asked).toEqual([{ auth: expect.stringMatching(/^Room .+/) as unknown as string, hash: HASH }]);
  await expect(page.getByTestId('stage-panel')).toContainText('沃克思之夜');
  await shot(page, 'stage');
  net.mode = 'fail';
  await page.reload();
  await expect.poll(() => loaded(page)).toBe(true);
  expect(net.asked).toHaveLength(1);
});

test('舞台：字型載不到、或載到的不完整，大字照常看得到（黑體），不會空白', async ({ page }) => {
  for (const mode of ['fail', 'wrong'] as const) {
    const net = await openStage(page);
    net.mode = mode;
    await page.evaluate(async () => { for (const k of await caches.keys()) await caches.delete(k); });
    net.asked.length = 0;
    await page.reload();
    await expect.poll(() => net.asked.length).toBeGreaterThan(0);
    const title = page.getByTestId('stage-panel').locator('.stage-title').first();
    await expect(title).toBeVisible();
    expect((await title.boundingBox())!.height).toBeGreaterThan(20);
    await page.waitForTimeout(300);
    expect(await loaded(page)).toBe(false);
    await shot(page, `stage-${mode}`);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
});

test('立體場景：字型載好之後，場景裡的大字也換成公司字型', async ({ page }) => {
  test.setTimeout(120_000);
  await drawAnyway(page);
  await openStage(page, { solid: true });
  await expect(page.getByTestId('stage-scene')).toHaveAttribute('data-live', 'hall', { timeout: 60_000 });
  await expect.poll(() => loaded(page)).toBe(true);
  await expect(page.getByTestId('stage-scene')).toHaveAttribute('data-live', 'hall', { timeout: 60_000 });
  await page.waitForTimeout(1500);
  await shot(page, 'stage-hall');
});

// 直接叫共用的那一支，才控制得了誰先誰後
const MODULE = `/live/@fs${process.cwd()}/packages/ui/src/company-font.ts`;

test('審查回歸：下載到一半就清除，晚回來的不會又存進這台電腦；舊版要等新版存好才清', async ({ page }) => {
  await page.goto(`${live.base}/live/nowhere`);
  const other = readFileSync('apps/api/public/fonts/fafa-kai-700.woff2');
  const got = await page.evaluate(async ({ mod, a, b }) => {
    const { saveOwnFont, dropOwnFont } = await import(/* @vite-ignore */ mod) as typeof import('../packages/ui/src/company-font');
    const bytes = (x: string) => Uint8Array.from(atob(x), (c) => c.charCodeAt(0));
    const list = async () => (await (await caches.open('fafa-own-font')).keys()).map((r) => new URL(r.url).pathname.split('/').pop());
    let answer!: (r: Response) => void;
    const slow = saveOwnFont('e1', a.hash, () => new Promise<Response>((r) => { answer = r; }));
    while (!answer) await new Promise((r) => setTimeout(r, 5));
    await dropOwnFont('e1');
    answer(new Response(bytes(a.data)));
    await slow;
    const wiped = await list();
    await saveOwnFont('e1', a.hash, async () => new Response(bytes(a.data)));
    await saveOwnFont('e1', b.hash, async () => new Response('', { status: 503 }));
    const failed = await list();
    await saveOwnFont('e1', b.hash, async () => new Response(bytes(b.data)));
    return { wiped, failed, done: await list() };
  }, { mod: MODULE, a: { hash: HASH, data: BYTES.toString('base64') }, b: { hash: createHash('sha256').update(other).digest('hex').slice(0, 16), data: other.toString('base64') } });
  expect(got.wiped).toEqual([]);
  expect(got.failed).toEqual([HASH]);
  expect(got.done).toHaveLength(1);
  expect(got.done).not.toContain(HASH);
});

test('審查回歸：換了字型，舊的那份晚下載完也不會蓋掉新的；換到別場活動，上一場的字型馬上拿掉', async ({ page }) => {
  await page.goto(`${live.base}/live/nowhere`);
  const other = readFileSync('apps/api/public/fonts/fafa-kai-700.woff2');
  const got = await page.evaluate(async ({ mod, a, b }) => {
    const { useOwnFont } = await import(/* @vite-ignore */ mod) as typeof import('../packages/ui/src/company-font');
    const React = (await import(/* @vite-ignore */ '/live/@id/react' as string)).default as typeof import('react');
    const { createRoot } = (await import(/* @vite-ignore */ '/live/@id/react-dom/client' as string)).default as typeof import('react-dom/client');
    const bytes = (x: string) => Uint8Array.from(atob(x), (c) => c.charCodeAt(0));
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const answers: Record<string, (r: Response) => void> = {};
    let ready = false;
    const Probe = ({ id, hash }: { id: string; hash: string }) => { ready = useOwnFont(id, hash, (h) => new Promise((r) => { answers[`${id}/${h}`] = r; })); return null; };
    const root = createRoot(document.body.appendChild(document.createElement('div')));
    const own = () => [...document.fonts].filter((f) => f.family.replace(/"/g, '') === 'FaFa Own');
    const asked = async (k: string) => { for (let i = 0; i < 200 && !answers[k]; i++) await wait(10); return answers[k]!; };
    root.render(React.createElement(Probe, { id: 'e1', hash: a.hash }));
    const first = await asked(`e1/${a.hash}`);
    root.render(React.createElement(Probe, { id: 'e1', hash: b.hash }));
    (await asked(`e1/${b.hash}`))(new Response(bytes(b.data)));
    for (let i = 0; i < 200 && !ready; i++) await wait(10);
    const face = own()[0];
    first(new Response(bytes(a.data)));
    await wait(400);
    const same = own().length === 1 && own()[0] === face && ready;
    root.render(React.createElement(Probe, { id: 'e2', hash: a.hash }));
    await asked(`e2/${a.hash}`);
    return { had: !!face, same, left: own().length, ready };
  }, { mod: MODULE, a: { hash: HASH, data: BYTES.toString('base64') }, b: { hash: createHash('sha256').update(other).digest('hex').slice(0, 16), data: other.toString('base64') } });
  expect(got).toEqual({ had: true, same: true, left: 0, ready: false });
});
