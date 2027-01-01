import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { TWO_PAGES } from '../packages/core/src/admin-place';
import { DEMO_ROSTER } from '../packages/core/src/demo';
import type { Page } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';
import react from '@vitejs/plugin-react';
import { isListed, TIERS } from '../packages/core/src/pricing';

// 假的伺服器：讓後台活動頁不用後端就能操作（量版面、數點擊、拍截圖用）。
// 資料的真正行為由 t04～t18 對著真的伺服器測，這裡只求每一頁都走得到、數字跟著變。

export const FAKE_ADMIN_EVENT = '11111111-2222-4333-8444-555555555555';
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');

export async function serveAdmin(): Promise<{ server: ViteDevServer; base: string }> {
  const server = await createServer({
    configFile: false, root: resolve('apps/web'), base: '/app/', publicDir: resolve('apps/api/public'), plugins: [react()], logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, strictPort: false },
  });
  await server.listen();
  const address = server.httpServer!.address();
  if (!address || typeof address === 'string') throw new Error('後台的伺服器沒有開起來');
  return { server, base: `http://127.0.0.1:${address.port}` };
}

export interface FakeAdminOptions {
  /** 設定和控場在同一頁（預設的做法）；沒寫就是舊的兩頁 */ onePage?: boolean;
  /** 登入的是成員，而且不能改設定 */ member?: boolean;
  /** 自動開放報到的時間 */ opensAt?: string;
  name?: string; status?: string; people?: number; prizes?: number; intros?: number; questions?: number; stations?: number; self?: 'off' | 'static'; rehearsed?: boolean; clone?: boolean; open?: number;
  /** 列表上另外有幾場（一半辦完了） */
  others?: number;
  /** 一場活動都沒有 */
  empty?: boolean;
  rehearsing?: boolean;
  /** 系統放的示範活動；broken：它的進度讀不到 */ demo?: true | 'broken';
  /** 示範活動已報到幾位（測試中途可以改） */ arrived?: number;
  /** 每個獎項已經勾好的身分條件 */
  only?: string[];
  /** 還沒登入 */
  signedOut?: boolean;
  /** 平台管理員，而且在兩個組織裡：頂列與組織那一列東西最多的樣子 */
  staff?: boolean;
  /** 有一個還沒回覆的邀請 */
  invited?: boolean;
  /** 塞滿長文字 */
  long?: boolean;
  /** 名單上的桌次與人數、已經排好的座位圖 */
  tables?: { t: string; n: number }[]; seats?: unknown;
  /** 個資已經刪除 */
  purged?: boolean;
  /** 報到設定晚多久才讀到（毫秒） */
  slowEligible?: number;
  slowReconcile?: number;
  /** 揭曉過幾位得獎者（每三位一位已領、每五位一位作廢） */
  winners?: number;
  /** 主控的電腦連著沒有（正在彩排時是彩排控台的） */
  /** 下一次存流程時，別人剛改過 */ flowTaken?: boolean; console?: 'off' | 'on' | 'away' | 'unknown'; /** 彩排時正式的那一台；沒寫就和 console 一樣 */ realConsole?: 'off' | 'on';
  /** 已經上傳背景圖 */
  bg?: string;
  /** 歡迎牆與座位圖已經設好 */
  seatmap?: string;
  /** 頁首讀到的狀態比伺服器舊（定時開放剛發生）：第一次讀到的 */
  staleStatus?: string;
  /** 顧場：幾台（ok 都連著；bad 有斷線、沒回應、錯誤；down 問不到房間） */
  watch?: 'ok' | 'bad' | 'down';
  /** 下單區讀得到：true 只開放 300 人以內，'large' 全部開放 */
  order?: boolean | 'large';
}

export async function fakeAdmin(page: Page, o: FakeAdminOptions = {}): Promise<{ asked: string[] }> {
  // 測的是舊的兩頁做法（第一場辦完前都留著）；一頁式的寫 onePage
  if (!o.onePage) await page.addInitScript((k) => localStorage.setItem(k, '1'), TWO_PAGES);
  /** 要過哪些資料（測「沒去過的頁不載入」） */
  const asked: string[] = [];
  const people = o.people ?? 0;
  /** 從名單刪掉的人；a1 當作已經報到過，刪不掉 */
  const removed = new Set<string>();
  const LONG = '歐陽國際整合行銷活動策劃股份有限公司';
  const name = o.name ?? '2027 春酒晚會';
  const date = new Date(Date.now() + 8 * 3600_000 + 30 * 86_400_000).toISOString().slice(0, 10);
  const stations = Array.from({ length: o.stations ?? 0 }, (_, i) => ({ id: `s${i}`, label: o.long ? `${LONG}一樓東側 ${i + 1}` : `入口 ${i + 1}`, createdAt: new Date().toISOString(), revokedAt: null, locked: false, stations: [] }));
  const prizes = Array.from({ length: o.prizes ?? 0 }, (_, i) => ({
    id: `p${i}`, name: o.long ? `第 ${i + 1} 獎：雙人來回機票與五星級飯店住宿券（含稅），另加贈全家福攝影禮券一張` : `第 ${i + 1} 獎`, quantity: 3, perDraw: 1, provider: o.long ? LONG : null, value: 12000, type: null, basis: null,
    animation: 'slot', rules: { requireEligible: true, categories: o.only ?? [], departments: [], tags: [], hiredOnOrBefore: null, requireCheckedIn: true, excludeWinners: true }, image: null, drawn: 0, rounds: 0, eligible: people, version: 1, kind: 'normal', autoReveal: null,
  }));
  const quizzes = o.questions ? [{ id: 'z1', name: o.long ? `${LONG}小學堂` : '公司小學堂', version: 1, questions: Array.from({ length: o.questions }, (_, i) => ({ id: `q${i}`, kind: 'single', text: `第 ${i + 1} 題：公司成立至今幾年？`, options: ['十年', '十五年'], answer: 0, limit: 20, points: 'standard', image: null })) }] : [];
  const look = { theme: 'roundtable', primary: '#d9232e', onPrimary: '#ffffff', custom: false, trial: true, rehearsal: !!o.clone, shade: 60, logo: null, bg: o.bg ?? null, bgSmall: null, bgs: {} as Record<string, string>, font: null as string | null, fontHash: null as string | null, fontName: null as string | null, seatmap: o.seatmap ?? null, texts: {}, layout: {}, rules: null, claim: null, winner: { show: 'name_dept', mask: false } };
  let fontFile: Buffer | null = null;
  const status = o.status ?? 'draft';
  const event = { id: FAKE_ADMIN_EVENT, code: 'ABCD2345', name, event_date: date, starts_at: null, status, demo: !!o.demo, trial: true, shard_count: null, rehearsal_of: o.clone ? '99999999-2222-4333-8444-555555555555' : null, trial_delete_at: null };
  const others = Array.from({ length: o.others ?? 0 }, (_, i) => ({
    ...event, id: `22222222-2222-4333-8444-${String(i).padStart(12, '0')}`, name: i % 3 ? `第 ${i + 1} 場 部門聚餐` : `${LONG}二〇二七年度春酒晚會暨年度表揚大會`, status: i % 2 ? 'ended' : 'draft',
    event_date: new Date(Date.now() + 8 * 3600_000 + (i % 2 ? -7 * i : 5 + 9 * i) * 86_400_000).toISOString().slice(0, 10), trial_delete_at: i === 0 ? new Date(Date.now() + 3 * 86_400_000).toISOString() : null,
  }));
  const issue = (i: number) => ({ id: `r${i}`, kind: 'walkin_dup', status: 'open', at: new Date().toISOString(), decidedAt: null, device: 'abcd1234', seq: i, affected: 0, claimed: 0, detail: {}, cancels: null, winner: null, draw: null, people: [] });
  let partyOn = false;
  let tasks = { id: '77777777-2222-4333-8444-555555555555', game: 'supply', version: 1, questions: ['一支口紅', o.long ? '三樣有公司 Logo 的東西（不能是識別證）' : '三樣有公司 Logo 的東西', '兩副眼鏡'].map((text, i) => ({ id: `t${i}`, kind: 'task', text, options: [], answer: 0, limit: 60, points: 'standard', image: null })) };
  let music = { mode: 'auto', spots: {} as Record<string, string> };
  let flow: unknown[] | null = null;
  let seats = (o.seats ?? null) as object | null;
  const answers: Record<string, () => unknown> = {
    '': () => ({
      event, usage: { trial: true, limit: 20, roster: people - removed.size, total: people - removed.size }, lastImport: null, search: '', look, rehearsal: o.rehearsing ? '99999999-2222-4333-8444-555555555555' : null,
      attendees: Array.from({ length: Math.min(people, 200) }, (_, i) => ({ id: `a${i}`, name: o.long ? `歐陽菲菲菲菲・Alexandria Montgomery ${i}` : `林小明 ${i}`, employeeNo: `E${i}`, department: o.long ? '亞太區企業客戶暨策略夥伴發展事業群' : '業務部', table: `${i % 20}`, category: 'employee', source: 'import', hasVerifyCode: false, link: `https://example.test/a/ABCD2345#t=${i}` })),
    }),
    '/ready': () => ({
      status, roster: people, opensAt: o.opensAt ?? null, unseated: 0, checkin: { checkedIn: status === 'draft' ? 0 : Math.round(people * 0.8), total: people }, prizes: prizes.length, questions: o.questions ?? 0, stations: stations.length, selfCheckin: o.self ?? 'static', rehearsing: !!o.rehearsing, rehearsed: !!o.rehearsed, console: o.realConsole ?? o.console ?? 'off', rehearsalConsole: o.rehearsing ? o.console ?? 'off' : null, purged: !!o.purged, reconcile: o.open ?? 0,
    }),
    '/checkin': () => ({ status, opensAt: o.opensAt ?? null, openedAt: null, walkInLottery: false, counts: { checkedIn: 0, total: people }, links: stations, code: 'ABCD2345', selfCheckin: o.self ?? 'static', welcomeNames: 'off' }),
    '/prizes': () => ({ pending: false, departments: ['業務部'], tags: [], prizes }),
    '/quizzes': () => ({ quizzes }),
    '/seats/print': () => ({ eventName: o.long ? '亞太區企業客戶暨策略夥伴發展事業群 2027 年度春酒聯歡晚會' : '2027 春酒晚會', map: seats, image: null, people: Array.from({ length: people }, (_, i) => ({ name: o.long && i % 5 === 0 ? `歐陽菲菲菲菲・Alexandria Montgomery ${i}` : `${'王林陳張李黃吳劉'[i % 8]}小明`, department: i % 3 ? (o.long ? '亞太區企業客戶暨策略夥伴發展事業群' : '業務部') : null, table: i % 11 ? String((i % 50) + 1) : null, seat: i % 2 ? String((i % 10) + 1) : null })) }),
    '/seats': () => ({ map: seats, locked: !!o.clone, labels: o.tables ?? [] }),
    '/quiz-games': () => ({ games: [] }),
    '/stage-images': () => ({ images: [] }),
    '/intros': () => ({ intros: Array.from({ length: o.intros ?? 0 }, (_, i) => ({
      id: `44444444-2222-4333-8444-${String(i).padStart(12, '0')}`, kind: (['host', 'show', 'guest'] as const)[i % 3], name: o.long ? `Alexandria Montgomery-Wellington 歐陽菲 ${i}` : ['王小明', '勁舞社', '林美華'][i % 3],
      title: o.long ? '亞太區企業客戶暨策略夥伴發展事業群總經理暨全球永續發展推動委員會主委' : ['', '開場熱舞', '總經理'][i % 3], line: '', photo: null,
    })) }),
    '/party': () => ({ on: partyOn, locked: false, banks: partyOn ? [tasks] : [] }),
    '/music': () => ({ ...(answers['/intros']!() as object), music }),
    '/flow': () => { const list = (answers['/intros']!() as { intros: { id: string; name: string }[] }).intros; return { items: flow, intros: list, prizes: prizes.map((p) => ({ id: p.id, name: p.name, quantity: p.quantity })), quizzes: quizzes.map((z) => ({ id: z.id, name: z.name, count: z.questions.length })), images: [] }; },
    '/winners': () => ({ rows: Array.from({ length: o.winners ?? 0 }, (_, i) => {
      const state = i % 5 === 4 ? 'void' : i % 3 === 0 ? 'claimed' : 'won';
      return { id: `w${i}`, prize: o.long ? `第 ${i + 1} 獎：雙人來回機票與五星級飯店住宿券（含稅）` : `第 ${i + 1} 獎`, round: 1, method: '抽獎', name: o.long ? `Alexandria Montgomery-Featherstonehaugh ${i}` : `林小明 ${i}`, employeeNo: `E${i}`, department: o.long ? '亞太區企業客戶暨策略夥伴發展事業群' : '業務部', state, status: { void: '已作廢', claimed: '已領取', won: '未領取' }[state], claimedAt: state === 'claimed' ? new Date().toISOString() : null, station: null };
    }) }),
    '/reconcile': () => ({ items: Array.from({ length: o.open ?? 0 }, (_, i) => issue(i)) }),
    ...(o.order ? { '/order': () => ({
      trial: true, status, rehearsal: false, limit: null, usableUntil: null, roster: people, orgDiscount: 'none', orders: [],
      tiers: TIERS.map((t) => { const open = isListed(t) || o.order === 'large'; return { ...t, open, price: open ? t.price : null }; }), transfer: { placeholder: true, bank: '範例銀行', bankCode: '000', account: '0', name: '範例戶名' },
    }) } : {}),
    '/watch': () => {
      // 同一個「現在」：分開取的話差幾毫秒，「6 分鐘」就會變成 5 分鐘
      const t = Date.now();
      const ago = (min: number) => new Date(t - min * 60_000).toISOString();
      const bad = o.watch === 'bad';
      const down = o.watch === 'down';
      const oops = (n: number) => Array.from({ length: n }, (_, i) => ({ name: i ? 'RangeError' : 'TypeError', place: `index-DkPq81xZ.js:${i + 1}:${10_000 + i}`, count: 3 + i, at: ago(4 + i) }));
      const mail = o.long ? 'alexandria.montgomery-fitzgerald@international-events.example.test' : 'host@example.test';
      const base = { name: null, where: mail, os: 'Windows', holder: false, paired: false, errors: [], seenAt: ago(0) };
      return {
        now: ago(0), status, room: !down, offline: false,
        devices: !o.watch ? [] : [
          ...(down ? [] : [
            ...(bad ? [{ ...base, id: 'stage:p', kind: 'stage', where: null, paired: true, state: 'dropped', seenAt: ago(3) }] : []),
            ...(bad ? [{ ...base, id: 'station:x', kind: 'station', name: o.long ? '一樓東側大門入口左邊第二張桌子的平板電腦' : '門口 A', where: o.long ? `${LONG}一樓東側` : '入口 1', os: null, state: 'quiet', seenAt: ago(6), errors: oops(2) }] : []),
            { ...base, id: 'console:a', kind: 'console', holder: true, state: 'online', errors: bad ? oops(1) : [] },
            ...(bad ? [] : [{ ...base, id: 'stage:a', kind: 'stage', state: 'online' }]),
          ]),
          ...Array.from({ length: o.stations ?? 2 }, (_, i) => ({ ...base, id: `station:${i}`, kind: 'station', name: `報到站 ${i + 1}`, where: `入口 ${i + 1}`, os: null, state: 'online' })),
          ...(bad ? [{ ...base, id: 'console:b', kind: 'console', os: 'Mac', state: 'closed', seenAt: ago(70) }] : []),
        ],
        others: bad ? [{ ...oops(1)[0]!, kind: 'stage' }] : [],
        server: bad ? [{ path: '/api/live/:eventId/draw/start', name: 'DatabaseError', code: '57014', message: '查詢逾時', count: 2, at: ago(9) }] : [],
      };
    },
    '/roster/chars': () => ({ chars: '林小明' }),
  };
  if (!o.signedOut) await page.addInitScript(({ session }) => { localStorage.setItem('sb-127-auth-token', JSON.stringify(session)); }, {
    session: { access_token: `${b64({ alg: 'none' })}.${b64({ sub: 'u1', exp: 4102444800 })}.x`, refresh_token: 'r', token_type: 'bearer', expires_in: 999999, expires_at: 4102444800, user: { id: 'u1', aud: 'authenticated', email: 'host@example.test', app_metadata: {}, user_metadata: {}, created_at: '' } },
  });
  // 音樂檔在正式網站的根目錄，樣張伺服器沒有放在那裡：直接給檔案
  await page.route(/^https?:\/\/[^/]+\/music\/[a-z0-9-]+\.m4a$/, (route) => route.fulfill({ path: resolve('apps/api/public/music', new URL(route.request().url()).pathname.slice(7)), contentType: 'audio/mp4' }));
  let staged = 0;
  let round = 0;
  await page.route((url) => url.pathname.startsWith('/api/'), async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const json = (v: unknown, code = 200) => route.fulfill({ status: code, contentType: 'application/json', body: JSON.stringify(v) });
    if (path === '/api/config') return json({ supabaseUrl: 'http://127.0.0.1:54321', supabasePublishableKey: 'k' });
    if (path === '/api/me') { const org = { id: 'o1', name: o.long ? LONG : '測試公司', role: o.member ? 'member' : 'owner', rights: { edit: !o.member, live: true, undo: !o.member } }; return json({ org, orgs: o.staff ? [org, { id: 'o2', name: '第二家公司', role: 'admin' }] : [org], platformAdmin: !!o.staff, invites: o.invited ? [{ id: 'i1', orgName: '另一家公司', expiresAt: '2099-01-01T00:00:00Z' }] : [] }); }
    if (path === '/api/events') return json({ events: o.empty ? [] : [event, ...others].sort((a, b) => b.event_date.localeCompare(a.event_date)) });
    if (path === '/api/events/demo' && route.request().method() === 'POST') return json({ event: { id: FAKE_ADMIN_EVENT } }, 201);
    const at = path.startsWith(`/api/events/${FAKE_ADMIN_EVENT}`) ? path.slice(`/api/events/${FAKE_ADMIN_EVENT}`.length) : null;
    if (at !== null) asked.push(at + url.search);
    if (at === '/reconcile' && o.slowReconcile) await new Promise((r) => setTimeout(r, o.slowReconcile));
    if (at === '') { const first = !asked.slice(0, -1).some((x) => x === '' || x === '?roster=0'); const v = answers['']!() as { event: object; attendees: unknown[] }; return json({ ...v, event: { ...v.event, status: first && o.staleStatus ? o.staleStatus : status }, listed: url.search === '', attendees: url.search === '' ? (v.attendees as { id: string }[]).filter((x) => !removed.has(x.id)) : [] }); }
    if (at?.startsWith('/attendees/') && route.request().method() === 'DELETE') {
      const who = at.slice('/attendees/'.length);
      if (who === 'a1') return json({ error: '他已經報到過了，不能從名單刪除，請保留這一位。', code: 'checked_in' }, 409);
      removed.add(who);
      return json({ ok: true });
    }
    // 符合人數：勾越多條件越少（只求看得到數字跟著變）
    if (at === '/prizes/eligible' && o.slowEligible) await new Promise((r) => setTimeout(r, o.slowEligible));
    if (at === '/prizes/eligible') { const { rules } = route.request().postDataJSON() as { rules: { categories: string[]; departments: string[] } }; return json({ pending: false, eligible: rules.categories.length + rules.departments.length > 0 ? 2 : people }); }
    // 名單上傳後，伺服器說第 6 個人和名單上原有的人分不出來
    if (at === '/imports') { staged = (route.request().postDataJSON() as { rows: number }).rows; return json({ batch: 'b1' }); }
    if (at?.startsWith('/imports/b1')) {
      if (!at.endsWith('/preview')) return json({ ok: true });
      return json({ preview: { rosterVersion: 1, staged, expected: staged, duplicates: [], codeClashes: [{ rows: [6], kept: 1, removable: 0 }], added: staged, updated: 0, unchanged: 0, removable: 0, removableSample: [], kept: 0,
        ask: [], askTotal: 0, trial: false, limit: 500, totalLimit: 550, currentTotal: people, walkIns: 0 } });
    }
    if (at === '/demo') {
      if (o.demo === 'broken') return json({ error: '現在連不上，請再試一次。' }, 503);
      const here = o.arrived ?? 12;
      return json({ rehearsal: o.rehearsing ? { id: '99999999-2222-4333-8444-555555555555', code: round ? `TEST234${round + 5}` : 'TEST2345', checkedIn: here, total: people, missing: DEMO_ROSTER.slice(here).map((p) => ({ employeeNo: p.employeeNo, name: p.name })) } : null });
    }
    if (at === '/demo/restart') { o.rehearsing = true; o.arrived = 12; round += 1; return json({ rehearsal: '99999999-2222-4333-8444-555555555555', cleared: true }, 201); }
    if (at === '/rehearsal' && route.request().method() === 'DELETE') { o.rehearsing = false; return json({ cleared: true }); }
    if (at === '/seats' && route.request().method() === 'PUT') {
      const b = route.request().postDataJSON() as { map: object | null; was: object | null };
      if (JSON.stringify(b.was) !== JSON.stringify(seats)) return json({ error: '座位圖剛剛被別人改過，這次沒有存。請重新整理，看過最新的座位圖再改。', code: 'seats_changed' }, 409);
      seats = b.map; return json(answers['/seats']!());
    }
    if (at === '/flow' && route.request().method() === 'PUT') {
      const b = route.request().postDataJSON() as { items: unknown[]; was: unknown };
      if (o.flowTaken) { o.flowTaken = false; flow = [{ id: 'welcome', k: 'welcome' }]; return json({ error: '流程或節目剛剛被別人改過，這次沒有存。請重新整理，看過最新的流程再改。', code: 'flow_changed' }, 409); }
      flow = b.items; return json(answers['/flow']!());
    }
    if (at === '/prizes/order') { const { ids } = route.request().postDataJSON() as { ids: string[] }; prizes.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id)); return json(answers['/prizes']!()); }
    const own = /^\/backgrounds\/(\w+)$/.exec(at)?.[1], gone = /^\/assets\/bg_(\w+)$/.exec(at)?.[1];
    if (own) { const f = route.request().postDataBuffer()!; look.bgs = { ...look.bgs, [own]: `data:image/jpeg;base64,${f.toString('base64')}` }; return json({ look }); }
    if (gone) { const { [gone]: _, ...rest } = look.bgs; look.bgs = rest; return json({ look }); }
    if (at === '/assets/bg') { look.bg = null; return json({ look }); }
    if (at === '/font' && route.request().method() === 'PUT') {
      const head = route.request().headers();
      if (head['x-font-licensed'] !== 'yes') return json({ error: '沒有確認授權' }, 400);
      fontFile = route.request().postDataBuffer()!;
      Object.assign(look, { font: 'own', fontHash: createHash('sha256').update(fontFile).digest('hex').slice(0, 16), fontName: decodeURIComponent(head['x-font-name']!) });
      return json({ look });
    }
    if (at === '/font') { Object.assign(look, { font: look.font === 'own' ? null : look.font, fontHash: null, fontName: null }); return json({ look }); }
    if (at?.startsWith('/font/')) return at === `/font/${look.fontHash}` ? route.fulfill({ contentType: 'font/woff2', body: fontFile! }) : json({ error: '找不到' }, 404);
    if (at === '/look' && route.request().method() === 'PUT') { Object.assign(look, route.request().postDataJSON()); return json({ look }); }
    if (at === '/party' && route.request().method() === 'PUT') { partyOn = (route.request().postDataJSON() as { on: boolean }).on; return route.fulfill({ json: { on: partyOn, locked: false, banks: partyOn ? [tasks] : [] } }); }
    if (at === `/quizzes/${tasks.id}/questions`) { tasks = { ...tasks, version: tasks.version + 1, questions: (route.request().postDataJSON() as { questions: typeof tasks.questions }).questions.map((q, i) => ({ ...q, id: q.id ?? `n${i}` })) }; return json({ quizzes }); }
    if (at === '/music' && route.request().method() === 'PUT') { const b = route.request().postDataJSON() as { mode?: string; spot?: string; track?: string }; music = b.mode ? { ...music, mode: b.mode } : b.spot ? { ...music, spots: { ...music.spots, [b.spot]: b.track! } } : music; return json(answers['/music']!()); }
    const answer = at !== null && route.request().method() === 'GET' ? answers[at] : undefined;
    return answer ? json(answer()) : json({ error: '樣張沒有這個功能。' }, 503);
  });
  return { asked };
}
