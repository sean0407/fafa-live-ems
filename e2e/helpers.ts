import { execFileSync } from 'node:child_process';
import { expect, type Locator, type Page } from '@playwright/test';
import pg from 'pg';
import { TWO_PAGES } from '../packages/core/src/admin-place';

/** 本機資料庫的位置。用到時才問：不用後端的測試（假的伺服器）在沒有開資料庫的電腦上也能跑。 */
let known: { MAILPIT_URL: string; DB_URL: string } | null = null;
const status = () => (known ??= JSON.parse(execFileSync('supabase', ['status', '-o', 'json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })) as { MAILPIT_URL: string; DB_URL: string });

/** 測試活動的日期：四週後（台灣時間） */
export const EVENT_DATE = new Date(Date.now() + 28 * 86_400_000 + 8 * 3600_000).toISOString().slice(0, 10);

/** 測試活動日之後的第 n 天，例如 2027-01-22 */
export const dayAfterEvent = (n: number): string => new Date(Date.parse(EVENT_DATE) + n * 86_400_000).toISOString().slice(0, 10);

/** 直接對本機資料庫下指令（管理者身分）：只用來模擬「API 沒經手」的情況。 */
export async function dbAdmin(sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  const c = new pg.Client({ connectionString: status().DB_URL });
  await c.connect();
  try {
    return (await c.query(sql, params)).rows as Record<string, unknown>[];
  } finally {
    await c.end();
  }
}

const usedMail = new Set<string>();
/** 從本機假信箱讀最新一封寄給這個 Email 的驗證碼。 */
async function readOtp(email: string, after: number): Promise<string> {
  for (let i = 0; i < 40; i++) {
    const res = await fetch(`${status().MAILPIT_URL}/api/v1/search?query=${encodeURIComponent(`to:${email}`)}&limit=5`);
    const list = (await res.json()) as { messages: { ID: string; Created: string }[] };
    // 用過的信不再用：同一個 Email 幾秒內登入第二次時，上一封還在「2 秒內」的範圍裡
    const msg = list.messages.find((m) => new Date(m.Created).getTime() >= after - 2000 && !usedMail.has(m.ID));
    if (msg) {
      const full = (await (await fetch(`${status().MAILPIT_URL}/api/v1/message/${msg.ID}`)).json()) as { Text: string; HTML: string };
      const code = /\b(\d{6})\b/.exec(full.Text || full.HTML)?.[1];
      if (code) { usedMail.add(msg.ID); return code; }
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('收不到驗證信');
}

/** 從本機假信箱讀登入信裡的連結。 */
export async function readLoginLink(email: string, after: number): Promise<string> {
  for (let i = 0; i < 40; i++) {
    const res = await fetch(`${status().MAILPIT_URL}/api/v1/search?query=${encodeURIComponent(`to:${email}`)}&limit=5`);
    const list = (await res.json()) as { messages: { ID: string; Created: string }[] };
    const msg = list.messages.find((m) => new Date(m.Created).getTime() >= after - 2000);
    if (msg) {
      const full = (await (await fetch(`${status().MAILPIT_URL}/api/v1/message/${msg.ID}`)).json()) as { HTML: string };
      const href = /href="([^"]+)"/.exec(full.HTML)?.[1];
      if (href) return href.replace(/&amp;/g, '&');
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('收不到登入信');
}

export function uniqueEmail(prefix = 'organizer'): string {
  return `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.test`;
}

/** 用 Email 驗證碼登入後台（不建立組織）。預設是舊的兩頁做法（第一場辦完前都留著），一頁式的給 onePage。 */
export async function login(page: Page, email: string, onePage = false): Promise<void> {
  if (!onePage) await page.addInitScript((k) => localStorage.setItem(k, '1'), TWO_PAGES);
  await page.goto('/app/');
  await page.getByLabel('Email').fill(email);
  const sentAt = Date.now();
  await page.getByRole('button', { name: '寄驗證碼給我' }).click();
  await page.getByLabel('驗證碼').fill(await readOtp(email, sentAt));
  await page.getByRole('button', { name: '登入' }).click();
  await expect(page.getByRole('button', { name: '登出' })).toBeVisible();
}

/** 這個分頁目前登入者的憑證（打 API 用）。 */
export async function accessToken(page: Page): Promise<string> {
  return page.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => /^sb-.*-auth-token$/.test(k));
    return (JSON.parse(localStorage.getItem(key!)!) as { access_token: string }).access_token;
  });
}

/** 活動列表上「自己建的那一場」的管理按鈕：每個組織一開始就有一場「尾牙test」，不算 */
export const OWN_EVENT = /^管理：(?!尾牙test$)/;

/** 用 Email 驗證碼登入後台，並建立組織。 */
export async function loginAndCreateOrg(page: Page, email = uniqueEmail(), onePage = false): Promise<string> {
  await login(page, email, onePage);
  await page.getByLabel('組織名稱').fill('測試活動公司');
  await page.getByRole('button', { name: '建立', exact: true }).click();
  await expect(page.getByRole('heading', { name: '建立活動' })).toBeVisible();
  return email;
}

export async function createEvent(page: Page, name: string): Promise<string> {
  await page.getByLabel('活動名稱').fill(name);
  await page.getByLabel('活動日期').fill(EVENT_DATE);
  await page.getByRole('button', { name: '建立活動' }).click();
  // 機器忙時建立活動、轉到活動頁會超過 5 秒
  await expect(page.getByRole('heading', { name })).toBeVisible({ timeout: 15_000 });
  return page.url();
}

export type AdminTab = 'home' | 'roster' | 'prizes' | 'quiz' | 'intro' | 'music' | 'look' | 'winner' | 'rules' | 'live' | 'rehearsal' | 'watch' | 'results' | 'settings';
/** 後台活動頁：換到某一頁（已經在那一頁就不動）。獎項、問答、出場、音樂都在「節目」裡。 */
export async function openAdmin(page: Page, tab: AdminTab): Promise<void> {
  const press = async (id: string, now: string) => {
    const button = page.getByTestId(id);
    await expect(button).toBeVisible();
    if ((await button.getAttribute(now)) !== (now === 'aria-current' ? 'page' : 'true')) await button.click();
  };
  if (tab === 'settings') return press('nav-settings', 'aria-pressed');
  // 外觀頁一次看一個畫面：主視覺、得獎者、規則與領獎
  if (tab === 'look' || tab === 'winner' || tab === 'rules') {
    await press('nav-look', 'aria-current');
    return press(`look-${tab === 'look' ? 'main' : tab}`, 'aria-pressed');
  }
  // 現場頁一次看一塊：報到、彩排、結果
  if (tab === 'live' || tab === 'rehearsal' || tab === 'watch' || tab === 'results') {
    await press('nav-live', 'aria-current');
    return press(`seg-${tab}`, 'aria-pressed');
  }
  const part = tab === 'prizes' || tab === 'quiz' || tab === 'intro' || tab === 'music' || tab === 'party';
  await press(`nav-${part ? 'show' : tab}`, 'aria-current');
  if (part) await press(`seg-${tab}`, 'aria-pressed');
}

export async function addAttendee(page: Page, a: { name: string; employeeNo?: string; table?: string; verifyCode?: string }): Promise<void> {
  await openAdmin(page, 'roster');
  const before = await page.getByTestId('personal-link').count();
  await page.getByLabel('姓名', { exact: true }).fill(a.name);
  if (a.employeeNo) await page.getByLabel('員工編號（選填）').fill(a.employeeNo);
  if (a.table) await page.getByLabel('桌次（選填）').fill(a.table);
  if (a.verifyCode) await page.getByLabel('驗證碼（選填，自助報到用）').fill(a.verifyCode);
  await page.getByRole('button', { name: '新增', exact: true }).click();
  // 本機資料庫累積很多場活動、機器忙時，新增後重讀名單會超過 5 秒
  await expect(page.getByTestId('personal-link')).toHaveCount(before + 1, { timeout: 15_000 });
}

/** 320 與 375 寬度的三項必過檢查之一、之二：不能橫向捲動；捲到最上面看得到第一個內容。 */
export async function expectMobileLayoutOk(page: Page): Promise<void> {
  const r = await page.evaluate(() => {
    window.scrollTo(0, 0);
    const doc = document.documentElement;
    const first = document.querySelector('main, .stage-frame, #root > *');
    const rect = first?.getBoundingClientRect();
    const overflowing = Array.from(document.querySelectorAll('body *'))
      .filter((el) => {
        const b = el.getBoundingClientRect();
        if (b.width === 0 || b.height === 0) return false;
        // 放在可橫向捲動容器裡的表格不算超出畫面
        if (el.closest('.table-wrap')) return false;
        return b.right > doc.clientWidth + 1;
      })
      .map((el) => `${el.tagName.toLowerCase()}.${el.className}`)
      .slice(0, 5);
    return { scrollWidth: doc.scrollWidth, clientWidth: doc.clientWidth, firstTop: rect?.top ?? -1, overflowing };
  });
  expect(r.overflowing, '有元素超出畫面右邊').toEqual([]);
  expect(r.scrollWidth, '頁面可以橫向捲動').toBeLessThanOrEqual(r.clientWidth);
  expect(r.firstTop, '捲到最上面看不到第一個內容').toBeGreaterThanOrEqual(0);
}

/** 在瀏覽器裡開一條連線，送出 hello 後依序送出 sends，收集伺服器回應直到 done 或逾時。 */
export async function talk(
  page: Page,
  path: string,
  token: string,
  sends: unknown[],
): Promise<string[]> {
  return page.evaluate(
    async ({ path, token, sends }) =>
      new Promise<string[]>((resolve) => {
        const got: string[] = [];
        const ws = new WebSocket(`ws://${location.host}${path}`);
        ws.onopen = () => ws.send(JSON.stringify({ t: 'hello', v: 1, tk: token }));
        ws.onmessage = (ev) => {
          const m = JSON.parse(ev.data);
          got.push(m.t === 'error' ? `error:${m.code}` : m.t);
          if (m.t === 'welcome') for (const x of sends) ws.send(JSON.stringify(x));
          if (m.t === 'error' || m.t === 'scene') resolve(got);
        };
        ws.onclose = () => resolve(got);
        setTimeout(() => resolve(got), 4000);
      }),
    { path, token, sends },
  );
}

/** 做一個 CSV 檔（UTF-8 含 BOM，Excel 存出來的樣子）給匯入用。 */
export function csvFile(name: string, rows: string[][]): { name: string; mimeType: string; buffer: Buffer } {
  const text = rows.map((r) => r.map((v) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)).join(',')).join('\r\n');
  return { name, mimeType: 'text/csv', buffer: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]) };
}

/** 還沒正式開始時，控台的預覽、大螢幕、主控都收著：打開來。已經開始、或已經打開的不動。重新整理控台之後又會收起來。 */
export async function openDesk(consolePage: Page): Promise<void> {
  await expect(consolePage.getByTestId('console-place')).toHaveAttribute('data-k', /./);
  const desk = consolePage.getByTestId('desk-toggle').filter({ hasText: '打開大螢幕' });
  if (await desk.isVisible()) await desk.click();
}

/** 控台按「由這台主控」取得主控權（AC-OFF-07）：之後才能切換舞台、抽獎、控制問答。 */
export async function takeControl(consolePage: Page): Promise<void> {
  // 主控權寫在狀態燈裡，平常收著
  const state = consolePage.getByTestId('control-state');
  await expect(state).toBeAttached();
  // 同一個瀏覽器開的第二個分頁是同一台裝置，已經是主控了
  await openDesk(consolePage);
  if ((await state.getAttribute('data-holder')) !== 'me') await consolePage.getByTestId('control-take').click();
  await expect(state).toHaveAttribute('data-holder', 'me');
}

/** 手機寬度一次只看一塊（D15）：換到那一塊；寬的時候都看得到，不用換 */
export async function seePane(consolePage: Page, pane: 'flow' | 'work' | 'air'): Promise<void> {
  const button = consolePage.getByTestId(`pane-${pane}`);
  if (!await button.isVisible()) return;
  await button.click();
  await expect(button).toHaveAttribute('aria-current', 'true');
}

/** 控台左下的設定區一次只放一塊：先換到要用的那一塊（只有這台看得到，不會動到大螢幕）。設備在最上面那一排。 */
export async function openTab(consolePage: Page, tab: 'draw' | 'quiz' | 'party' | 'intro' | 'checkin' | 'music' | 'claim' | 'gear'): Promise<void> {
  // 手機寬度「流程」在最下面那一列
  const low = consolePage.getByTestId('pane-flow');
  if ((tab as string) === 'flow' && await low.isVisible()) { await low.click(); await expect(low).toHaveAttribute('aria-current', 'true'); return; }
  // 手機一次只看一塊：分頁在「操作」那一塊裡（設備在最上面，一直都在）
  const mid = consolePage.getByTestId('pane-work');
  if (tab !== 'gear' && await mid.isVisible()) await mid.click();
  const button = consolePage.getByTestId(`work-${tab}`);
  const on = tab === 'gear' ? 'aria-pressed' : 'aria-selected';
  // 設備再按一次會關起來：已經開著就不按
  if (tab !== 'gear' || (await button.getAttribute(on)) !== 'true') await button.click();
  await expect(button).toHaveAttribute(on, 'true');
}

/** 在清單上點一個獎項（只換預覽），再按「投放大螢幕」換到大螢幕。 */
export async function openPrize(from: Page | Locator, name: string | RegExp): Promise<void> {
  const page = 'page' in from ? from.page() : from;
  await openTab(page, 'draw');
  const row = page.getByTestId('draw-prizes').getByRole('button', { name });
  await row.click();
  await expect(row).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('draw-next').click();
}

/** 播出預覽裡的獎項，再按 more 次右邊的大按鈕（開始、確定、揭曉）。先等右邊接手，才不會按到還沒退下來的那一顆。 */
export async function runRound(page: Page, more: number): Promise<void> {
  await page.getByTestId('draw-next').click();
  const big = page.locator('.air .next button.primary');
  await expect(big).toHaveText(/^開始/);
  for (let i = 0; i < more; i++) await big.click();
}

/** 先預覽、再播出沒有動作要做的畫面。 */
export async function putScene(page: Page, name: '歡迎牆' | '抽獎規則' | '得獎者總覽'): Promise<void> {
  if (name === '歡迎牆') { await openTab(page, 'checkin'); await page.getByTestId('welcome-put').click(); return; }
  await openTab(page, 'draw');
  await page.getByTestId(name === '抽獎規則' ? 'cue-rules' : 'cue-winners').click();
  await page.getByTestId('draw-next').click();
}

/** 打開播出區的圖片清單（平常收著）。 */
export async function openImages(page: Page): Promise<void> {
  const button = page.getByTestId('scene-images-open');
  if ((await button.getAttribute('aria-expanded')) !== 'true') await button.click();
}

/**
 * 這一塊畫面有沒有哪裡真的用這個顏色畫了一塊（底色）：自己、裡面每個元素，以及它們的 ::before、::after 都算。
 * 主題不同，主辦主色出現的地方不一樣（摸彩券是整片底、號外是色帶、轉播是斜切色塊），所以不指定是哪個元素。
 */
export async function paintsColor(el: Locator, hex: string): Promise<boolean> {
  const rgb = `rgb(${parseInt(hex.slice(1, 3), 16)}, ${parseInt(hex.slice(3, 5), 16)}, ${parseInt(hex.slice(5, 7), 16)})`;
  return el.evaluate((root, want) => {
    for (const node of [root, ...root.querySelectorAll('*')]) {
      for (const pseudo of [null, '::before', '::after']) {
        const s = getComputedStyle(node, pseudo);
        if (pseudo && (s.content === 'none' || s.content === 'normal')) continue;
        if (s.display === 'none' || s.visibility === 'hidden') continue;
        if (s.backgroundColor === want) return true;
        // 圓桌的桌布是 SVG 圖形，顏色在 fill
        if (!pseudo && node instanceof SVGGeometryElement && s.fill === want && node.getBoundingClientRect().width > 0) return true;
      }
    }
    return false;
  }, rgb);
}

export interface TextContrast { ratio: number; text: string; color: string; background: string }
/**
 * 這一塊裡每一段看得到的文字，和它實際的底色的對比；回傳最差的一組（AC-UXD-03 要 4.5 以上）。
 * 底色：從文字往上找第一個不透明的底色。底是別的東西畫的（例如轉播的斜切色塊是 ::before）時，
 * 那個元素用 data-backdrop 標出底色的變數名稱（例如 --brand）。
 */
/** big：放大字的選擇器（舞台立體場景的大標，標準是 3，見 core 的 popColor），換算成和 4.5 同一把尺。 */
export async function worstTextContrast(el: Locator, big = ''): Promise<TextContrast> {
  return el.evaluate((root, big) => {
    const parse = (c: string): [number, number, number, number] => {
      const m = /rgba?\(([^)]+)\)/.exec(c);
      if (!m) throw new Error(`看不懂的顏色：${c}`);
      const [r, g, b, a] = m[1]!.split(/[\s,/]+/).filter(Boolean).map(Number);
      return [r!, g!, b!, a ?? 1];
    };
    const lum = ([r, g, b]: number[]) => {
      const f = (v: number) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
      return 0.2126 * f(r!) + 0.7152 * f(g!) + 0.0722 * f(b!);
    };
    const hexToRgb = (h: string): [number, number, number, number] => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16), 1];
    const backdropOf = (start: Element): [number, number, number, number] => {
      for (let n: Element | null = start; n; n = n.parentElement) {
        const named = n.getAttribute('data-backdrop');
        if (named) {
          const v = getComputedStyle(n).getPropertyValue(named).trim();
          if (/^#[0-9a-f]{6}$/i.test(v)) return hexToRgb(v);
          throw new Error(`data-backdrop="${named}" 不是 #rrggbb：${v}`);
        }
        const bg = parse(getComputedStyle(n).backgroundColor);
        if (bg[3] >= 1) return bg;
        if (bg[3] > 0) throw new Error(`半透明的底色，算不出對比：${n.className}`);
      }
      return [255, 255, 255, 1];
    };
    let worst = { ratio: 21, text: '', color: '', background: '' };
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let t = walker.nextNode(); t; t = walker.nextNode()) {
      const text = (t.textContent ?? '').trim();
      const host = t.parentElement;
      if (!text || !host) continue;
      const s = getComputedStyle(host);
      if (s.visibility === 'hidden' || s.display === 'none' || host.getClientRects().length === 0) continue;
      const fg = parse(s.color);
      if (fg[3] < 1) throw new Error(`半透明的文字，算不出對比：${text.slice(0, 20)}`);
      for (let n: Element | null = host; n && n !== root.parentElement; n = n.parentElement) {
        if (Number(getComputedStyle(n).opacity) < 1) throw new Error(`用透明度淡掉的文字，算不出對比：${text.slice(0, 20)}`);
      }
      const bg = backdropOf(host);
      const a = lum(fg), b = lum(bg);
      const ratio = ((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)) * (big && host.closest(big) ? 1.5 : 1);
      const css = (c: number[]) => `rgb(${c[0]}, ${c[1]}, ${c[2]})`;
      if (ratio < worst.ratio) worst = { ratio, text: text.slice(0, 30), color: css(fg), background: css(bg) };
    }
    return worst;
  }, big);
}

/** 報到站的離線備援平常收在頂列的狀態鈕裡（盤點 #14）：點裡面的按鈕前先打開。已經打開就不動。 */
export async function openStationOffline(station: Page): Promise<void> {
  const toggle = station.getByTestId('station-offline-toggle');
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
}
