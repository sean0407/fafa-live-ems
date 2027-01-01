import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { signPersonalCode } from '@fafa/core';
import { app } from '../src/app.js';
import { solidPng } from './png';
import { call, env, limiter, revoked } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';

// T04：API 層的組織隔離（AC-PLT-02）與成員失效（AC-PLT-01）。
// 直接載入 Worker 的 API 程式，接本機的 Supabase Auth 與資料庫；房間物件用假的記錄呼叫。
// 「每一個 API 路徑」是從程式裡列出來的：之後新增的路徑會自動被這裡的測試掃到。

const MARK = `甲方機密${crypto.randomUUID().slice(0, 8)}`;

interface Fixture {
  owner: TestUser; member: TestUser; orgId: string; eventId: string; clearedId: string; fontHash: string; introId: string; eventCode: string; inviteId: string; inviteEmail: string; batchId: string; linkId: string; attendeeId: string; prizeId: string; quizId: string; questionId: string; gameId: string; reconcileId: string; orderId: string; imageId: string;
}
const ROW = { row_no: 1, employee_no: 'E900', name: '匯入的人', department: null, table_label: null, category: 'employee', lottery_eligible: true, hire_date: null, diet: null, tags: [], note: null, verify_code: 'DRAFT7788' };
let a: Fixture;
let b: { owner: TestUser; orgId: string };

async function makeOrg(name: string) {
  const owner = await createUser('owner');
  const res = await call('POST', '/api/orgs', { user: owner, body: { name } });
  expect(res.status).toBe(201);
  return { owner, orgId: (res.json.org as { id: string }).id };
}

/** 這個組織的每一場活動，彩排也算 */
const eventsOf = (orgId: string) => asAdmin(async (c) => (await c.query('select id from events where org_id = $1', [orgId])).rows.map((r) => r.id as string).sort());

async function join(org: { owner: TestUser; orgId: string }, user: TestUser) {
  const inv = await call('POST', '/api/invites', { user: org.owner, org: org.orgId, body: { email: user.email } });
  expect(inv.status).toBe(201);
  const id = (inv.json.invite as { id: string }).id;
  expect((await call('POST', `/api/invites/${id}/accept`, { user })).status).toBe(200);
}

beforeAll(async () => {
  const orgA = await makeOrg(`${MARK}公司`);
  const member = await createUser('member');
  await join(orgA, member);
  const ev = await call('POST', '/api/events', { user: orgA.owner, org: orgA.orgId, body: { name: `${MARK}尾牙`, date: '2027-01-22' } });
  const event = ev.json.event as { id: string; code: string };
  await call('POST', `/api/events/${event.id}/attendees`, { user: orgA.owner, org: orgA.orgId, body: { name: `${MARK}員工`, employeeNo: 'E001', table: '第 1 桌', verifyCode: 'ISO7788' } });
  const inviteEmail = `pending-${crypto.randomUUID().slice(0, 8)}@example.test`;
  const inv = await call('POST', '/api/invites', { user: orgA.owner, org: orgA.orgId, body: { email: inviteEmail } });
  // 一份上傳到一半的匯入草稿：裡面有還沒寫進名單的個資，別的組織一樣不能碰
  const draft = await call('POST', `/api/events/${event.id}/imports`, { user: orgA.owner, org: orgA.orgId, body: { fileName: `${MARK}.csv`, rows: 1 } });
  const batchId = draft.json.batch as string;
  expect((await call('PUT', `/api/events/${event.id}/imports/${batchId}/rows`, { user: orgA.owner, org: orgA.orgId, body: { rows: [{ ...ROW, name: `${MARK}草稿` }] } })).status).toBe(200);
  // 主視覺：別的組織改不了、刪不掉
  expect((await call('PUT', `/api/events/${event.id}/look`, { user: orgA.owner, org: orgA.orgId, body: { primary: '#008040' } })).status).toBe(200);
  expect((await call('PUT', `/api/events/${event.id}/assets/logo`, { user: orgA.owner, org: orgA.orgId, raw: solidPng([9, 9, 9]) })).status).toBe(200);
  // 一張全螢幕圖片
  const picture = new FormData();
  picture.set('name', `${MARK}菜單`);
  picture.set('image', new Blob([solidPng([8, 8, 8])]), 'menu.png');
  const image = await call('POST', `/api/events/${event.id}/stage-images`, { user: orgA.owner, org: orgA.orgId, form: picture });
  expect(image.status, image.text).toBe(200);
  const imageId = (image.json.images as { id: string }[])[0]!.id;
  // 公司字型
  const font = await call('PUT', `/api/events/${event.id}/font`, { user: orgA.owner, org: orgA.orgId, raw: FONT, headers: { 'x-font-licensed': 'yes', 'x-font-name': encodeURIComponent(`${MARK}字型`) } });
  expect(font.status, font.text).toBe(200);
  const fontHash = (font.json.look as { fontHash: string }).fontHash;
  // 一頁出場（姓名與照片）
  const introForm = new FormData();
  for (const [k, v] of Object.entries({ kind: 'guest', name: `${MARK}總經理`, title: '總經理', line: '歡迎大家' })) introForm.set(k, v);
  introForm.set('photo', new Blob([solidPng([7, 7, 7])]), 'x.png');
  const intro = await call('POST', `/api/events/${event.id}/intros`, { user: orgA.owner, org: orgA.orgId, form: introForm });
  expect(intro.status, intro.text).toBe(200);
  const introId = (intro.json.intros as { id: string }[])[0]!.id;
  // 報到：一個報到站連結、一台登入的報到站、一筆報到紀錄
  const link = await call('POST', `/api/events/${event.id}/staff-links`, { user: orgA.owner, org: orgA.orgId, body: { label: `${MARK}入口` } });
  const made = link.json.link as { id: string; url: string; pin: string };
  expect((await call('POST', `/api/events/${event.id}/open-checkin`, { user: orgA.owner, org: orgA.orgId })).status).toBe(200);
  const stationLogin = await call('POST', `/api/station/${event.code}/login`, { body: { key: made.url.split('#k=')[1], pin: made.pin, name: `${MARK}手機` } });
  const stationToken = stationLogin.json.token as string;
  const [att] = await asAdmin(async (c) => (await c.query('select id from attendees where event_id = $1', [event.id])).rows as { id: string }[]);
  expect((await call('POST', '/api/station/checkin', { headers: { authorization: `Station ${stationToken}` }, body: { id: crypto.randomUUID(), attendee: att!.id } })).json.result).toBe('ok');
  // 抽獎：一個有圖片的獎項、一輪已經揭曉的抽獎（有得獎者）
  const prize = await call('POST', `/api/events/${event.id}/prizes`, { user: orgA.owner, org: orgA.orgId, body: { name: `${MARK}頭獎`, quantity: 2, perDraw: 1, animation: 'slot', rules: {} } });
  expect(prize.status).toBe(200);
  const prizeId = (prize.json.prizes as { id: string }[])[0]!.id;
  expect((await call('PUT', `/api/events/${event.id}/prizes/${prizeId}/image`, { user: orgA.owner, org: orgA.orgId, raw: solidPng([5, 5, 5]) })).status).toBe(200);
  await asAdmin(async (c) => {
    const started = (await c.query('select app.draw_start($1, $2, $3, 0, gen_random_uuid(), 1, 1, false) as r', [event.id, orgA.owner.id, prizeId])).rows[0].r as { draw: string };
    await c.query('select app.draw_reveal($1, $2, $3, 0)', [event.id, orgA.owner.id, started.draw]);
  });
  // 問答：一份有圖片的題庫、一場問答與一筆答案
  const quiz = await call('POST', `/api/events/${event.id}/quizzes`, { user: orgA.owner, org: orgA.orgId, body: { name: `${MARK}題庫` } });
  const quizId = quiz.json.id as string;
  const qs = await call('PUT', `/api/events/${event.id}/quizzes/${quizId}/questions`, { user: orgA.owner, org: orgA.orgId, body: { version: 1, questions: [{ kind: 'single', text: `${MARK}題目`, options: ['1', '2'], answer: 0, limit: 10, points: 'standard' }] } });
  expect(qs.status, qs.text).toBe(200);
  const questionId = (qs.json.quizzes as { questions: { id: string }[] }[])[0]!.questions[0]!.id;
  expect((await call('PUT', `/api/events/${event.id}/questions/${questionId}/image`, { user: orgA.owner, org: orgA.orgId, raw: solidPng([6, 6, 6]) })).status).toBe(200);
  const g = await asAdmin(async (c) => {
    const g = (await c.query("select app.quiz_game_start($1, $2, $3, 0, gen_random_uuid(), 'solo', null, 5) as v", [event.id, orgA.owner.id, quizId])).rows[0].v as { game: string };
    await c.query(`select app.quiz_record($3, $1, 0, jsonb_build_array(jsonb_build_object('a', $2::uuid, 'c', 0, 't', 100, 'r', 100, 'o', 100, 'ok', true, 'p', 1000)))`, [g.game, att!.id, event.id]);
    // 一筆待決定的離線對帳（作廢或保留都會改到甲公司的資料）
    await c.query("select app.reconcile_add($1, $2, 'chain_gap', 'iso', null, null, null, null, 'c-' || repeat('a', 40), 1, '{\"reason\": \"apply\"}'::jsonb)", [orgA.orgId, event.id]);
    return g;
  });
  const reconcileId = (await asAdmin(async (c) => (await c.query("select id from reconcile_items where event_id = $1", [event.id])).rows))[0].id as string;
  // 一張還沒付款的訂單（直接寫進資料庫：級距的開放狀態是平台共用的，不在這裡動）
  const orderId = (await asAdmin(async (c) => (await c.query(`insert into orders (org_id, event_id, tier, people, base_price, rate, session_fee, addon_total, total, created_by)
    values ($1, $2, 't100', 100, 6800, 1, 6800, 0, 6800, $3) returning id`, [orgA.orgId, event.id, orgA.owner.id])).rows))[0].id as string;
  const clearedId = await asAdmin(async (c) => (await c.query(`with r as (insert into cleared_rounds (org_id, event_id, round, counts, was, keep_until) values ($1, $2, 0, '{"checkins": 1}', '{"status": "live", "floor": 0}', now() + interval '7 days') returning id)
    insert into cleared_records (round_id, event_id, tbl, part, rows) select id, $2, 'checkin_events', 0, '[]' from r returning round_id as id`, [orgA.orgId, event.id])).rows[0].id as string);
  a = { ...orgA, member, clearedId, imageId, fontHash, introId, prizeId, quizId, questionId, gameId: g.game, reconcileId, orderId, eventId: event.id, eventCode: event.code, inviteId: (inv.json.invite as { id: string }).id, inviteEmail, batchId, linkId: made.id, attendeeId: att!.id };
  b = await makeOrg('乙公司');
}, 60_000);

/** 甲公司所有資料的指紋：任何一筆被改、被加、被刪都會變。 */
async function fingerprintOfA(): Promise<string> {
  return asAdmin(async (c) => {
    const q = async (sql: string) => JSON.stringify((await c.query(sql, [a.orgId])).rows);
    return [
      await q('select * from orgs where id = $1'),
      await q('select * from org_members where org_id = $1 order by user_id'),
      await q('select * from org_invites where org_id = $1 order by id'),
      await q('select * from events where org_id = $1 order by id'),
      await q('select * from attendees where org_id = $1 order by id'),
      await q('select * from attendee_verify_codes where org_id = $1 order by attendee_id'),
      await q('select id, action, actor_user_id from audit_log where org_id = $1 order by id'),
      await q('select id, status, expected_rows, summary from import_batches where org_id = $1 order by id'),
      await q('select * from import_rows where org_id = $1 order by batch_id, row_no'),
      await q('select event_id, kind, hash, updated_at from event_assets where org_id = $1 order by event_id, kind'),
      await q('select event_id, name, hash, created_at from event_fonts where org_id = $1 order by event_id'),
      await q('select id, name, position, hash, updated_at from stage_images where org_id = $1 order by id'),
      await q('select id, kind, name, title, line, position, hash, updated_at from intros where org_id = $1 order by id'),
      await q('select id, label, revoked_at, failed_attempts, locked_until from staff_links where org_id = $1 order by id'),
      await q('select id, link_id, name, expires_at from stations where org_id = $1 order by id'),
      await q('select * from checkin_events where org_id = $1 order by seq'),
      await q('select * from checkin_replays where org_id = $1 order by id'),
      await q('select * from offline_records where org_id = $1 order by device, seq'),
      await q('select event_id, kind, failures, locked_until from self_checkin_failures where org_id = $1 order by event_id, kind, key_hash'),
      await q('select * from prizes where org_id = $1 order by id'),
      await q('select prize_id, hash, updated_at from prize_images where org_id = $1 order by prize_id'),
      await q('select * from draws where org_id = $1 order by seq'),
      await q('select * from draw_actions where org_id = $1 order by id'),
      await q('select * from winners where org_id = $1 order by draw_id, position'),
      await q('select * from quizzes where org_id = $1 order by id'),
      await q('select * from questions where org_id = $1 order by id'),
      await q('select question_id, hash, updated_at from question_images where org_id = $1 order by question_id'),
      await q('select * from quiz_games where org_id = $1 order by id'),
      await q('select * from party_games where org_id = $1 order by id'),
      await q('select * from photo_walls where org_id = $1 order by event_id'),
      await q('select id, status, hash from wall_photos where org_id = $1 order by id'),
      await q('select * from quiz_answers where org_id = $1 order by game_id, idx, attendee_id'),
      await q('select * from cleared_rounds where org_id = $1 order by id'),
      await q('select r.* from cleared_records r join cleared_rounds c on c.id = r.round_id where c.org_id = $1 order by r.tbl, r.part'),
      await q('select * from orders where org_id = $1 order by id'),
      await q('select * from support_grants where org_id = $1 order by id'),
      await q('select * from deletion_log where org_id = $1 order by id'),
    ].join('\n');
  });
}

// 公開的入口要明講為什麼公開；沒列在這裡的 /api 路徑一律必須登入。
const PUBLIC: Record<string, string> = {
  'GET /': '官網首頁：價格表與開放的級距，沒有活動資料（site.test.ts）',
  'GET /guide': '快速上手，固定的文字',
  'GET /guides/fair-draw': '尾牙指南（抽獎），固定的文字',
  'GET /guides/check-in': '尾牙指南（報到），固定的文字',
  'GET /guides/quiz': '尾牙指南（問答），固定的文字',
  'GET /guides/run-sheet': '尾牙指南（流程表），固定的文字',
  'GET /contact': '線上洽詢的空白表單（inquiry.test.ts）',
  'POST /contact': '送出洽詢：只能寫，看不到任何資料；有簽章、次數上限（inquiry.test.ts）',
  'GET /contact/': '轉到沒有斜線的同一頁',
  'GET /terms': '服務條款草稿，固定的文字',
  'GET /privacy': '隱私權政策草稿，固定的文字',
  'GET /data-processing': '個資委託處理說明草稿，固定的文字',
  'GET /guide/': '轉到沒有斜線的同一頁（site.test.ts）',
  'GET /guides/fair-draw/': '轉到沒有斜線的同一頁',
  'GET /guides/check-in/': '轉到沒有斜線的同一頁',
  'GET /guides/quiz/': '轉到沒有斜線的同一頁',
  'GET /guides/run-sheet/': '轉到沒有斜線的同一頁',
  'GET /terms/': '轉到沒有斜線的同一頁',
  'GET /privacy/': '轉到沒有斜線的同一頁',
  'GET /data-processing/': '轉到沒有斜線的同一頁',
  'GET /robots.txt': '給搜尋引擎的規則，固定的文字（site.test.ts）',
  'GET /sitemap.xml': '公開頁的網址清單，只有固定的那幾頁（site.test.ts）',
  'GET /api/health': '健康檢查，不含資料',
  'GET /api/ops/deploy-check': '只回答能不能部署',
  'GET /api/config': '前端要用的公開設定',
  'GET /api/pricing': '官網與下單頁的價格表：只有級距人數、價格、有沒有開放（orders.test.ts）',
  'POST /api/a/:eventCode/session': '參加者用個人碼換憑證（簽章在資料庫驗證，另有測試）',
  'GET /api/look/:eventId': '舞台與手機要畫的主視覺：只有活動名稱、主色、圖片網址（look.test.ts 確認沒有別的）',
  'GET /api/look/:eventId/:file': 'logo 與背景圖本身：會投在大螢幕上，不是機密',
  'POST /api/station/:eventCode/login': '報到站用連結金鑰＋PIN 登入（輸錯鎖定，checkin.test.ts）',
  'POST /api/stage/pair': '舞台要配對碼（不必登入；拿到的碼要控台輸入才有用，stage-pair.test.ts）',
  'POST /api/stage/pair/status': '配對編號＋那台電腦自己的通行碼（通行碼不對什麼都拿不到，stage-pair.test.ts）',
  'GET /api/station/state': '報到站憑證（每個請求都在資料庫確認，連結停用就失效；下面另有跨活動測試）',
  'POST /api/station/checkin': '報到站憑證',
  'POST /api/station/search': '報到站憑證',
  'POST /api/station/cancel': '報到站憑證',
  'POST /api/station/walk-in': '報到站憑證',
  'POST /api/station/prizes': '報到站憑證（別場活動的得獎紀錄找不到，prize-claim.test.ts）',
  'POST /api/station/claim': '報到站憑證（別場活動的兌獎碼、偽造的簽章都擋下，prize-claim.test.ts）',
  'POST /api/station/claim/cancel': '報到站憑證（prize-claim.test.ts）',
  'GET /api/station/pack': '報到站憑證：只給憑證上那場活動的最小名單（station-offline.test.ts；下面另有跨活動測試）',
  'GET /api/station/here': '報到站憑證（station-offline.test.ts）',
  'POST /api/station/sync': '報到站憑證：短編號只在憑證上那場活動裡找人（station-offline.test.ts）',
  'POST /api/a/prizes': '參加者的連線憑證：只讀得到憑證上那個人的得獎紀錄（prize-claim.test.ts）',
  'POST /api/a/:eventCode/gate': '還沒有身分的手機問活動名稱、主視覺、能不能自助報到（self-checkin.test.ts）',
  'POST /api/a/:eventCode/self-checkin': '自助報到：員工編號＋姓名或個人碼，輸錯會暫停（self-checkin.test.ts）',
  'POST /api/live/:eventId/self-qr': '舞台的連線憑證（別場活動、參加者的憑證都擋下，self-checkin.test.ts）',
  'POST /api/live/:eventId/report': '控台或舞台的連線憑證：只能寫入錯誤種類與位置，讀不到東西（onsite-watch.test.ts）',
  'POST /api/station/self-qr': '報到站憑證：只給憑證上那場活動的活動 QR（self-checkin.test.ts）',
  'POST /api/station/logout': '報到站憑證：只能讓自己這張憑證失效（onsite-watch.test.ts）',
  'POST /api/station/report': '報到站憑證：同上（onsite-watch.test.ts）',
  'POST /api/live/:eventId/stage/board': '控台或舞台的連線憑證：配對解除、別場活動、別家公司、參加者的憑證都擋下（draw.test.ts、stage-pair.test.ts）',
  'POST /api/live/:eventId/font': '控台或舞台的連線憑證：配對解除、別場活動、別家公司、參加者的憑證都擋下（company-font.test.ts）',
  'POST /api/live/:eventId/stage/images': '控台或舞台的連線憑證：配對解除、別場活動、別家公司、參加者的憑證都擋下（stage-images.test.ts）',
  'POST /api/live/:eventId/draw/board': '控台的連線憑證（別場活動、舞台與參加者的憑證、離開組織的人都擋下，draw.test.ts）',
  'POST /api/live/:eventId/draw/select': '控台的連線憑證（draw.test.ts）',
  'POST /api/live/:eventId/draw/start': '控台的連線憑證（draw.test.ts）',
  'POST /api/live/:eventId/draw/reveal': '控台的連線憑證（draw.test.ts）',
  'POST /api/live/:eventId/draw/cancel': '控台的連線憑證（別場活動的抽獎、舞台的憑證都擋下，draw-void.test.ts）',
  'POST /api/live/:eventId/draw/void': '控台的連線憑證（別場活動的得獎者、舞台與別家公司的憑證都擋下，draw-void.test.ts）',
  'POST /api/live/:eventId/draw/winners': '控台的連線憑證（draw-void.test.ts）',
  'POST /api/live/:eventId/draw/bonus': '控台的連線憑證（draw-void.test.ts）',
  'POST /api/live/:eventId/award/search': '控台的連線憑證（舞台與別家公司的憑證都擋下，只回這場活動的人，draw-void.test.ts）',
  'POST /api/live/:eventId/award/assign': '控台的連線憑證（別場活動的人、舞台與別家公司的憑證都擋下，draw-void.test.ts）',
  'POST /api/live/:eventId/award/ranks': '控台的連線憑證（別場活動的場次、舞台與別家公司的憑證都擋下，quiz-awards.test.ts）',
  'POST /api/live/:eventId/award/quiz': '控台的連線憑證，而且要是主控（別場活動的場次、舞台與別家公司的憑證都擋下，quiz-awards.test.ts）',
  'POST /api/live/:eventId/quiz/board': '控台的連線憑證（別家公司的憑證、沒有憑證都擋下，quiz.test.ts）',
  'POST /api/live/:eventId/quiz/start': '控台的連線憑證（quiz.test.ts）',
  'POST /api/live/:eventId/award/party-winners': '控台的連線憑證（別家公司、舞台的憑證都擋下，party-award.test.ts）',
  'POST /api/live/:eventId/award/party': '控台的連線憑證，而且要是主控（別場活動的遊戲、別家公司的憑證都擋下，party-award.test.ts）',
  'POST /api/a/photos': '參加者的連線憑證：只讀得到憑證上那個人傳的照片（photos.test.ts）',
  'PUT /api/a/photos': '參加者的連線憑證：只能替憑證上那個人傳照片（photos.test.ts）',
  'POST /api/a/photos/drop': '參加者的連線憑證：只刪得到自己傳的照片（photos.test.ts）',
  'POST /api/live/:eventId/photos/board': '控台的連線憑證（別家公司的憑證、舞台、來賓都擋下，photos.test.ts）',
  'POST /api/live/:eventId/photos/set': '控台的連線憑證，而且要是主控（photos.test.ts）',
  'POST /api/live/:eventId/photos/act': '控台的連線憑證（別場活動的照片動不到，photos.test.ts）',
  'POST /api/live/:eventId/party/board': '控台的連線憑證（別家公司的憑證、舞台、沒有憑證都擋下，party.test.ts）',
  'POST /api/live/:eventId/party/start': '控台的連線憑證（開關、活動狀態、主控權都在資料庫確認，party.test.ts）',
  'POST /api/live/:eventId/party/command': '控台的連線憑證（party.test.ts）',
  'POST /api/live/:eventId/quiz/command': '控台的連線憑證（主控權、活動狀態都在資料庫確認，quiz.test.ts）',
  'POST /api/live/:eventId/quiz/questions': '控台的連線憑證，而且要是主控（舞台與別家公司的憑證都擋下，quiz.test.ts）',
  'POST /api/live/:eventId/quiz/edit': '控台的連線憑證，而且要是主控（舞台與別家公司的憑證都擋下，quiz.test.ts）',
  'POST /api/live/:eventId/quiz/show': '控台的連線憑證，而且要是主控（舞台與別家公司的憑證都擋下，quiz-awards.test.ts）',
  'POST /api/live/:eventId/team/command': '控台的連線憑證（別家公司的憑證、主控權、活動狀態都擋下，quiz-t13.test.ts）',
  'POST /api/live/:eventId/control': '控台的連線憑證（別家公司、舞台的憑證都擋下，control.test.ts）',
  'POST /api/live/:eventId/connections': '控台的連線憑證；只回人數（別家公司、舞台的憑證都擋下，control.test.ts）',
  'POST /api/live/:eventId/control/take': '控台的連線憑證（別家公司、舞台的憑證都擋下，control.test.ts）',
  'POST /api/live/:eventId/offline/pack': '控台的連線憑證，而且要是主控的那台裝置（別家公司、舞台、別台控台都擋下，offline.test.ts）',
  'POST /api/live/:eventId/offline/set': '控台的連線憑證，而且要是主控的那台裝置（offline.test.ts）',
  'POST /api/live/:eventId/offline/synced': '控台的連線憑證；只回這台裝置在這場活動已經入帳到第幾筆（control-sync.test.ts）',
  'POST /api/live/:eventId/offline/upload': '控台的連線憑證，而且要是在這場活動當過主控的那台（沒當過主控的、別家公司的都擋下，control-sync.test.ts）',
  'POST /api/live/:eventId/stage/pair': '控台的連線憑證（別場活動、別家公司、舞台的憑證都擋下，stage-pair.test.ts）',
  'POST /api/live/:eventId/stage/list': '控台的連線憑證（stage-pair.test.ts）',
  'POST /api/live/:eventId/stage/unpair': '控台的連線憑證（別場活動的控台解除不了，stage-pair.test.ts）',
};
// 即時連線在 Workers 環境才跑得起來，由流程測試負責；這裡確認那些測試還在。
const REALTIME: Record<string, string> = {
  'GET /ws/r/:eventId': '控台拿不到別場活動的連線憑證',
  'GET /ws/a/:eventId/:shard': '參加者只能連憑證指定的分片',
};
// 路徑參數要填甲公司的哪一筆資料。出現沒列過的參數名稱時測試會失敗，逼新路徑補上。
const paramOfA = (): Record<string, string> => ({ id: a.eventId, eventId: a.eventId, userId: a.member.id, batch: a.batchId, attendee: a.attendeeId, round: a.clearedId, kind: 'logo', view: 'draw', hash: a.fontHash, introId: a.introId, link: a.linkId, prizeId: a.prizeId, quizId: a.quizId, item: a.reconcileId, questionId: a.questionId, game: a.gameId, order: a.orderId, imageId: a.imageId, key: 't100' });
const paramOverride = (): Record<string, Record<string, string>> => ({
  'DELETE /api/invites/:id': { id: a.inviteId },
  'POST /api/invites/:id/accept': { id: a.inviteId },
  'POST /api/invites/:id/decline': { id: a.inviteId },
});
// 送出去的內容本身都合法，這樣被擋一定是因為權限，不是因為格式。
const DEFAULT_BODY = { name: '乙方的東西', date: '2027-02-01', email: 'someone@example.test', role: 'member' };
const BODY: Record<string, unknown> = {
  'POST /api/events/:id/room-token': { role: 'console' },
  'POST /api/events/:id/retreat': { counts: { checkins: 0, winners: 0, claims: 0, games: 0, photos: 0, any: false }, name: `${MARK}尾牙` },
  'POST /api/events/:id/reconcile/:item': { keep: true },
  'POST /api/events/:id/imports': { fileName: 'x.csv', rows: 1 },
  'PUT /api/events/:id/imports/:batch/rows': { rows: [ROW] },
  'POST /api/events/:id/imports/:batch/preview': { choices: {} },
  'POST /api/events/:id/imports/:batch/apply': { choices: {}, remove: true, rosterVersion: 0 },
  'DELETE /api/events/:id/attendees/:attendee': { name: `${MARK}員工`, employeeNo: 'E001' },
  'PUT /api/events/:id/look': { primary: '#123456' },
  'PUT /api/members/:userId/rights': { edit: false, live: false, undo: true },
  'POST /api/events/:id/staff-links': { label: '乙方的入口' },
  'PUT /api/events/:id/checkin-options': { opensAt: null, walkInLottery: true },
  'PUT /api/events/:id/live-options': { selfCheckin: 'off', welcomeNames: 'full' },
  'POST /api/events/:id/prizes': { name: '乙方的獎', quantity: 1, perDraw: 1, animation: 'slot', rules: {}, version: 1 },
  'PUT /api/events/:id/prizes/:prizeId': { name: '乙方的獎', quantity: 1, perDraw: 1, animation: 'slot', rules: {}, version: 1 },
  'POST /api/events/:id/prizes/eligible': { rules: {} },
  'POST /api/events/:id/quizzes': { name: '乙方的題庫' },
  'PUT /api/events/:id/quizzes/:quizId': { name: '乙方的題庫', version: 2 },
  'PUT /api/events/:id/quizzes/:quizId/questions': { version: 2, questions: [{ kind: 'truefalse', text: '乙方的題目', options: [], answer: 1, limit: 10, points: 'standard' }] },
  'POST /api/events/:id/quizzes/:quizId/copy': {},
  'POST /api/events/:id/order': { tier: 't100', addons: [] },
  'POST /api/events/:id/order/:order/report': { last5: '12345' },
  // 名稱打對（甲公司那場的名稱），被擋一定是因為權限
  'POST /api/events/:id/delete': { confirmName: `${MARK}尾牙`, whole: true },
  'POST /api/events/:id/support': { hours: 24 },
  'POST /api/platform/orgs/:id/discount': { discount: 'ten' },
  'POST /api/platform/alerts/test': {},
  'POST /api/platform/inquiries/:id': { status: 'deleted' },
  'POST /api/platform/site-style': { style: 'box' },
  'POST /api/platform/tiers/:key': { open: true, report: '乙方的報告', rehearsalDate: '2027-01-05' },
};
// 要帶查詢參數才合法的路徑
const QUERY: Record<string, string> = {
  'GET /api/events/:id/cards/groups': '?by=table',
  'GET /api/events/:id/cards': `?by=table&key=${encodeURIComponent('第 1 桌')}`,
};
// 內容不是 JSON 的路徑（上傳圖片）：送一張真的圖
/** 真的字型檔（自家字樣的小檔） */
const FONT = new Uint8Array(readFileSync(new URL('../public/fonts/fafa-sample-poster-1.woff2', import.meta.url)));
const RAW: Record<string, Uint8Array> = { 'PUT /api/events/:id/assets/logo': solidPng([1, 2, 3]), 'PUT /api/events/:id/assets/seatmap': solidPng([1, 2, 3]), 'PUT /api/events/:id/backgrounds/:view': solidPng([1, 2, 3]), 'PUT /api/events/:id/prizes/:prizeId/image': solidPng([1, 2, 3]), 'PUT /api/events/:id/questions/:questionId/image': solidPng([1, 2, 3]) };
const backgroundForm = () => {
  const form = new FormData();
  form.set('bg', new Blob([solidPng([1, 2, 3])]), 'bg.png');
  form.set('small', new Blob([solidPng([3, 2, 1])]), 'small.png');
  return form;
};
const payload = (key: string) => {
  if (key === 'PUT /api/events/:id/background') return { form: backgroundForm() };
  if (key === 'POST /api/events/:id/stage-images') {
    const form = new FormData();
    form.set('name', '乙方的圖');
    form.set('image', new Blob([solidPng([1, 2, 3])]), 'x.png');
    return { form };
  }
  if (key === 'POST /api/events/:id/intros' || key === 'PUT /api/events/:id/intros/:introId') {
    const form = new FormData();
    form.set('kind', 'host');
    form.set('name', '乙方的人');
    return { form };
  }
  if (key === 'PUT /api/events/:id/music') return { body: { intro: a.introId, track: 'starlight' } };
  if (key === 'PUT /api/events/:id/party') return { body: { on: true } };
  if (key === 'PUT /api/events/:id/seats') return { body: { map: { h: 600, r: 40, tables: [{ n: '1', x: 500, y: 200 }], marks: [] }, was: null } };
  if (key === 'PUT /api/events/:id/flow') return { body: { items: [{ id: 'welcome', k: 'welcome' }], was: null } };
  if (key === 'PUT /api/events/:id/intros/order') return { body: { ids: [a.introId] } };
  if (key === 'PUT /api/events/:id/stage-images/order') return { body: { ids: [a.imageId] } };
  // 復原要指定是哪一次匯入：填甲公司真的那一批，被擋才一定是因為權限
  if (key === 'POST /api/events/:id/imports/undo') return { body: { batch: a.batchId } };
  if (key === 'PUT /api/events/:id/prizes/order') return { body: { ids: [a.prizeId] } };
  // 真的字型加上授權確認：被擋才一定是因為權限
  if (key === 'PUT /api/events/:id/font') return { raw: FONT, headers: { 'x-font-licensed': 'yes', 'x-font-name': 'x' } };
  return RAW[key] ? { raw: RAW[key] } : { body: BODY[key] ?? DEFAULT_BODY };
};

const MIDDLEWARE = new Set(['ALL *', 'ALL /*', 'ALL /api/*', 'ALL /api/platform/*']);

function routes() {
  const seen = new Set<string>();
  const list: { key: string; method: string; path: string }[] = [];
  for (const r of app.routes) {
    // 中介層與靜態檔：只有這幾個萬用路徑可以略過。其他用 all() 或萬用字元寫的新入口不會被默默跳過，而是讓測試失敗。
    if (MIDDLEWARE.has(`${r.method} ${r.path}`)) continue;
    if (r.method === 'ALL' || r.path.includes('*')) throw new Error(`${r.method} ${r.path}：請改成明確的方法與路徑，這個測試才掃得到它`);
    const key = `${r.method} ${r.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({ key, method: r.method, path: r.path });
  }
  return list;
}
const protectedRoutes = () => routes().filter((r) => !(r.key in PUBLIC) && !(r.key in REALTIME));
// 平台後台的路徑不屬於任何組織（不看 x-org-id）：不是平台管理員一律 403，下面另外驗
const isPlatform = (r: { path: string }) => r.path.startsWith('/api/platform/');
const orgRoutes = () => protectedRoutes().filter((r) => !isPlatform(r));

function fill(route: { key: string; path: string }): string {
  const over = paramOverride()[route.key] ?? {};
  return route.path.replace(/:([A-Za-z]+)/g, (_m, name: string) => {
    const v = over[name] ?? paramOfA()[name];
    if (!v) throw new Error(`${route.key} 的參數 ${name} 沒有在測試裡登記要填甲公司的哪一筆資料`);
    return v;
  }) + (QUERY[route.key] ?? '');
}

describe('每一個 API 路徑的組織隔離', () => {
  it('路徑清單抓得到東西，而且每一條不是公開就是受保護', () => {
    const all = routes();
    expect(all.length).toBeGreaterThan(15);
    for (const key of [...Object.keys(PUBLIC), ...Object.keys(REALTIME)]) {
      expect(all.map((r) => r.key), `${key} 已經不存在，請從清單移除`).toContain(key);
    }
    for (const r of protectedRoutes()) expect(r.path.startsWith('/api/'), `${r.key} 不在 /api 底下也沒有登記`).toBe(true);
    const e2e = readFileSync(new URL('../../../e2e/t01-flow.spec.ts', import.meta.url), 'utf8')
      + readFileSync(new URL('../../../e2e/t04-members.spec.ts', import.meta.url), 'utf8');
    for (const title of Object.values(REALTIME)) expect(e2e, `流程測試「${title}」不見了`).toContain(title);
  });

  it('沒登入：每一條受保護的路徑都回 401', async () => {
    for (const r of protectedRoutes()) {
      const res = await call(r.method, fill(r), payload(r.key));
      expect(res.status, r.key).toBe(401);
    }
  }, 20_000);

  it('乙公司的人指定甲公司當組織：每一條都被擋，甲公司的資料一筆都沒變', async () => {
    const before = await fingerprintOfA();
    for (const r of orgRoutes()) {
      // 這幾條不看 x-org-id（它們是給「人」的，不屬於哪個組織），下一個測試會驗
      if (['GET /api/me', 'POST /api/orgs', 'POST /api/invites/:id/accept', 'POST /api/invites/:id/decline'].includes(r.key)) continue;
      const res = await call(r.method, fill(r), { user: b.owner, org: a.orgId, ...payload(r.key) });
      expect(res.status, r.key).toBe(403);
      expect(res.text, r.key).not.toContain(MARK);
    }
    expect(await fingerprintOfA()).toBe(before);
  }, 20_000);

  it('乙公司的人在自己的組織裡拿甲公司的編號去試：讀不到、改不了', async () => {
    const before = await fingerprintOfA();
    for (const r of orgRoutes()) {
      const res = await call(r.method, fill(r), { user: b.owner, org: b.orgId, ...payload(r.key) });
      if (r.path.includes(':')) expect(res.status, r.key).toBe(404);
      else expect(res.status, r.key).toBeLessThan(500);
      expect(res.text, r.key).not.toContain(MARK);
      expect(res.text, r.key).not.toContain(a.eventId);
      expect(res.text, r.key).not.toContain(a.inviteEmail);
      expect(res.text, r.key).not.toContain(a.owner.email);
    }
    expect(await fingerprintOfA()).toBe(before);
  }, 20_000);

  it('乙公司的報到站：碰不到甲公司的人，搜尋也找不到；主辦的登入不能當報到站憑證', async () => {
    const before = await fingerprintOfA();
    const ev = await call('POST', '/api/events', { user: b.owner, org: b.orgId, body: { name: '乙的活動', date: '2027-01-22' } });
    const event = ev.json.event as { id: string; code: string };
    const link = (await call('POST', `/api/events/${event.id}/staff-links`, { user: b.owner, org: b.orgId, body: { label: '乙入口' } })).json.link as { url: string; pin: string };
    await call('POST', `/api/events/${event.id}/attendees`, { user: b.owner, org: b.orgId, body: { name: '乙的來賓' } });
    expect((await call('POST', `/api/events/${event.id}/open-checkin`, { user: b.owner, org: b.orgId })).status).toBe(200);
    const key = link.url.split('#k=')[1];
    // 乙的連結拿去甲的活動代碼登入：無效
    expect((await call('POST', `/api/station/${a.eventCode}/login`, { body: { key, pin: link.pin } })).status).toBe(404);
    const token = (await call('POST', `/api/station/${event.code}/login`, { body: { key, pin: link.pin } })).json.token as string;
    const st = (method: string, path: string, body?: unknown) => call(method, path, { body, headers: { authorization: `Station ${token}` } });
    expect((await st('POST', '/api/station/checkin', { id: crypto.randomUUID(), attendee: a.attendeeId })).status).toBe(404);
    expect((await st('POST', '/api/station/cancel', { id: crypto.randomUUID(), attendee: a.attendeeId })).status).toBe(404);
    const found = await st('POST', '/api/station/search', { q: MARK });
    expect(found.json).toEqual({ rows: [], more: false });
    expect((await st('GET', '/api/station/state')).text).not.toContain(MARK);
    // 離線名單與報到狀態也只有自己這一場的
    const pack = await st('GET', '/api/station/pack');
    expect(pack.status).toBe(200);
    expect(pack.text).not.toContain(MARK);
    expect(pack.text).not.toContain(a.attendeeId);
    expect((await st('GET', '/api/station/here')).json.counts).toEqual({ checkedIn: 0, total: 1 });
    // 沒有報到站憑證：每一條都 401
    for (const r of routes().filter((x) => x.path.startsWith('/api/station/') && !x.path.includes(':'))) {
      expect((await call(r.method, r.path, { body: {} })).status, r.key).toBe(401);
      expect((await call(r.method, r.path, { user: b.owner, org: b.orgId, body: {} })).status, r.key).toBe(401);
    }
    expect(await fingerprintOfA()).toBe(before);
  });

  it('不是平台管理員：每一條平台後台的路徑都回 403，不論帶哪個組織；甲公司的資料一筆都沒變', async () => {
    const before = await fingerprintOfA();
    const list = protectedRoutes().filter(isPlatform);
    expect(list.length).toBeGreaterThan(3);
    for (const r of list) {
      for (const org of [a.orgId, b.orgId, undefined]) {
        const res = await call(r.method, fill(r), { user: b.owner, org, ...payload(r.key) });
        expect([res.status, res.json.code], r.key).toEqual([403, 'not_platform_admin']);
        expect(res.text, r.key).not.toContain(MARK);
      }
      // 甲公司自己的擁有者也不是平台管理員
      expect((await call(r.method, fill(r), { user: a.owner, org: a.orgId, ...payload(r.key) })).status, r.key).toBe(403);
    }
    expect(await fingerprintOfA()).toBe(before);
  });

  it('x-org-id 亂填（不是編號、不存在的組織）一律 403', async () => {
    for (const org of ['not-a-uuid', "' or 1=1 --", crypto.randomUUID()]) {
      expect((await call('GET', '/api/events', { user: b.owner, org })).status).toBe(403);
    }
  });
});

describe('成員', () => {
  it('被移除的成員下一個請求就讀寫不到，並通知各場活動的房間切斷他的連線', async () => {
    const org = await makeOrg('移除測試');
    const m = await createUser('m');
    await join(org, m);
    const ev = await call('POST', '/api/events', { user: m, org: org.orgId, body: { name: '活動', date: '2027-01-22' } });
    const eventId = (ev.json.event as { id: string }).id;
    expect((await call('POST', `/api/events/${eventId}/room-token`, { user: m, org: org.orgId, body: { role: 'console' } })).status).toBe(200);

    revoked.length = 0;
    expect((await call('DELETE', `/api/members/${m.id}`, { user: org.owner, org: org.orgId })).status).toBe(200);
    // 每一場都通知到（組織一開始就有的「尾牙test」和它的彩排也算）
    expect(revoked.map((r) => r.eventId).sort()).toEqual(await eventsOf(org.orgId));
    expect(revoked.map((r) => r.eventId)).toContain(eventId);
    expect(revoked.every((r) => r.userId === m.id)).toBe(true);

    expect((await call('GET', '/api/events', { user: m, org: org.orgId })).status).toBe(403);
    expect((await call('GET', `/api/events/${eventId}`, { user: m })).status).toBe(403);
    expect((await call('POST', `/api/events/${eventId}/room-token`, { user: m, org: org.orgId, body: { role: 'console' } })).status).toBe(403);
    const me = await call('GET', '/api/me', { user: m });
    expect(me.json.org).toBeNull();
  });

  it('自己離開組織也會切斷自己的連線', async () => {
    const org = await makeOrg('離開測試');
    const m = await createUser('m');
    await join(org, m);
    const ev = await call('POST', '/api/events', { user: org.owner, org: org.orgId, body: { name: '活動', date: '2027-01-22' } });
    revoked.length = 0;
    expect((await call('POST', '/api/members/leave', { user: m, org: org.orgId })).status).toBe(200);
    expect(revoked.map((r) => r.eventId).sort()).toEqual(await eventsOf(org.orgId));
    expect(revoked.map((r) => r.eventId)).toContain((ev.json.event as { id: string }).id);
    expect(revoked.every((r) => r.userId === m.id)).toBe(true);
    expect((await call('GET', '/api/events', { user: m, org: org.orgId })).status).toBe(403);
  });

  it('一般成員做擁有者才能做的事會被擋，並說明原因', async () => {
    const res = await call('POST', '/api/invites', { user: a.member, org: a.orgId, body: { email: 'x@example.test' } });
    expect(res.status).toBe(403);
    expect(res.json).toMatchObject({ code: 'not_owner', error: '只有組織的擁有者可以做這件事，請找擁有者操作。' });
    expect((await call('DELETE', `/api/members/${a.owner.id}`, { user: a.member, org: a.orgId })).status).toBe(403);
    const list = await call('GET', '/api/members', { user: a.member, org: a.orgId });
    expect(list.status).toBe(200);
    expect(list.json.invites).toEqual([]);
    expect((list.json.members as unknown[]).length).toBe(2);
  });

  it('一個人在兩個組織：用 x-org-id 切換，各自只看到那個組織的活動', async () => {
    const other = await makeOrg('第二家');
    await join(other, a.member);
    await call('POST', '/api/events', { user: other.owner, org: other.orgId, body: { name: '第二家的活動', date: '2027-03-01' } });
    const inA = await call('GET', '/api/events', { user: a.member, org: a.orgId });
    const inOther = await call('GET', '/api/events', { user: a.member, org: other.orgId });
    expect((inA.json.events as { name: string }[]).map((e) => e.name).sort()).toEqual(['尾牙test', `${MARK}尾牙`].sort());
    expect((inOther.json.events as { name: string }[]).map((e) => e.name).sort()).toEqual(['尾牙test', '第二家的活動'].sort());
    // 控台只帶活動編號、不帶組織：兩個組織的活動都換得到憑證
    const evOther = (inOther.json.events as { id: string; name: string }[]).find((e) => e.name === '第二家的活動')!.id;
    for (const id of [a.eventId, evOther]) {
      expect((await call('POST', `/api/events/${id}/room-token`, { user: a.member, body: { role: 'console' } })).status, id).toBe(200);
    }
    const me = await call('GET', '/api/me', { user: a.member, org: other.orgId });
    expect((me.json.org as { id: string }).id).toBe(other.orgId);
    expect((me.json.orgs as unknown[]).length).toBe(2);
    // 審查回歸：打開活動連結時，活動在自己的另一個組織就切過去；不是自己的、亂寫的，都維持原本的組織
    const orgOf = async (event: string) => ((await call('GET', `/api/me?event=${event}`, { user: a.member, org: other.orgId })).json.org as { id: string }).id;
    expect(await orgOf(a.eventId)).toBe(a.orgId);
    expect(await orgOf(evOther)).toBe(other.orgId);
    expect(await orgOf(b.eventId)).toBe(other.orgId);
    expect(await orgOf('x')).toBe(other.orgId);
  });

  it('受邀的人登入後看得到邀請（含組織名稱），別人看不到', async () => {
    const org = await makeOrg('邀請測試公司');
    const invitee = await createUser('invitee');
    await call('POST', '/api/invites', { user: org.owner, org: org.orgId, body: { email: invitee.email } });
    const mine = await call('GET', '/api/me', { user: invitee });
    expect((mine.json.invites as { orgName: string }[]).map((i) => i.orgName)).toEqual(['邀請測試公司']);
    expect((await call('GET', '/api/me', { user: b.owner })).json.invites).toEqual([]);
  });
});

describe('操作紀錄', () => {
  it('主辦看得到成員異動，匯出的 CSV 有中文動作名稱，匯出本身也留紀錄', async () => {
    const list = await call('GET', '/api/audit', { user: a.owner, org: a.orgId });
    expect(list.status).toBe(200);
    const entries = list.json.entries as { label: string; actor: string; at: string }[];
    expect(entries.map((e) => e.label)).toEqual(expect.arrayContaining(['建立組織', '邀請成員', '加入組織', '建立活動']));
    expect(entries.find((e) => e.label === '加入組織')!.actor).toBe(a.member.email);

    const csv = await call('GET', '/api/audit/export', { user: a.owner, org: a.orgId });
    expect(csv.status).toBe(200);
    expect(csv.headers.get('content-type')).toContain('text/csv');
    expect(csv.text.startsWith('\uFEFF時間（台北）,動作,操作人,對象')).toBe(true);
    expect(csv.text).toContain('邀請成員');
    const after = await call('GET', '/api/audit', { user: a.owner, org: a.orgId });
    expect((after.json.entries as { label: string }[])[0]!.label).toBe('匯出操作紀錄');
  });
});

describe('審查補的規則', () => {
  it('一般成員不能看或匯出操作紀錄', async () => {
    for (const path of ['/api/audit', '/api/audit/export']) {
      const res = await call('GET', path, { user: a.member, org: a.orgId });
      expect(res.status, path).toBe(403);
      expect(res.json.code, path).toBe('not_owner');
    }
  });

  it('用別的組織或不存在的活動編號篩選操作紀錄：一律 404，而且不留下任何紀錄', async () => {
    const evB = await call('POST', '/api/events', { user: b.owner, org: b.orgId, body: { name: '乙的活動', date: '2027-02-02' } });
    const eventOfB = (evB.json.event as { id: string }).id;
    const before = await fingerprintOfA();
    for (const event of [eventOfB, crypto.randomUUID()]) {
      for (const path of ['/api/audit', '/api/audit/export']) {
        const res = await call('GET', `${path}?event=${event}`, { user: a.owner, org: a.orgId });
        expect(res.status, `${path} ${event}`).toBe(404);
      }
    }
    expect(await fingerprintOfA()).toBe(before);
    // 自己的活動可以
    expect((await call('GET', `/api/audit/export?event=${a.eventId}`, { user: a.owner, org: a.orgId })).status).toBe(200);
  });

  it('控台的連線憑證帶使用者編號與簽發時間，簽發時間不晚於請求開始', async () => {
    const t0 = Math.floor(Date.now() / 1000);
    const res = await call('POST', `/api/events/${a.eventId}/room-token`, { user: a.owner, org: a.orgId, body: { role: 'console' } });
    const payload = JSON.parse(Buffer.from((res.json.token as string).split('.')[0]!, 'base64url').toString()) as { u: string; i: number; x: number };
    expect(payload.u).toBe(a.owner.id);
    expect(payload.i).toBeGreaterThanOrEqual(t0);
    expect(payload.i).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
    expect(payload.x - payload.i).toBe(600);
  });

  it('操作紀錄看得出對誰做的；人離開後只顯示編號，不顯示信箱', async () => {
    const org = await makeOrg('對象測試');
    const m = await createUser('m');
    await join(org, m);
    await call('DELETE', `/api/members/${m.id}`, { user: org.owner, org: org.orgId });
    const list = await call('GET', '/api/audit', { user: org.owner, org: org.orgId });
    const removed = (list.json.entries as { label: string; actor: string; target: string | null }[]).find((e) => e.label === '移除成員')!;
    expect(removed.actor).toBe(org.owner.email);
    expect(removed.target).toBe(`已離開的成員（${m.id.slice(0, 8)}）`);
    expect(list.text).not.toContain(m.email);
    const csv = await call('GET', '/api/audit/export', { user: org.owner, org: org.orgId });
    expect(csv.text).not.toContain(m.email);
    expect(csv.text).toContain(`已離開的成員（${m.id.slice(0, 8)}）`);
    // 細節欄也不能把完整的使用者編號帶出去
    expect(csv.text).not.toContain(m.id);
    expect(csv.text).toContain('角色：member');
  });

  it('組織有很多場活動時，移除成員只通知日期最近的 30 場（其餘靠房間自己定期確認）', async () => {
    const org = await makeOrg('很多活動');
    const m = await createUser('m');
    await join(org, m);
    await asAdmin((c) => c.query(
      "insert into events (org_id, code, name, event_date) select $1, 't' || substr(md5(random()::text), 1, 10), '活動' || g, date '2031-06-01' + g from generate_series(1, 40) g", [org.orgId]));
    revoked.length = 0;
    const res = await call('DELETE', `/api/members/${m.id}`, { user: org.owner, org: org.orgId });
    expect(res.json).toMatchObject({ ok: true, notClosed: 0 });
    // 通知到的正是日期離今天最近的 30 場
    const nearest = await asAdmin(async (c) => (await c.query(
      "select id from events where org_id = $1 order by event_date limit 30", [org.orgId])).rows.map((r) => r.id as string));
    expect(revoked.map((r) => r.eventId).sort()).toEqual(nearest.sort());
    expect(revoked.every((r) => r.userId === m.id)).toBe(true);
  });
});

describe('參加者換憑證的次數限制', () => {
  it('超過限制回 429 並請手機稍後重試；限制器壞掉時放行', async () => {
    const secret = await asApp({ userId: a.owner.id, orgId: a.orgId }, async (c) =>
      new Uint8Array((await c.query('select app.event_secret_in_org($1) as s', [a.eventId])).rows[0].s));
    const code = await signPersonalCode(secret, 1, 1);
    const post = (headers: Record<string, string> = {}) =>
      app.request(`/api/a/${a.eventCode}/session`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ code }) }, env());

    limiter.keys.length = 0;
    expect((await post({ 'cf-connecting-ip': '203.0.113.9' })).status).toBe(200);
    // 只看來源 IP：換活動代碼不能換到新的額度
    expect(limiter.keys).toEqual(['203.0.113.9']);

    limiter.allows = false;
    const blocked = await post();
    limiter.allows = true;
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBe('5');
    expect(((await blocked.json()) as { code: string }).code).toBe('rate_limited');

    const broken = { ...env(), SESSION_LIMITER: { limit: async () => { throw new Error('壞了'); } } as unknown as RateLimit };
    const res = await app.request(`/api/a/${a.eventCode}/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) }, broken);
    expect(res.status).toBe(200);
  });
});
