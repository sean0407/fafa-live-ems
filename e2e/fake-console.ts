import { resolve } from 'node:path';
import type { Page } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';
import react from '@vitejs/plugin-react';
import { buildLook, publicLook } from '@fafa/core/color';
import { applyTeamCommand, newTeamFlow, teamTotals, type TeamCommand, type TeamFlow } from '@fafa/core/team-quiz';

// 假的伺服器：讓控台不用後端就能操作（量版面、數點擊、拍截圖用）。
// 抽獎與連線的真正行為由 t08、t09、t12～t16 對著真的伺服器測，這裡只求每個畫面都走得到。

/** 抖抖樂各桌的成績（照名次） */
export const RACE: [string, number, number][] = [['第 12 桌', 1284, 1], ['主桌', 1190, 2], ['第 3 桌', 1190, 2], ['業務一部資深同仁桌', 980, 4], ['第 7 桌', 871, 5], ['第 20 桌', 640, 6], ['第 1 桌', 512, 7], ['第 2 桌', 333, 8], ['第 9 桌', 120, 9], ['第 10 桌', 0, 10]];

/** 賓果依序開出的號碼 */
export const CALLED = [42, 7, 75, 13, 28, 61, 1, 33, 50, 19, 66, 24, 45, 9, 70, 31, 58, 2, 16, 39];

export const FAKE_EVENT = '11111111-2222-4333-8444-555555555555';
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');

/** 全螢幕圖片的代號（格式和真的一樣） */
export const fakeRef = (i: number) => `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}-${i.toString(16).padStart(16, '0')}`;

/** 出場頁的編號 */
export const fakeIntro = (i: number) => `00000000-0000-4000-9000-${i.toString(16).padStart(12, '0')}`;

export async function serveConsole(): Promise<{ server: ViteDevServer; base: string }> {
  const server = await createServer({
    configFile: false, root: resolve('apps/live'), base: '/live/', publicDir: resolve('apps/api/public'), plugins: [react()], logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, strictPort: false },
  });
  await server.listen();
  const address = server.httpServer!.address();
  if (!address || typeof address === 'string') throw new Error('控台頁的伺服器沒有開起來');
  return { server, base: `http://127.0.0.1:${address.port}` };
}

export interface FakeQuestion { id: string; kind: string; text: string; options: string[]; answer: number; limit: number; points: string; image: string | null }
const QUIZ = '44444444-4444-4444-8444-444444444444';
interface FakePrize { id: string; name: string; kind: string; animation: string; image: null; provider: null; quantity: number; left: number; perDraw: number; rounds: number; next: number; version: number; vacant: number; autoReveal: number | null }
export interface FakeOptions {
  /** 已經有的正式紀錄；沒寫是一筆都沒有 */ counts?: object; /** 讀不到數字 */ countsFail?: boolean; /** 沒有「退回並清除」的權限 */ noUndo?: boolean; /** 第一次按退回時數字剛好變了 */ countsMoved?: object; /** 清掉的紀錄（擁有者才有） */ cleared?: { rounds: object[]; late: object[] };
  /** 活動的狀態；沒寫是已經開始 */ status?: 'draft' | 'checkin' | 'ended' | 'readonly'; /** 按結束時伺服器怎麼拒絕 */ endError?: { error: string; code: string }; /** 還有幾筆要對帳 */ reconcile?: number; /** 正式開始前的檢查：改這幾個數字 */ ready?: object; /** 按正式開始時伺服器怎麼回；沒寫是成功 */ startError?: { status: number; code: string; error: string };
  /** 排好、開給賓客看的座位圖 */ seats?: unknown; /** 打開了團康遊戲 */ party?: boolean; /** 剛結束的那一場有幾位贏家 */ won?: number; /** 第一次頒獎時名單剛好變了 */ wonChanged?: boolean; /** 前幾次讀的時候還沒存好 */ wonSlow?: number; /** 第一次頒獎：頒了，但回應沒收到 */ wonLost?: boolean; /** 名單上的桌次 */ tables?: string[]; /** 照片牆上已經有幾張 */ photos?: number; photoSetup?: object;
  /** 這是彩排的分身：原本活動的 id */
  /** 後台排好的節目流程；null 是還沒排過（照常見順序走）。沒寫是空的流程：只測單一環節，預覽不會自己換成別的環節 */ flow?: { id: string; k: string; ref?: string }[] | null; rehearsal?: string; /** 離線資料包裡的題庫 */ quizzes?: unknown[]; /** 還是舊版的房間：不認得音樂的訊息 */ oldRoom?: boolean; /** 背景音樂的設定 */ music?: unknown; /** 主視覺帶立體場景（和真的伺服器給的一樣） */ solid?: boolean; /** 房間要舞台回報現在在放什麼 */ report?: boolean; /** 還沒有人開場（舞台收到的） */ idle?: boolean; /** 連上時已經連著的舞台回報過的畫面 */ stages?: unknown[]; /** 每個獎項開始後幾秒自動揭曉 */ autoReveal?: number; theme?: string; prizes?: string[]; perDraw?: number; quantity?: number; eventName?: string; people?: number; person?: (i: number) => { n: string; d: string }; holder?: 'me' | 'other' | 'none'; images?: number; /** 幾頁出場 */ intros?: number; /** 出場頁的文字用最長的 */ long?: boolean; /** 揭曉成功，但舞台沒收到（房間沒有通知） */ /** 獎項設了幾秒後自動揭曉 */ autoReveal?: number; stageLost?: boolean }

/** 假照片：每張顏色不同，中間有兩個人 */
export const photoRows = (n: number, from = 0) => Array.from({ length: n }, (_, k) => { const i = from + k; return { id: `99999999-0000-4000-8000-${String(i).padStart(12, '0')}`, hash: i.toString(16).padStart(16, '0'), wait: false, who: `22222222-0000-4000-8000-${String(i % 40).padStart(12, '0')}`, name: i % 7 ? '林志強' : '亞歷山卓拉小熊維尼', table: String(1 + (i % 30)) }; });
export const fakePhoto = (path: string) => { const n = parseInt(path.slice(-6), 16), h = (n * 47) % 360, wide = n % 3 === 0; return `<svg xmlns="http://www.w3.org/2000/svg" width="${wide ? 640 : 480}" height="${wide ? 480 : 640}" viewBox="0 0 100 100" preserveAspectRatio="xMidYMid slice"><rect x="-50" y="-50" width="200" height="200" fill="hsl(${h} 55% 62%)"/><circle cx="36" cy="44" r="13" fill="#f1cfae"/><circle cx="66" cy="42" r="13" fill="#d9a67e"/><path d="M14 100c0-30 44-30 44 0zM44 100c0-32 46-32 46 0z" fill="hsl(${(h + 150) % 360} 45% 35%)"/></svg>`; };

/** 回傳的 welcome：房間再打一次招呼（連線中換憑證時就會這樣） */
/** 彩排的分身；重新彩排後的那一場 */
export const FAKE_TWIN = '99999999-2222-4333-8444-555555555555';
export const FAKE_NEXT = '88888888-2222-4333-8444-555555555555';
export async function fakeConsole(page: Page, o: FakeOptions = {}): Promise<{ welcome: () => void; drop: () => void; back: () => void; say: (m: unknown) => void; heard: string[]; lastMusic: () => unknown; /** 每次存出場頁送了哪些欄位 */ introForms: string[][]; shown: unknown[]; look: { theme: string }; room: { scene: () => string; runs: string[]; oldRun: boolean; skipped: boolean; namesRead: number; searches: number; checkinReads: number; looks: number; lookFails: number; rules: string[] | null; bank: FakeQuestion[]; saves: string[]; saveError: { status: number; error: string; code: string } | null; showQuiz: (phase: string, idx?: number) => void; deaf: boolean; refuse: string | null; set: (s: string) => void; retake: () => void } }> {
  const people = o.people ?? 286;
  const person = o.person ?? ((i: number) => ({ n: `${'王林陳張李黃吳劉'[i % 8]}${['小明', '志強', '美玲', '雅婷', '家豪', '淑芬', '俊傑'][i % 7]}`, d: ['業務部', '研發一處', '財務部'][i % 3]! }));
  const name = o.eventName ?? '2027 春酒晚會';
  const quantity = o.quantity ?? 1;
  const prizes: FakePrize[] = (o.prizes ?? ['三獎 氣炸鍋', '二獎 雙人來回機票', '頭獎 旅遊券']).map((n, i) => ({ id: `p${i}`, name: n, kind: 'normal', animation: 'slot', image: null, provider: null, quantity, left: quantity, perDraw: Math.min(o.perDraw ?? 1, quantity), rounds: 0, next: Math.min(o.perDraw ?? 1, quantity), version: 1, vacant: 0, autoReveal: null }));
  let scene = 'standby';
  let image: string | undefined;
  let music: unknown = { on: true, vol: 70, picks: {} };
  let seq = 0;
  let draw: Record<string, unknown> | null = null;
  let quiz: Record<string, unknown> | null = null;
  const photo = { setup: { shape: 'heart', words: '', per: 5, review: false, open: (o.photos ?? 0) > 0, ...o.photoSetup }, rows: photoRows(o.photos ?? 0), blocked: [] as string[] };
  const sendPhotos = () => { const on = photo.rows.filter((r) => !photo.blocked.includes(r.who)); send({ t: 'photos', v: { ...photo.setup, wait: on.filter((r) => r.wait).length, list: on.filter((r) => !r.wait).map((r) => [r.id, r.hash]) } }); };
  let party: Record<string, unknown> | null = null, partyKind = 'rps', partyOpts: { keep: number; tie: boolean; range: number; lines?: number } = { keep: 1, tie: false, range: 0 };
  /** 不用手機的遊戲（支援前線）：真的用同一套計分流程 */
  const TASKS = o.long ? ['三樣有公司 Logo 的東西（不能是識別證）', 'Alexandria 名片五張不同的', '兩副眼鏡'] : ['一支口紅', '三樣有公司 Logo 的東西', '兩副眼鏡'];
  const TABLES = o.tables ?? Array.from({ length: 24 }, (_, i) => `${i + 1}`);
  const TASK_BANK = '55555555-6666-4555-8555-000000000000';
  let flow: TeamFlow | null = null;
  const showTeam = (f: TeamFlow) => {
    flow = f;
    const text = TASKS[f.idx], gained = f.points[f.idx];
    const v = { game: 'g1', kind: 'supply', name: '支援前線', total: f.total, step: f.step, phase: f.phase, idx: f.idx, teams: f.teams, totals: teamTotals(f), ...(f.at ? { at: f.at } : {}),
      ...(text && (f.phase === 'question' || f.phase === 'scores') ? { q: { kind: 'task', text, options: [], image: null, limit: 60, points: 'standard' } } : {}), ...(f.phase === 'scores' && gained ? { gained, correct: f.correct[f.idx] ?? [] } : {}) };
    send({ t: 'team', v });
    return v;
  };
  const showParty = (patch: Record<string, unknown>) => {
    const keepAt = ['open', 'closed'].includes(patch.phase as string);
    party = { game: 'p1', kind: partyKind, ...(partyKind === 'bingo' ? { lines: partyOpts.lines, called: party?.called ?? [], won: party?.won ?? 0, near: party?.near ?? 0 } : {}), n: partyKind === 'shake' ? 0 : partyKind === 'rps' ? 3 : partyOpts.range || 8, keep: partyOpts.keep, tie: partyOpts.tie, round: 0, no: 0, left: party?.left ?? null, ...(party ? { no: party.no, round: party.round } : {}), ...(keepAt ? { at: party?.at, end: party?.end } : {}), ...patch };
    send({ t: 'party', v: party });
  };
  let step = 0;
  let epoch = o.holder === 'none' ? 0 : 1;
  let holder = o.holder ?? 'me';
  let status = o.status ?? 'checkin';
  /** 房間手上的抽獎畫面：只有送得到房間的才算 */
  let roomDraw: unknown = null;
  let offline: { since: string; source: string } | null = null;
  let send: (m: unknown) => void = () => undefined;
  const cast = (p: FakePrize) => ({ id: p.id, name: p.name, animation: p.animation, image: null, quantity: p.quantity, left: p.left, kind: p.kind, provider: null });
  const recent = Array.from({ length: 6 }, (_, i) => person(i).n.replace(/^(.).(.*)$/, '$1○$2'));
  // 和真的房間一樣：記下播出當時的那一頁，救場收起來回到同一版
  let aired: unknown;
  const toScene = (s: string, i?: string) => {
    if (s === 'intro') { if (scene !== 'hold' || (aired as { id: string } | undefined)?.id !== i) aired = structuredClone(intros.find((x) => x.id === i)); } else if (s !== 'hold') aired = undefined;
    scene = s; image = i; send({ t: 'scene', s, ...(i ? { i } : {}), ...(aired ? { a: aired } : {}) });
  };
  /** 題庫，和進行中那一場抄下來的題目 */
  const bank: FakeQuestion[] = Array.from({ length: 5 }, (_, i) => ({ id: `55555555-5555-4555-8555-00000000000${i}`, kind: 'single', text: o.long ? `第${i + 1}題 ${'請問公司在亞太區的第一個辦公室位於哪一座城市'.repeat(3)} Alexandria-Montgomery-Wellington` : `第${'一二三四五'[i]}題的題目`, options: ['十年', '十五年', '二十年', '五年'], answer: 1, limit: 20, points: 'standard', image: null }));
  let asked: FakeQuestion[] = [];
  /** 控台存了什麼（順序、題目） */
  const saves: string[] = [];
  let version = 1;
  let rev = 1;
  const Q = { kind: 'single', text: '公司成立至今幾年？', options: ['十年', '十五年', '二十年', '五年'], limit: 20, points: 'standard', image: null };
  const board = Array.from({ length: 5 }, (_, i) => ({ r: i + 1, n: person(i).n, s: 9800 - i * 420 }));
  const fixedNow = () => (!quiz || quiz.phase === 'podium' || quiz.phase === 'ended' ? null : (quiz.idx as number) + 1);
  const showQuiz = (phase: string, at = 0) => {
    step += 1;
    const on = phase !== 'lobby' && phase !== 'ended';
    quiz = { game: 'g1', name: '公司小學堂', total: asked.length || 5, step, phase, idx: on ? at : -1, round: 1, ...(on ? { q: Q } : {}), ...(phase === 'open' ? { end: Date.now() + 60_000, count: 86, phones: people } : {}), ...(phase === 'closed' ? { count: 240 } : {}),
      ...(phase === 'reveal' ? { answer: 1, dist: [12, 180, 30, 18], count: 240 } : {}), ...(phase === 'board' || phase === 'podium' ? { board } : {}) };
    send({ t: 'quiz', v: quiz });
  };

  await page.addInitScript(({ session }) => { localStorage.setItem('sb-127-auth-token', JSON.stringify(session)); }, {
    session: { access_token: `${b64({ alg: 'none' })}.${b64({ sub: 'u1', exp: 4102444800 })}.x`, refresh_token: 'r', token_type: 'bearer', expires_in: 999999, expires_at: 4102444800, user: { id: 'u1', aud: 'authenticated', email: 'host@example.test' } },
  });
  const welcome = () => { sayHello(); if (photo.rows.length > 0 || photo.setup.open) sendPhotos(); };
  const sayHello = () => send({ t: 'welcome', look: room.looks, ...(aired ? { a: aired } : {}), ...(o.oldRoom ? {} : { music }), ...(o.report ? { report: true, songs: [] } : {}), ...(o.idle ? { idle: true } : {}), ...(o.stages ? { stages: o.stages } : {}), ...(offline ? { offline } : {}), now: Date.now(), seq: 1, scene, ...(image ? { i: image } : {}), checkin: { n: Math.round(people * 0.8), total: people, recent }, draw: roomDraw, drawLast: seq, quiz, party, team: null });
  // 音樂檔在正式網站的根目錄，樣張伺服器沒有放在那裡：直接給檔案
  await page.route(/^https?:\/\/[^/]+\/music\/[a-z0-9-]+\.m4a$/, (route) => route.fulfill({ path: resolve('apps/api/public/music', new URL(route.request().url()).pathname.slice(7)), contentType: 'audio/mp4' }));
  let cut = false;
  /** 房間收到過的換場景 */
  const heard: string[] = [];
  /** 房間最後收到的音樂 */
  const lastMusic = () => music;
  /** 舞台回報過的畫面 */
  const shown: unknown[] = [];
  /** 控台送出的遙控（聲音、立體場景） */
  const gears: unknown[] = [];
  /** 舞台回報過的自己的音樂 */
  const songs: unknown[] = [];
  /** deaf：連線看起來還在，其實送不到；refuse：這個場景切不成；set：別人換了場景，這一頁沒收到通知 */
  const introForms: string[][] = [];
  const wonGames = Array.from({ length: o.won ? 1 : 0 }, () => ({ id: '77777777-0000-4000-8000-000000000001', kind: 'rps', at: '2027-01-22T12:30:00Z', rows: Array.from({ length: o.won! }, (_, i) => ({ id: `88888888-0000-4000-8000-${String(i).padStart(12, '0')}`, name: ['林志強', '亞歷山卓拉小熊維尼', '陳美惠'][i % 3]!, department: i % 2 ? '亞太區企業客戶暨策略夥伴發展事業群' : '業務部', employeeNo: `A${i + 1}`, gone: false, won: [] as { prize: string; v: boolean }[] })) }));
  let wonChanged = !!o.wonChanged, wonSlow = o.wonSlow ?? 0, wonLost = !!o.wonLost;
  const awarded: { game: string; exclude: string[]; name: string; request: string }[] = [];
  const guests = Array.from({ length: 30 }, (_, i) => ({ id: `g${i}`, name: o.long ? `歐陽菲菲菲菲・Alexandria Montgomery ${i}` : `林小明 ${i}` }));
  const room = { scene: () => scene, /** 進彩排、重新彩排送了什麼 */ runs: [] as string[], /** 開著的那一輪是舊版開的 */ oldRun: false, /** 彩排還有沒收完的，這次沒帶入 */ skipped: false, /** 這個人的三個開關；null 是舊版伺服器沒有回 */ can: null as { edit: boolean; live: boolean; undo: boolean } | null, /** 讀過幾次有姓名的名單 */ namesRead: 0, /** 搜尋過幾次名單 */ searches: 0, /** 讀過幾次報到設定 */ checkinReads: 0, /** 「更新大螢幕」按過幾次 */ looks: 0, /** 接下來幾次讀外觀會失敗 */ lookFails: 0, /** 抽獎規則的文字 */ rules: null as string[] | null, prizes, party: !!o.party, flowTries: 0, flowBroken: false, /** 抽獎的 HTTP 回應比房間的廣播慢幾毫秒 */ slow: 0, /** 後台排的節目流程 */ flow: (o.flow === undefined ? [] : o.flow) as unknown[] | null, bank, saves, showQuiz, saveError: null as { status: number; error: string; code: string } | null, /** 別台接手主控了 */ seized: false, /** 離線紀錄補傳時回的錯誤 */ syncError: '', /** 收到的離線紀錄 */ synced: [] as { seq: number; hash: string }[], /** 整個網路不通（接口也連不上） */ down: false, /** 出場頁的清單（可以直接改，像別人在後台改） */ intros: [] as { id: string; kind: string; name: string; title: string; line: string; photo: string | null }[], /** 存出場頁時伺服器回的錯 */ introError: '', deaf: false, refuse: null as string | null, set: (s: string) => { scene = s; image = undefined; }, /** 主控換過手又換回這台 */ retake: () => { epoch += 1; } };
  let hangUp: () => void = () => undefined;
  await page.routeWebSocket(/\/ws\/r\//, (ws) => {
    if (cut) { void ws.close({ code: 1011 }); return; }
    hangUp = () => void ws.close({ code: 1011 });
    send = (m) => { if ((m as { t: string }).t === 'draw') roomDraw = (m as { d: unknown }).d; ws.send(JSON.stringify(m)); };
    ws.onMessage((raw) => {
      if (raw === 'ping') { ws.send('pong'); return; }
      const m = JSON.parse(String(raw)) as { t: string; s?: string; i?: string };
      if (m.t === 'hello') welcome();
      if (m.t === 'ping') send({ t: 'pong' });
      if (m.t === 'music') { music = (m as unknown as { v: unknown }).v; heard.push('music'); send({ t: 'music', v: music }); }
      if (m.t === 'sfx') heard.push(`sfx:${(m as unknown as { k: string }).k}`);
      if (m.t === 'gear') gears.push((m as unknown as { v: unknown }).v);
      if (m.t === 'songs') songs.push((m as unknown as { v: unknown }).v);
      if (m.t === 'look') { const put = (m as unknown as { put: boolean }).put; heard.push(`look:${put}`); if (put) room.looks += 1; send({ t: 'look', put, n: room.looks }); }
      if (m.t === 'shown') shown.push((m as unknown as { on: unknown }).on);
      if (m.t === 'scene' && !room.deaf) { heard.push(m.s!); if (m.s === room.refuse) send({ t: 'scene', s: scene, ...(image ? { i: image } : {}), ...(aired ? { a: aired } : {}), no: true }); else toScene(m.s!, m.i); }
    });
  });
  const pictures = Array.from({ length: o.images ?? 0 }, (_, i) => ({ id: `i${i}`, name: `贊助商感謝頁 ${i + 1}`, ref: fakeRef(i), image: `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90"><rect width="160" height="90" fill="#1f6f43"/></svg>')}` }));
  const intros = Array.from({ length: o.intros ?? 0 }, (_, i) => ({
    id: fakeIntro(i), kind: (['host', 'show', 'guest'] as const)[i % 3], name: o.long ? `Alexandria Montgomery-Wellington 歐陽菲 ${i + 1}` : `${['王小明', '勁舞社', '林美華'][i % 3]}${i > 2 ? ` ${i + 1}` : ''}`,
    title: o.long ? '亞太區企業客戶暨策略夥伴發展事業群總經理暨全球永續發展推動委員會主委' : ['', '開場熱舞', '總經理'][i % 3]!, line: '', photo: null as string | null,
  }));
  room.intros = intros;
  const flat = { theme: o.theme ?? 'roundtable', primary: null, logo: null, bg: null, bgSmall: null, seatmap: null, trial: false, rehearsal: !!o.rehearsal, winner: { show: 'name_dept', mask: false } };
  const look = o.solid ? { ...publicLook(buildLook(FAKE_EVENT, { theme: flat.theme, trial: false })), winner: flat.winner } : { ...publicLook(buildLook(FAKE_EVENT, { trial: false })), scene: null, ...flat };
  const api = (path: string, body: Record<string, unknown>, twin = false): unknown => {
    const p = prizes.find((x) => x.id === (body.prize as string));
    switch (path) {
      case 'control': if (room.seized && holder === 'me') { epoch += 1; holder = 'other'; offline = null; } return { epoch, holder, status, at: null, offline, rehearsal: !!o.rehearsal || twin, of: twin ? FAKE_EVENT : o.rehearsal ?? null, ...(room.can ? { can: room.can } : {}) };
      case 'control/take': epoch += 1; holder = 'me'; return { epoch, holder, status, at: null, offline }; // 和真的伺服器一樣，不帶彩排與原本是哪一場
      // 離線備援：名單、獎項存到這台（控台自己接手抽獎），圖片都沒有
      case 'offline/pack': return {
        v: 1, at: new Date().toISOString(),
        event: { id: FAKE_EVENT, code: 'ABCD2345', name, date: new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10), status: o.status === 'draft' ? 'draft' : 'live', epoch, rosterVersion: 1, walkInLottery: false, offline },
        look: { ...look, rules: null, claim: null },
        roster: Array.from({ length: people }, (_, i) => ({ id: `22222222-0000-4000-8000-${String(i).padStart(12, '0')}`, s: `S${i}`, n: person(i).n, e: `E${i}`, d: person(i).d, t: null, c: null, l: true, h: null, g: [], w: false })).map((x, i) => (o.party ? { ...x, t: TABLES[i % TABLES.length]! } : x)),
        ...(o.party ? { party: true, banks: [{ id: TASK_BANK, game: 'supply', name: '支援前線', version: 1, questions: TASKS.map((text, i) => ({ id: `55555555-7777-4555-8555-00000000000${i}`, kind: 'task', text, options: [], answer: 0, limit: 60, points: 'standard', image: null })) }] } : {}),
        here: [], won: [], pending: false, draws: [], lastSeq: seq, synced: 0, pendingDraw: null, quizzes: o.quizzes ?? [{ id: QUIZ, name: '公司小學堂', version, questions: bank }], images: [], intros, flow: room.flow, syncKey: 'c3luYw', controlKey: 'Y29udHJvbA',
        prizes: prizes.map((x) => ({ id: x.id, name: x.name, quantity: x.quantity, perDraw: x.perDraw, kind: x.kind, animation: x.animation, rules: { requireEligible: true, categories: [], departments: [], tags: [], hiredOnOrBefore: null, requireCheckedIn: true, excludeWinners: true }, version: 1, image: null, provider: null, autoReveal: o.autoReveal ?? null, round: 1 })),
      };
      case 'offline/set':
        if (room.seized) return { __status: 409, error: '主控權已經由另一台控台接手，這台現在只能看。', code: 'control_lost' };
        offline = body.on ? { since: new Date().toISOString(), source: body.source as string } : null;
        send({ t: 'offline', on: !!offline });
        return { offline };
      case 'offline/synced': case 'offline/upload': {
        if (room.syncError) return { __status: 503, error: room.syncError };
        for (const r of (body.records ?? []) as { seq: number; hash: string }[]) if (!room.synced.some((x) => x.seq === r.seq)) room.synced.push(r);
        return { seq: room.synced.at(-1)?.seq ?? 0, hash: room.synced.at(-1)?.hash ?? null, open: 0, added: room.synced.length };
      }
      case 'connections': return { attendees: 231, partial: false };
      case 'stage/images': return { images: pictures, intros, music: o.music ?? { mode: 'auto', spots: {} }, seats: o.seats ?? null, ...(room.party ? { party: true } : {}) };
      case 'stage/list': return { stages: [] };
      case 'stage/board': return { rules: room.rules ?? ['已報到的人才抽得到。', '每個人最多中一次獎。', '得獎名單由系統隨機抽出。'], winners: prizes.filter((x) => x.rounds > 0).map((x) => ({ prize: x.name, list: [{ id: 'w', ...person(3) }] })) };
      case 'self-qr': return { mode: 'static', url: 'https://example.test/a/ABCD2345', refreshMs: 30_000, checkin: 'open' };
      case 'draw/board': return { epoch, status: 'checkin', pending: draw?.phase === 'spinning' ? draw.id : null, prizes };
      case 'draw/select':
        draw = p ? { phase: 'ready', prize: cast(p), count: Math.min(p.perDraw, p.left), eligible: Math.round(people * 0.8) } : null;
        toScene(p ? 'draw' : 'standby');
        send({ t: 'draw', d: draw, last: seq });
        return { view: draw, stage: true, base: seq, version: 1 };
      case 'draw/start':
        seq += 1;
        draw = { phase: 'spinning', prize: cast(p!), count: Math.min(p!.perDraw, p!.left), id: `d${seq}`, seq, round: p!.rounds + 1, sample: Array.from({ length: 24 }, (_, i) => person(i).n), ...(o.autoReveal ? { auto: { s: o.autoReveal, epoch, at: Date.now() + o.autoReveal * 1000 } } : {}) };
        send({ t: 'draw', d: draw });
        return { view: draw, stage: true };
      case 'draw/reveal': {
        const now = prizes.find((x) => x.id === (draw!.prize as { id: string }).id)!;
        const count = draw!.count as number;
        now.left -= count; now.rounds += 1;
        draw = { ...draw, phase: 'revealed', prize: cast(now), winners: Array.from({ length: count }, (_, i) => ({ id: `w${seq}-${i}`, ...person(seq * 5 + i) })) };
        if (o.stageLost) return { view: draw, stage: false };
        send({ t: 'draw', d: draw });
        return { view: draw, stage: true, revealed: true };
      }
      case 'draw/cancel': draw = null; send({ t: 'draw', d: null, last: seq }); return { view: null, stage: true, base: seq };
      case 'photos/board': return { ...photo.setup, epoch, status: 'checkin_open', on: true, photos: photo.rows.filter((r) => !photo.blocked.includes(r.who)).slice().reverse(), blocked: photo.rows.filter((r, i, l) => photo.blocked.includes(r.who) && l.findIndex((x) => x.who === r.who) === i).map(({ who, name, table }) => ({ who, name, table })) };
      case 'photos/set': photo.setup = body.setup as typeof photo.setup; sendPhotos(); return { ok: true };
      case 'photos/act': {
        const { act, ids } = body as { act: string; ids: string[] }, id = ids[0]!;
        if (act === 'ok') for (const r of photo.rows) { if (ids.includes(r.id)) r.wait = false; }
        if (act === 'off') photo.rows = photo.rows.filter((r) => r.id !== id);
        if (act === 'block') photo.blocked.push(id);
        if (act === 'unblock') photo.blocked = photo.blocked.filter((b) => b !== id);
        sendPhotos();
        return { ok: true };
      }
      case 'party/board': return { epoch, status: 'checkin', on: true, here: 120, total: 200, tables: TABLES.length, banks: [{ id: TASK_BANK, game: 'supply', name: '支援前線', count: TASKS.length }] };
      case 'party/start': partyOpts = body.options as typeof partyOpts; partyKind = body.kind as string; toScene('party'); showParty({ step: 1, phase: 'lobby', round: 0, no: 0, left: null }); return { game: 'p1' };
      case 'party/command': {
        const v = party!, step = (v.step as number) + 1, now = Date.now();
        if (body.step !== v.step) return { __status: 409, error: '畫面上的狀態不是最新的。', code: 'party_stale' };
        if (partyKind === 'song' && body.cmd !== 'end') {
          const picked = (partyOpts as unknown as { songs: string[]; buzz: boolean }), total = picked.songs.length, no = v.no as number;
          const song = { total, buzz: picked.buzz, title: '月亮代表我的心' }, who = { n: '歐陽小明', t: '12', ms: 820 };
          const go = (n: number) => showParty({ step, phase: 'open', no: n, round: step, at: now, end: now + 30_000, song });
          if (v.phase === 'lobby') go(1);
          else if (v.phase === 'open') showParty({ step, phase: 'closed', no, song: { ...song, ...(picked.buzz ? { who, more: 1 } : {}) } });
          else if (v.phase === 'closed') { if (body.cmd === 'wrong') go(no); else showParty({ step, phase: 'reveal', no, won: body.cmd === 'right' ? 1 : v.won ?? 0, song: { ...song, ...(body.cmd === 'right' ? { who } : {}) } }); }
          else if (v.phase === 'reveal') { if (body.cmd === 'next' && no < total) go(no + 1); else showParty({ step, phase: v.won ? 'final' : 'ended', no, won: v.won, song, rows: [['歐陽小明', 1, 1]] }); }
          else showParty({ step, phase: 'ended' });
        }
        else if (partyKind === 'bingo' && body.cmd !== 'end') {
          const called = v.called as number[], won = v.won as number;
          if (v.phase === 'final') showParty({ step, phase: 'ended' });
          else if (body.cmd === 'close' || won >= partyOpts.keep) showParty({ step, phase: 'final', winners: Array.from({ length: won }, (_, i) => ({ n: ['歐陽小明', '林志強', '陳美'][i], t: String(12 + i) })) });
          else { const all = [...called, CALLED[called.length]!]; showParty({ step, phase: 'reveal', no: all.length, called: all, near: all.length * 2, won: Math.max(0, all.length - 2) }); }
        }
        else if (body.cmd === 'end') showParty({ step, phase: 'ended' });
        else if (body.cmd === 'cancel') showParty({ step, phase: v.no === 1 ? 'lobby' : 'reveal' });
        else if (body.cmd === 'close') showParty({ step, phase: 'closed', count: 104, ...(partyKind === 'shake' ? { rows: RACE } : {}) });
        else if (v.phase === 'lobby' || (v.phase === 'reveal' && (v.left as number) > partyOpts.keep)) {
          const no = (v.no as number) + 1;
          showParty({ step, phase: 'ready', no, readyUntil: now + 1000 });
          setTimeout(() => showParty({ step: step + 1, phase: 'open', no, round: no, at: Date.now(), end: Date.now() + 60_000, count: 86, phones: 110, ...(partyKind === 'shake' ? { rows: RACE } : {}) }), 1000);
        } else if (v.phase === 'closed' && partyKind === 'shake') showParty({ step, phase: 'final', rows: RACE });
        else if (v.phase === 'closed') showParty(v.no === 1 ? { step, phase: 'reveal', sys: 0, dist: partyKind === 'rps' ? [40, 41, 23] : [30, 20, 14, 10, 10, 8, 7, 5], left: partyKind === 'rps' ? 41 : 30, void: false } : { step, phase: 'reveal', sys: 1, dist: [2, 5, 1], left: 1, void: false });
        else if (v.phase === 'reveal') showParty({ step, phase: 'final', winners: [{ n: '歐陽小明', t: '12' }] });
        else showParty({ step, phase: 'ended' });
        return {};
      }
      case 'award/party-winners': if (party?.phase === 'ended' && wonSlow-- > 0) return { games: [], saved: [] };
        return { games: wonGames, saved: [...wonGames.map((g) => g.id), ...(party ? [party.game as string] : [])] };
      case 'award/party': {
        const b = body as { game: string; exclude: string[]; name: string; request: string }, g = wonGames.find((x) => x.id === b.game)!;
        if (wonChanged) { wonChanged = false; g.rows[0]!.gone = true; return { __status: 409, error: '贏家名單剛剛有變動，和你確認的不是同一批人，所以沒有頒獎。請看過最新的名單再確認一次。', code: 'party_award_changed' }; }
        awarded.push(b);
        if (awarded.length > 1 && awarded[0]!.request === b.request) return { view: draw, stage: true };
        const who = g.rows.filter((r) => !r.gone && !b.exclude.includes(r.id));
        for (const r of who) r.won.push({ prize: b.name, v: false });
        seq += 1;
        draw = { phase: 'revealed', prize: { id: 'pw', name: b.name, animation: 'slot', image: null, quantity: who.length, left: 0, kind: 'assigned', provider: null }, count: who.length, id: `a${seq}`, seq, round: 1, at: 1, winners: who.map((r) => ({ id: `w${r.id}`, n: r.name, d: r.department })) };
        toScene('draw'); send({ t: 'draw', d: draw });
        if (wonLost) { wonLost = false; return { __status: 502, error: '現在沒辦法處理，請再試一次。' }; }
        return { view: draw, stage: true };
      }
      case 'quiz/board': return { epoch, status: 'checkin', tables: 24, depts: 3, games: [], quizzes: [{ id: QUIZ, name: '公司小學堂', count: bank.length }] };
      case 'quiz/questions': return { fixed: fixedNow(), rev: String(rev), questions: asked };
      case 'quiz/edit': {
        if (body.fixed !== fixedNow() || body.rev !== String(rev)) return { __status: 409, error: '這一場的題目剛剛改過，這次還沒有存。', code: 'quiz_edit_changed' };
        rev += 1;
        asked = [...asked.slice(0, body.fixed as number), ...(body.rest as FakeQuestion[]).map((q) => ({ ...q, id: q.id ?? crypto.randomUUID(), image: null }))];
        saves.push(`game:${asked.map((q) => q.text).join('|')}`);
        quiz = { ...quiz, total: asked.length };
        send({ t: 'quiz', v: quiz });
        return { fixed: body.fixed, rev: String(rev), questions: asked };
      }
      case 'draw/bonus': {
        const made: FakePrize = { ...prizes[0]!, id: `b${prizes.length}`, name: body.name as string, kind: 'bonus', quantity: body.quantity as number, left: body.quantity as number, rounds: 0 };
        prizes.push(made);
        saves.push(`bonus:${body.stage !== false}`);
        if (body.stage === false) return { view: null, stage: true, stale: true };
        return api('draw/select', { prize: made.id });
      }
      case 'quiz/team/command': case 'team/command': {
        const f = applyTeamCommand(flow!, body as unknown as TeamCommand, body.step as number, () => 10, Date.now());
        if (typeof f === 'string') return { __status: 409, error: '畫面上的狀態不是最新的。', code: 'quiz_stale' };
        return { view: showTeam(f) };
      }
      case 'quiz/start': if (body.mode === 'stage') { toScene('quiz'); return { view: showTeam(newTeamFlow(TASKS.length, (body.teams as string[]) ?? TABLES, true)) }; } asked = structuredClone(bank); toScene('quiz'); showQuiz('lobby'); return {};
      case 'quiz/command': showQuiz(({ lobby: 'open', open: 'closed', closed: 'reveal', reveal: 'board', board: 'podium', podium: 'ended' } as Record<string, string>)[quiz!.phase as string]!); return {};
      default: return null;
    }
  };
  await page.route(/\/api\//, async (route) => {
    if (room.down) return route.abort('internetdisconnected');
    const path = new URL(route.request().url()).pathname;
    const json = (v: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(v) });
    if (path === '/api/config') return json({ supabaseUrl: 'http://127.0.0.1:54321', supabasePublishableKey: 'k' });
    if (path.endsWith('/room-token')) return json({ token: `${b64({ x: Math.floor(Date.now() / 1000) + 600 })}.sig` });
    if (path.startsWith('/api/look/') && path.includes('/photo-')) return route.fulfill({ contentType: 'image/svg+xml', body: fakePhoto(path) });
    if (path.endsWith('/ready')) return json({ status: o.rehearsal ? 'draft' : status, roster: people, checkin: { checkedIn: 0, total: people }, unseated: 0, opensAt: null, prizes: prizes.length, questions: 3, stations: 2, selfCheckin: 'static', purged: false, reconcile: 0, rehearsing: !!o.rehearsal, rehearsed: true, ...o.ready });
    // 設定、彩排之間換（O04）：編號固定，看得出換到哪一場
    if (path.endsWith('/rehearsal')) { room.runs.push(`enter:${JSON.stringify(route.request().postDataJSON())}`); return json({ rehearsal: FAKE_TWIN, created: false, changed: true, ...(room.oldRun ? { stale: true } : {}), ...(room.skipped ? { skipped: true } : {}) }); }
    if (path.endsWith('/rehearsal/restart')) { room.runs.push(`again:${JSON.stringify(route.request().postDataJSON())}`); return json({ rehearsal: FAKE_NEXT, cleared: true }, 201); }
    if (path.endsWith('/end') || path.endsWith('/reopen')) {
      room.runs.push(path.split('/').pop()!);
      if (o.endError) return json(o.endError, 409);
      status = path.endsWith('/end') ? 'ended' : 'checkin';
      return json({ ok: true, status });
    }
    if (path.endsWith('/winners')) return json({ rows: Array.from({ length: 120 }, (_, i) => ({ id: `w${i}`, prize: i % 9 ? '三獎 氣炸鍋' : '特別獎：北海道五天四夜來回機票雙人住宿券（含早晚餐與機場接送）', round: 1, method: '抽獎', name: person(i).n, employeeNo: `E${1000 + i}`, department: person(i).d, state: i % 4 ? 'claimed' : 'won', status: i % 4 ? '已領取' : '未領取', claimedAt: i % 4 ? '2027-01-22T12:30:00Z' : null, station: i % 4 ? '領獎台' : null })) });
    if (path.endsWith('/summary')) return json({ name, date: '2027-01-22', status, rehearsal: false, purgedAt: null, reconcile: o.reconcile ?? 0,
      checkin: { total: people, checkedIn: Math.round(people * 0.8), walkIns: 3, departments: Array.from({ length: 14 }, (_, i) => ({ name: i ? `第${i}事業群業務推廣處` : '', total: 60, checkedIn: 41 })), peak: { at: '2027-01-22T10:15:00Z', n: 84 } },
      prizes: { prizes: 12, awarded: 120, assigned: 4, contest: 6, claimed: 90, tracked: true }, draws: [], quiz: { players: 188, games: [{ name: '公司小學堂', mode: 'solo', questions: 10, running: false, players: 188, teams: null, answers: 1700, correct: 1220 }] } });
    if (path.endsWith('/reconcile')) return json({ items: Array.from({ length: o.reconcile ?? 0 }, (_, i) => ({ id: `r${i}`, kind: 'walkin_dup', status: 'open', at: '2027-01-22T10:00:00Z', detail: {}, sight: 's', affected: 1, claimed: 0, names: [person(i).n], name: person(i).n })) });
    if (path.endsWith('/retreat')) {
      const none = { checkins: 0, winners: 0, claims: 0, games: 0, photos: 0, any: false };
      if (route.request().method() === 'GET' && o.countsFail) return json({ error: '系統忙碌中，請稍後再試。' }, 503);
      if (route.request().method() === 'GET') return json({ name, status: 'checkin_open', counts: o.counts ?? none, may: !o.noUndo });
      if (o.countsMoved) { o.counts = o.countsMoved; delete o.countsMoved; return json({ error: '紀錄剛剛有變動，請看過新的數字再按一次。', code: 'round_changed' }, 409); }
      room.runs.push(`retreat:${JSON.stringify(route.request().postDataJSON())}`);
      status = 'draft'; delete o.counts;
      return json({ ok: true, kept: true, room: true });
    }
    if (path.endsWith('/cleared')) return json(o.cleared ?? { rounds: [], late: [] });
    if (/\/cleared\/[^/]+\/restore$/.test(path)) { room.runs.push('restore'); status = 'checkin'; o.cleared = { rounds: [], late: [] }; return json({ ok: true, room: true }); }
    if (/\/cleared\/[^/]+\/export$/.test(path)) return route.fulfill({ contentType: 'text/csv', body: '類別,姓名\n報到,來賓' });
    if (/\/cleared\/[^/]+$/.test(path)) return json({ checkins: Array.from({ length: 60 }, (_, i) => ({ name: person(i).n, employeeNo: `E${1000 + i}`, at: '2027-01-22T10:05:00Z' })), winners: [{ name: person(1).n, employeeNo: 'E1001', prize: '頭獎：機票兌換券與三天兩夜住宿', at: '2027-01-22T11:05:00Z', state: 'claimed' }, { name: person(2).n, employeeNo: null, prize: '二獎', at: '2027-01-22T11:09:00Z', state: 'void' }] });
    if (path.endsWith('/open-checkin')) { if (o.startError) return json(o.startError, o.startError.status); status = 'checkin'; return json({ ok: true, shards: 1 }); }
    if (path.startsWith('/api/look/') && room.lookFails > 0) { room.lookFails -= 1; return route.abort(); }
    if (path.startsWith('/api/look/')) return json({ name, look, ...(!o.rehearsal && status === 'checkin' ? { running: true } : {}) });
    if (path.endsWith('/checkin/board')) return json({ total: people, checkedIn: Math.round(people * 0.8), missingTotal: 57, departments: [...new Set(['業務部', '研發一處', '財務部', person(0).d])].map((d) => ({ name: d, total: 60, checkedIn: 41 })), missing: Array.from({ length: 57 }, (_, i) => ({ name: person(i).n, employeeNo: `A${1000 + i}`, department: person(i).d, table: `第 ${(i % 24) + 1} 桌` })) });
    // 控台當場新增、修改出場頁：存進清單，房間通知大家重新讀
    const intro = /^\/api\/events\/[^/]+\/intros(?:\/([0-9a-f-]{36}))?$/.exec(path);
    if (intro && ['POST', 'PUT'].includes(route.request().method())) {
      const form = await new Response(new Uint8Array(route.request().postDataBuffer()!), { headers: { 'content-type': route.request().headers()['content-type']! } }).formData();
      introForms.push([...form.keys()]);
      if (room.introError) return json({ error: room.introError }, 400);
      const text = (k: string) => String(form.get(k) ?? '');
      const v = { kind: text('kind') as 'host', name: text('name'), title: text('title'), line: text('line'), ...(form.has('photo') ? { photo: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>' } : {}) };
      const old = intros.find((x) => x.id === intro[1]);
      if (old) Object.assign(old, v); else intros.push({ id: fakeIntro(intros.length), photo: null, ...v });
      send({ t: 'images' });
      return json({ intros });
    }
    // 中間的編輯區（和後台同一份元件）要的資料
    const method = route.request().method();
    if (path.endsWith('/prizes/eligible')) return json({ eligible: people });
    const onePrize = /\/events\/[^/]+\/prizes(?:\/(p\d+|b\d+))?$/.exec(path);
    if (onePrize && (method === 'GET' || onePrize[1])) {
      const p = prizes.find((x) => x.id === onePrize[1]);
      if (method === 'PUT' && room.saveError) return json(room.saveError, room.saveError.status);
      if (method === 'PUT' && p) { const v = route.request().postDataJSON() as { name: string; quantity: number; perDraw: number }; Object.assign(p, { name: v.name, quantity: v.quantity, left: v.quantity, perDraw: v.perDraw, version: p.version + 1 }); saves.push(`prize:${v.name}|${v.quantity}`); }
      return json({ pending: false, departments: ['業務部', '研發一處'], tags: [], prizes: prizes.map((x) => ({ ...x, value: null, type: null, basis: null, rules: { requireEligible: true, categories: [], departments: [], tags: [], hiredOnOrBefore: null, requireCheckedIn: true, excludeWinners: true }, drawn: x.quantity - x.left, eligible: people })) });
    }
    if (path.endsWith('/quiz-games')) return json({ games: [] });
    // 左邊的「準備」：名單、座位、報到、外觀（和後台同一份元件）
    const prep = /^\/api\/events\/[0-9a-f-]{36}(|\/search|\/attendees(?:\/[^/]+)?|\/seats|\/checkin|\/stage-images|\/look)$/.exec(path)?.[1];
    if (prep !== undefined) {
      const sent = method === 'GET' || method === 'DELETE' ? {} : route.request().postDataJSON() as Record<string, unknown>;
      if (prep === '/seats') return json({ map: null, locked: false, labels: ['1', '2', '3'].map((t) => ({ t, n: 10 })) });
      if (prep === '/checkin' && method === 'GET') room.checkinReads += 1;
      if (prep === '/search') room.searches += 1;
      if (prep === '/checkin') return json({ status, opensAt: null, openedAt: null, walkInLottery: false, counts: { checkedIn: 0, total: guests.length }, links: [], code: 'ABCD2345', selfCheckin: 'static', welcomeNames: 'off' });
      if (prep === '/stage-images') return json({ images: [] });
      if (prep === '/look') { Object.assign(look, sent); saves.push(`look:${Object.keys(sent).join()}`); return json({ look }); }
      if (prep === '/attendees') { guests.push({ id: `g${guests.length}`, name: sent.name as string }); saves.push(`guest:${sent.name as string}`); return json({ ok: true }, 201); }
      if (prep.startsWith('/attendees/')) { const i = guests.findIndex((g) => g.id === prep.slice(11)); saves.push(`gone:${guests[i]?.name}`); guests.splice(i, 1); return json({ ok: true }); }
      const q = (sent.q as string | undefined) ?? '', names = prep === '/search' || !path.includes('?') && route.request().url().indexOf('roster=0') < 0;
      if (names) room.namesRead += 1;
      return json({ event: { id: FAKE_EVENT, name, status }, usage: { trial: false, limit: 300, roster: guests.length, total: guests.length }, lastImport: null, listed: names, search: q, look,
        attendees: names ? guests.filter((g) => g.name.includes(q)).map((g, i) => ({ ...g, employeeNo: `E${i}`, department: o.long ? '亞太區企業客戶暨策略夥伴發展事業群' : '業務部', table: `${i % 20}`, category: 'employee', source: 'import', hasVerifyCode: false, link: `https://example.test/a/ABCD2345#t=${i}` })) : [] });
    }
    if (/\/events\/[^/]+\/party$/.test(path)) { if (method === 'PUT') room.party = (route.request().postDataJSON() as { on: boolean }).on; return json({ on: room.party, locked: false, banks: [] }); }
    if (/\/events\/[^/]+\/music$/.test(path)) return json({ intros, music: { mode: 'auto', spots: {} } });
    // 後台的清單與順序（控台「調整順序」、改題目、回線後補傳順序）
    const list = /^\/api\/events\/[^/]+\/(intros|prizes|quizzes)(\/order|\/[0-9a-f-]{36}\/questions)?$/.exec(path);
    if (list) {
      const put = route.request().method() === 'PUT';
      const sent = put ? (route.request().postDataJSON() as { ids?: string[]; was?: string[]; version?: number; questions?: FakeQuestion[] }) : {};
      if (put && room.saveError) return json(room.saveError, room.saveError.status);
      const sortBy = (rows: { id: string }[]) => rows.sort((a, b) => sent.ids!.indexOf(a.id) - sent.ids!.indexOf(b.id));
      if (list[1] === 'quizzes') {
        if (put) {
          if (sent.version !== version) return json({ error: '這份題庫剛剛被別人改過，請重新整理，看過最新的內容再改。', code: 'quiz_changed' }, 409);
          version += 1;
          bank.splice(0, bank.length, ...sent.questions!.map((q) => ({ ...q, id: q.id ?? crypto.randomUUID(), image: null })));
          saves.push(`bank:${bank.map((q) => q.text).join('|')}`);
        }
        return json({ quizzes: [{ id: QUIZ, name: '公司小學堂', version, questions: bank }] });
      }
      const rows = list[1] === 'intros' ? intros : prizes;
      if (put && sent.was && sent.was.join() !== rows.map((x) => x.id).join()) return json({ error: '順序剛剛被別人換過，這次沒有存。', code: 'sort_changed' }, 409);
      if (put) { sortBy(rows); saves.push(`${list[1]}:${rows.map((x) => x.name).join('|')}`); if (list[1] === 'intros') send({ t: 'images' }); }
      return json({ [list[1]!]: rows });
    }
    // 節目流程
    if (/^\/api\/events\/[^/]+\/flow$/.test(path)) {
      if (route.request().method() === 'PUT') {
        const b = route.request().postDataJSON() as { items: unknown[]; was: unknown[] | null };
        room.flowTries += 1;
        if (room.flowBroken) return json({ error: '伺服器忙線中。' }, 503);
        if (JSON.stringify(b.was) !== JSON.stringify(room.flow)) return json({ error: '流程或節目剛剛被別人改過，這次沒有存。', code: 'flow_changed' }, 409);
        room.flow = b.items; saves.push(`flow:${(b.items as { id: string }[]).map((x) => x.id.slice(0, 7)).join('|')}`);
      }
      return json({ items: room.flow, intros, prizes, quizzes: [{ id: QUIZ, name: '公司小學堂', count: bank.length }], images: [] });
    }
    const live = /^\/api\/live\/[^/]+\/(.+)$/.exec(path)?.[1];
    const twin = path.includes(FAKE_TWIN) || path.includes(FAKE_NEXT);
    const out = live ? api(live, (route.request().postDataJSON() ?? {}) as Record<string, unknown>, twin) : null;
    if (out && room.slow) await new Promise((r) => setTimeout(r, room.slow));
    if (out && '__status' in out) return json(out, out.__status as number);
    return out ? json(out) : json({ error: '樣張沒有這個功能。' }, 503);
  });
  /** 斷線，而且連不回來 */
  const drop = () => { cut = true; hangUp(); };
  /** 房間說一句話；換場景的話，之後重連、重新整理也是那個場景 */
  const say = (m: unknown) => { const v = m as { t: string; s: string; i?: string }; if (v.t === 'scene') { scene = v.s; image = v.i; } send(m); };
  /** 網路回來：下次重連就連得上 */
  const back = () => { cut = false; };
  return { awarded, photo, sendPhotos, welcome, drop, back, say, heard, gears, lastMusic, introForms, shown, songs, room, look: look as unknown as { theme: string } };
}
