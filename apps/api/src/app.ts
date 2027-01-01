import { withTimeout } from './shard-core.js';
import { NEAR, askNear, fromFront } from './near.js';
import { HSTS, securityHeaders } from './page-files.js';
import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import {
  ASSET_MAX_BYTES, ASSET_MAX_SIDE, auditActionLabel, BG_VIEWS, buildLook, INTRO_PHOTO_MAX_BYTES, INTRO_PHOTO_MAX_SIDE, checkRosterRow, containsTwId, DEMO_DAYS_AHEAD, DEMO_HERE, DEMO_INTROS, DEMO_NAME, DEMO_PRIZES, DEMO_QUIZ, DEMO_ROSTER, deployBlockReason, imageSize, MAX_SHARDS,
  maskName, normalizeHex, publicLook, INTRO_KINDS, INTRO_MAX, STAGE_IMAGE_NAME_MAX, THEMES, WINNER_SHOWS, PRIZE_TYPES, VALUE_BASES, VOID_REASON_LABELS, CANCEL_REASONS, CANCEL_REASON_LABELS, ROSTER_BATCH, ROSTER_MAX_ROWS, shardCount, shardFor, signPersonalCode, signRoomToken, secretFromString,
  sniffImage, parsePersonalCode, personalCodeFromScan, taipeiDateTime, toCsv, CATEGORY_LABELS,
  SELF_PASS_SECONDS, SELF_QR_STEP_SECONDS, selfQrCode, selfQrStep, selfQrValid, signSelfPass, verifySelfPass, verifyRoomToken,
  parseRules, PRIZE_ANIMATIONS, PRIZE_IMAGE_MAX_BYTES, PRIZE_IMAGE_MAX_SIDE,
  checkQuestion, checkTeams, MAX_QUESTIONS, QUIZ_COMMANDS, RANK_VIEWS, type QuizCommand, type RankView, type Question, type TeamCommand,
  STATION_DEVICE, parseStationRecord, recordIntact,
  controlDeviceTag, controlIntact, parseControlRecord, readControlFile, replayTeamRows, syncKeyBytes, type ControlRecord,
  ADDONS, EARLY_BIRD_END, isAddon, isListed, ORG_DISCOUNTS, SELF_ORDER_MAX, tierOf, TRANSFER_INFO, type OrgDiscount, type TierKey,
} from '@fafa/core';
import type { DrawPrize, DrawView, DrawWinner, QuizView, StageBoard } from '@fafa/protocol';
import type { GameQuestion } from './quiz-room.js';
import type { PartyCommandResult, QuizCommandResult, QuizEditResult, QuizQuestions, QuizShowResult, QuizStartResult, TeamCommandResult } from './room.js';
import { quizExportTable, type ExportData } from './quiz-export.js';
import { stageImageUrl, VOID_REASONS, type StageImage, type StageIntro } from '@fafa/protocol';
import { isBuiltIn, MUSIC_SPOTS, toMusicSettings } from '@fafa/core';
import type { AssetKind, EventSummary, RosterRow, RulePrize } from '@fafa/core';
import { AUTO_REVEAL_MAX, AUTO_REVEAL_MIN, autoRevealOf, autoRevealSeconds, DRAW_RULES_MAX_CHARS, DRAW_RULES_MAX_LINES, drawRulesLines, normalizeClaimNote, normalizeStageFont, parseStageLayout, parseStageTexts, normalizeDrawRules } from '@fafa/core';
import { FONT_FILE_MAX_BYTES, FONT_PROBLEMS, fontName, readFontFile } from '@fafa/core';
import { AssetCache } from './asset-cache.js';
import type { Env } from './env.js';
import { DEMO_PICTURES } from './demo-pictures.js';
import { clock } from './clock.js';
import { AuthUnavailable, getUser, type AuthUser } from './auth.js';
import { queryOnce, withTx, type Query } from './db.js';
import { ARTICLES, articlePage } from './site/articles.js';
import { guidePage } from './site/guide.js';
import { homePage } from './site/home.js';
import { notFoundPage, type Html } from './site/layout.js';
import { indexable, robotsTxt, siteAt, SITE_PATHS, sitemapXml, type Site } from './site/seo.js';
import { dataProcessingPage, privacyPage, termsPage } from './site/legal.js';
import { siteCache } from './site/cache.js';
import { toFlow } from '@fafa/core/flow';
import { PHOTO_LIMITS, photoProblem, toPhotoSetup } from '@fafa/core/photo-wall';
import { isPartyKind, PARTY_COMMANDS, toPartyOptions, type PartyCommand, type PartyKind } from '@fafa/core/party';
import { guestSeats, seatGaps, toSeatMap, type SeatLabel } from '@fafa/core/seats';
import { DEFAULT_SITE_STYLE, isSiteStyle } from '@fafa/core/site-style';
import { alertsView, sendTest } from './alerts.js';
import { FASTEST_MS, mailSetup, newTicket, readInquiry, readTicket, sourceKey, sourceOf, type Draft } from './inquiry.js';
import { CONTACT } from './site/contact.js';
import { contactPage, type ContactState } from './site/contact-page.js';
import { recordError } from './errors.js';
import { buildWatch, holderState, cleanReport, type RoomDevice, type WatchRow } from './watch.js';
import { NO_EVENT, RULE_ERRORS } from './messages.js';
import { routePath } from 'hono/route';
import { introOf, ROOM_TOKEN_SECONDS, type IntroRow } from './room-rules.js';

interface OrgRef {
  id: string;
  name: string;
  role: 'owner' | 'member';
  /** 擁有者給這個人的三個開關（AC-ONE-14）：改設定、控制現場、退回並清除 */
  rights: Rights;
}
interface Rights { edit: boolean; live: boolean; undo: boolean }
/** startedAt：請求開始的時間（epoch 秒），在確認成員資格之前就取，簽連線憑證時當簽發時間 */
type Vars = { user: AuthUser; org: OrgRef; startedAt: number };
export const app = new Hono<{ Bindings: Env; Variables: Vars }>();

/** 安全標頭（AC-OPS-08）。WebSocket 升級的回應不能改標頭，直接放行。 */
app.use('*', async (c, next) => {
  await next();
  if (c.res.status === 101) return;
  const res = new Response(c.res.body, c.res);
  for (const [k, v] of Object.entries(securityHeaders(c.env.SUPABASE_URL))) res.headers.set(k, v);
  if (new URL(c.req.url).protocol === 'https:') res.headers.set('strict-transport-security', HSTS);
  if (c.env.NEAR_DB) res.headers.set(NEAR, '1');
  c.res = res;
});

// 要查資料庫的 API 轉給靠近資料庫的那一份（near.ts）
app.use('*', async (c, next) => fromFront(c) ?? (c.req.path.startsWith('/api/') ? await askNear(c) : null) ?? next());

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function err(message: string, status: 400 | 401 | 403 | 404 | 409 | 413 | 429, code?: string) {
  return Response.json({ error: message, ...(code ? { code } : {}) }, { status });
}

function ruleError(e: unknown): Response | null {
  const m = /^fafa:([a-z_]+)$/.exec((e as { message?: string })?.message ?? '');
  const hit = m && RULE_ERRORS[m[1]!];
  return hit ? err(hit[0], hit[1], m![1]) : null;
}

/**
 * 資料庫自己擋下來的寫入（資料表的檢查、不重複的限制、格式轉換失敗）：回給使用者看得懂的訊息，不是 500。
 * 正常情況 API 會先檢查過，這裡是最後一道。
 */
function dataError(e: unknown, duplicate: string): Response | null {
  const code = (e as { code?: string })?.code ?? '';
  if (code === '23505') return err(duplicate, 409, 'duplicate');
  if (code === '23514' || code.startsWith('22') || code === '21000') return err('資料格式不正確，或含有系統不收的內容（例如身分證字號）。請修正後再試一次。', 400, 'bad_data');
  return null;
}

/** 有報到紀錄的人不能從名單刪掉（資料庫在交易結束時擋下）。 */
function checkedInError(e: unknown, message: string): Response | null {
  const pe = e as { code?: string; constraint?: string };
  return pe?.code === '23503' && pe.constraint === 'checkin_events_attendee_fk' ? err(message, 409, 'checked_in') : null;
}

/** 讀請求內容，邊讀邊算大小：超過上限就停，不會先把整包讀進記憶體才發現太大。 */
async function readCapped(c: Context, max: number, tooLarge: string): Promise<Uint8Array> {
  const fail = () => new HTTPException(413, { res: err(tooLarge, 413, 'too_large') });
  const declared = Number(c.req.header('content-length') ?? '0');
  if (declared > max) throw fail();
  const reader = c.req.raw.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw fail();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.byteLength; }
  return out;
}

/** JSON 請求內容：一定是一個物件（不是的話當成空的，後面的欄位檢查會擋下）；有大小上限。 */
async function jsonBody(c: Context, max = 64 * 1024): Promise<Record<string, unknown>> {
  const bytes = await readCapped(c, max, '送出的資料太大了。');
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** 真的有這一天（JavaScript 會把 2 月 30 日自動算成 3 月 2 日，不能只看解析有沒有成功）。 */
function isRealDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const d = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === date && date >= '2000-01-01' && date <= '2100-12-31';
}

function randomEventCode(): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

async function roomToken(env: Env, payload: Parameters<typeof signRoomToken>[1]): Promise<string> {
  return signRoomToken(secretFromString(env.ROOM_SECRET), payload);
}

function personalLink(origin: string, eventCode: string, code: string): string {
  return `${origin}/a/${eventCode}?openExternalBrowser=1#t=${code}`;
}

// ---------------------------------------------------------------- 公開
// version：部署時帶進來的 commit，讓部署腳本確認線上真的是這一版（AC-OPS-02）。
// deploy：這一次部署的配對碼。還原資料庫後重新部署時 commit 沒變，要靠它分辨是不是新的那一次
app.get('/api/health', (c) => c.json({ ok: true, version: c.env.BUILD_COMMIT ?? null, deploy: c.env.DEPLOY_PAIR ?? null }));

/** 部署前檢查：只回答能不能部署，不透露是哪場活動。 */
app.get('/api/ops/deploy-check', async (c) => {
  // 結果暫存 15 秒，避免被人拿來一直開資料庫連線。
  const cache = (globalThis as { caches?: { default?: Cache } }).caches?.default;
  const key = new Request(new URL(`/api/ops/deploy-check?${c.env.DEPLOY_PAIR ?? ''}`, c.req.url).toString());
  const hit = await cache?.match(key);
  if (hit) return hit;
  const rows = await withTx(c.env, {}, (q) =>
    q<{ status: string; event_date: string; starts_at: Date | null }>(
      'select status, event_date::text as event_date, starts_at from app.deploy_window_events()',
    ),
  );
  const events = rows.map((r) => ({
    status: r.status,
    eventDate: r.event_date,
    startsAt: r.starts_at ? new Date(r.starts_at) : null,
  }));
  const blocked = deployBlockReason(events, new Date()) !== null;
  // 對外只說能不能部署，不說明是哪一種情況
  // version：部署後讀回靠它分辨這是新版答的，還是部署前留在暫存裡的
  const res = c.json({ ok: !blocked, reason: blocked ? '有活動進行中或即將開始' : null, version: c.env.BUILD_COMMIT ?? null, deploy: c.env.DEPLOY_PAIR ?? null });
  res.headers.set('cache-control', 'public, max-age=15');
  if (cache) c.executionCtx.waitUntil(cache.put(key, res.clone()));
  return res;
});

/** 沒有被處理的錯誤：寫進錯誤紀錄（只有種類與代碼，見 errors.ts），回通用訊息。 */
// API 的回應多半有個資：沒有自己指定快取方式的，一律不讓瀏覽器或中間的伺服器留下來
app.use('/api/*', async (c, next) => {
  await next();
  if (c.res.status !== 101 && !c.res.headers.has('cache-control')) c.res.headers.set('cache-control', 'no-store');
});

/** 資料庫說文字編碼不對（22021）、JSON 裡有存不了的字元（22P05） */
const BAD_TEXT = ['22021', '22P05'];

app.onError((e, c) => {
  if (e instanceof HTTPException) return e.getResponse();
  // 內容裡有資料庫存不了的字元（例如 NUL）：是送來的資料不對，不是系統錯誤
  if (BAD_TEXT.includes((e as { code?: string }).code ?? '')) return err('內容含有系統不收的字元，請刪掉後再試一次。', 400, 'bad_data');
  // 路徑存路由樣板（例如 /api/events/:id/search），不存實際網址：網址裡可能有活動代碼或其他資料
  let where = 'unknown';
  try { where = routePath(c) || 'unknown'; } catch { /* 沒對到路由 */ }
  let eventId: string | undefined;
  // 控台、舞台的路徑用 :eventId；兩種都認，系統通知才說得出是哪一場
  try { eventId = c.req.param('id') ?? c.req.param('eventId'); } catch { /* 沒有 :id */ }
  const p = recordError(c.env, 'api', where, e, eventId);
  try { c.executionCtx.waitUntil(p); } catch { void p; }
  return c.json({ error: '系統忙碌，請稍後再試。' }, 500);
});

// 公開而且幾乎不變：瀏覽器留 5 分鐘，之後先用手上的、背景再拿新的
app.get('/api/config', (c) =>
  c.json({ supabaseUrl: c.env.SUPABASE_URL, supabasePublishableKey: c.env.SUPABASE_PUBLISHABLE_KEY }, 200, { 'cache-control': 'public, max-age=300, stale-while-revalidate=86400' }),
);

/** 參加者用個人碼換連線憑證。個人碼放在請求內容，不放網址，所以不會進存取紀錄。 */
app.post('/api/a/:eventCode/session', async (c) => {
  const body = (await jsonBody(c, 4096)) as { code?: unknown };
  const code = typeof body?.code === 'string' ? body.code : '';
  const parsed = parsePersonalCode(code);
  if (!parsed) return err('這個 QR 無法辨識，請到報到站請工作人員協助。', 400);

  // 次數限制（AC-OPS-08）。限制器本身出問題時放行並記錄：活動當天寧可少一層保護，也不能讓全場進不來。
  // 只看來源 IP：把活動代碼算進去的話，換個代碼就能繞過。
  const eventCode = c.req.param('eventCode').slice(0, 32);
  const source = c.req.header('cf-connecting-ip') ?? 'unknown';
  const allowed = await c.env.SESSION_LIMITER.limit({ key: source }).then(
    (r) => r.success,
    (e: unknown) => {
      console.error(JSON.stringify({ at: 'limiter_failed', message: String((e as Error)?.message ?? e).slice(0, 200) }));
      return true;
    },
  );
  if (!allowed) {
    return Response.json({ error: '現在人數較多，請稍等幾秒，畫面會自動重試。', code: 'rate_limited' }, { status: 429, headers: { 'retry-after': '5' } });
  }

  // 簽章在資料庫內驗證（app.attendee_session），活動金鑰不會傳到 Worker。
  // 不需要組織身分，用單一查詢（少三趟來回）。
  const [found] = await queryOnce<{ event_id: string; event_name: string; attendee_id: string; attendee_name: string; table_label: string | null; roster_size: number; shard_count: number | null; look: LookRow; prizes: unknown[]; cv: number; seats: unknown; seat_no: string | null; checked_in: boolean; self_checkin: string; status: string; round: number }>(
    c.env,
    `select s.*, v.cv, app.event_round(s.event_id) as round, app.seats_shown(s.event_id) as seats, app.attendee_seat(s.attendee_id) as seat_no, app.attendee_prizes(s.event_id, s.attendee_id, v.cv) as prizes
     from app.attendee_session($1, $2, $3) s, lateral (select app.attendee_code_version(s.attendee_id) as cv) v`,
    [eventCode, parsed.shortId, parsed.sig],
  );
  if (!found) return err('這個 QR 無效或已重新產生，請到報到站請工作人員協助。', 404);

  // 開放報到之後分片數是固定的（design.md 5.2），同一個人整場都落在同一片；還沒開放（彩排、測試）時依目前名單人數估算。
  const shard = shardFor(found.attendee_id, found.shard_count ?? shardCount(found.roster_size));
  const token = await roomToken(c.env, {
    e: found.event_id,
    r: 'attendee',
    a: found.attendee_id,
    v: found.cv,
    s: shard,
    x: Math.floor(Date.now() / 1000) + ROOM_TOKEN_SECONDS,
  });
  return c.json({
    token,
    eventId: found.event_id,
    eventName: found.event_name,
    shard,
    you: { name: found.attendee_name, table: found.table_label, ...(found.seat_no ? { seat: found.seat_no } : {}) },
    // 座位圖：只有桌名與位置，沒有其他人的資料（AC-SEA-04）
    seats: guestSeats(found.seats),
    checkedIn: found.checked_in,
    selfCheckin: found.self_checkin,
    checkin: checkinPhase(found.status),
    round: found.round,
    look: publicLook(buildLook(found.event_id, found.look)),
    prizes: found.prizes ?? [],
  });
});

/**
 * 我得了什麼獎（含兌獎碼）。用連線時拿到的憑證確認是本人：兌獎碼只給得獎者自己的手機。
 * 揭曉、作廢、領取之後，房間會通知當事人的手機來這裡重讀一次。
 */
app.post('/api/a/prizes', async (c) => {
  const raw = /^Room (\S{20,600})$/.exec(c.req.header('authorization') ?? '')?.[1];
  const token = raw ? await verifyRoomToken(secretFromString(c.env.ROOM_SECRET), raw, Math.floor(Date.now() / 1000)) : null;
  if (!token || token.r !== 'attendee' || !token.a || !UUID.test(token.a) || !UUID.test(token.e) || !INT4(token.v)) return err('請重新整理頁面。', 401, 'bad_token');
  // 個人碼重新產生（或這個人被刪掉）之後，還沒過期的舊憑證也讀不到：手機會拿個人碼重新換身分，舊的個人碼換不到
  // claim：主辦自訂的領獎說明（沒寫是 null）。主辦可能在手機打開之後才改，跟著得獎紀錄一起給最新的
  const [row] = await queryOnce<{ v: unknown[] | null; claim: unknown }>(c.env, "select app.attendee_prizes($1, $2, $3) as v, (select look->'claim' from app.event_look($1)) as claim", [token.e, token.a, token.v]);
  if (!row?.v) return err('請重新整理頁面。', 401, 'bad_token');
  return noStore(c.json({ prizes: row.v, claim: normalizeClaimNote(row.claim ?? null) ?? null }));
});

// ---------------------------------------------------------------- 照片牆（手機，AC-GAM-15）
/** 手機的連線憑證；不是來賓的、過期的是 null */
async function guestToken(c: Context<{ Bindings: Env; Variables: Vars }>): Promise<{ e: string; a: string; v: number } | null> {
  const raw = /^Room (\S{20,600})$/.exec(c.req.header('authorization') ?? '')?.[1];
  const token = raw ? await verifyRoomToken(secretFromString(c.env.ROOM_SECRET), raw, Math.floor(Date.now() / 1000)) : null;
  return token && token.r === 'attendee' && token.a && UUID.test(token.a) && UUID.test(token.e) && INT4(token.v) ? { e: token.e, a: token.a, v: token.v } : null;
}
const photoHash = async (bytes: Uint8Array): Promise<string> =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)).slice(0, 8), (b) => b.toString(16).padStart(2, '0')).join('');
const NO_TOKEN = () => err('請重新整理頁面。', 401, 'bad_token');
/** 跑一個手機的照片函式；changed：成功後通知房間 */
async function photoCall(c: Context<{ Bindings: Env; Variables: Vars }>, token: { e: string; a: string; v: number }, sql: string, more: unknown[], changed: boolean): Promise<Response> {
  let v: Record<string, unknown> | null | undefined;
  try {
    v = (await queryOnce<{ v: Record<string, unknown> | null }>(c.env, sql, [token.e, token.a, token.v, ...more]))[0]?.v;
  } catch (e) {
    const known = ruleError(e);
    if (known) return known;
    throw e;
  }
  if (!v) return NO_TOKEN();
  if (changed) photosChanged(c, token.e);
  return noStore(c.json(v));
}
function photosChanged(c: Context<{ Bindings: Env; Variables: Vars }>, eventId: string): void {
  // 拿掉的照片不能留在大螢幕：房間沒回應就再試（還是沒有的話，開著的控台會發現對不上再通知一次）
  later(c, (async () => {
    for (let i = 0; ; i++) {
      try { await roomCall(c, eventId, (room) => room.photosChanged(eventId) as Promise<void>, 10_000); return; } catch (e) { if (i >= 2) throw e; }
      await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
    }
  })());
}
/** 我傳過的照片、還能傳幾張 */
app.post('/api/a/photos', async (c) => {
  const token = await guestToken(c);
  return token ? photoCall(c, token, 'select app.photo_mine($1, $2, $3) as v', [], false) : NO_TOKEN();
});
/** 傳一張：內容就是圖檔。手機先縮小、重存過；沒處理過的不收 */
app.put('/api/a/photos', async (c) => {
  const token = await guestToken(c);
  if (!token) return NO_TOKEN();
  const ok = await c.env.SESSION_LIMITER.limit({ key: `photo:${token.a}` }).then((r) => r.success, () => true);
  if (!ok) return busy();
  const bytes = await readCapped(c, PHOTO_LIMITS.bytes, RULE_ERRORS.photo_size![0]);
  const bad = photoProblem(bytes);
  if (bad) { const e = RULE_ERRORS[`photo_${bad}`]!; return err(e[0], e[1], `photo_${bad}`); }
  return photoCall(c, token, "select app.photo_add($1, $2, $3, decode($4, 'base64'), $5) as v", [toBase64(bytes), await photoHash(bytes)], true);
});
app.post('/api/a/photos/drop', async (c) => {
  const token = await guestToken(c);
  if (!token) return NO_TOKEN();
  const body = await jsonBody(c, 1024);
  if (typeof body.id !== 'string' || !UUID.test(body.id)) return err(RULE_ERRORS.photo_gone![0], 404, 'photo_gone');
  const res = await photoCall(c, token, 'select app.photo_drop($1, $2, $3, $4) as v', [body.id], true);
  assetCache.purge(`${token.e}/photo-${body.id}`);
  return res;
});

// ---------------------------------------------------------------- 自助報到（AC-CHK-04）
// 員工編號、姓名、驗證碼、個人碼、動態 QR 的短碼、手機識別碼都放在請求內容，不放網址。

/** 活動現在能不能報到：還沒開放、開放中、已結束。 */
function checkinPhase(status: string): 'before' | 'open' | 'closed' {
  return status === 'draft' ? 'before' : status === 'ended' || status === 'readonly' ? 'closed' : 'open';
}

const DEVICE_ID = /^[A-Za-z0-9_-]{16,64}$/;

/**
 * 自助報到的次數限制算在「這支手機」上，不看網路位址（AC-CHK-04）：全場幾千人共用同一個 Wi-Fi 出口，
 * 用位址算的話大家會互相擠掉。沒有帶手機識別碼的請求（不是我們的頁面送的）才用位址。
 */
async function selfAllowed(c: Context<{ Bindings: Env; Variables: Vars }>, eventCode: string, device: unknown): Promise<boolean> {
  const key = typeof device === 'string' && DEVICE_ID.test(device)
    ? `self:${eventCode}:${device}`
    : `self-ip:${c.req.header('cf-connecting-ip') ?? 'unknown'}`;
  return c.env.SESSION_LIMITER.limit({ key }).then(
    (r) => r.success,
    (e: unknown) => {
      console.error(JSON.stringify({ at: 'limiter_failed', message: String((e as Error)?.message ?? e).slice(0, 200) }));
      return true;
    },
  );
}

/** 回應送出之後繼續做的事（通知房間更新人數）；做不成只記錄，不影響已經寫入的報到。 */
function later(c: Context, work: Promise<unknown>): void {
  const safe = work.catch((e: unknown) => console.error(JSON.stringify({ at: 'notify_failed', message: String((e as Error)?.message ?? e).slice(0, 200) })));
  try {
    c.executionCtx.waitUntil(safe);
  } catch {
    // 測試環境沒有 executionCtx：讓它自己跑完
  }
}

/** 重掃一次對帳。資料庫剛好忙（上鎖衝突、連線失敗）時隔一下再試；三次都不行才放棄並記錯誤：漏掉的話，重複中獎、名額超出不會列出來。 */
function rescan(c: Context<{ Bindings: Env; Variables: Vars }>, eventId: string): void {
  later(c, (async () => {
    for (let n = 1; ; n++) {
      try {
        await queryOnce(c.env, 'select app.reconcile_rescan($1) as v', [eventId]);
        return;
      } catch (e) {
        if (n >= 3) throw e;
        await new Promise((r) => setTimeout(r, 150 * n));
      }
    }
  })());
}

/** 對帳或補傳取消、作廢了這幾輪：舞台正停在其中一輪時跟著換（取消的收掉轉動畫面，作廢的更新名單）；停在別的畫面就不動。 */
async function refreshStageDraws(c: Context<{ Bindings: Env; Variables: Vars }>, eventId: string, draws: string[]): Promise<void> {
  if (draws.length === 0) return;
  const stub = c.env.EVENT_ROOM.get(c.env.EVENT_ROOM.idFromName(eventId), { locationHint: 'apac' });
  const showing = await stub.drawShowing(eventId) as string | null;
  if (!showing || !draws.includes(showing)) return;
  const [row] = await queryOnce<{ v: { seq: string | number; cancelled: boolean; view: RevealedRow | null } | null }>(c.env, 'select app.draw_view($1, $2) as v', [eventId, showing]);
  if (row?.v?.cancelled) await stageDraw(c, eventId, null, Number(row.v.seq), showing);
  else if (row?.v?.view) await stageDraw(c, eventId, revealedView(eventId, row.v.view), undefined, undefined, undefined, showing);
}

/** 通知這場活動的房間：報到人數變了；who 是當事人（他的手機會收到「你已報到」）。 */
function checkinChanged(c: Context<{ Bindings: Env; Variables: Vars }>, eventId: string, who?: string): void {
  const stub = c.env.EVENT_ROOM.get(c.env.EVENT_ROOM.idFromName(eventId), { locationHint: 'apac' });
  later(c, stub.checkinChanged(eventId, who));
}

/** 通知這幾位參加者的手機：得獎狀態有變（中獎、作廢、領取），請重讀一次。不帶任何內容。 */
function prizeChanged(c: Context<{ Bindings: Env; Variables: Vars }>, eventId: string, who: string[]): void {
  if (who.length === 0) return;
  const stub = c.env.EVENT_ROOM.get(c.env.EVENT_ROOM.idFromName(eventId), { locationHint: 'apac' });
  later(c, stub.prizeChanged(eventId, who));
}

/** 全螢幕圖片的清單變了：請開著的控台與舞台重讀。gone 是剛刪掉的那一張，舞台正在顯示它就回到待機。 */
function imagesChanged(c: Context<{ Bindings: Env; Variables: Vars }>, eventId: string, gone?: string, twin?: Twin): void {
  const tell = (id: string, item?: string) => c.env.EVENT_ROOM.get(c.env.EVENT_ROOM.idFromName(id), { locationHint: 'apac' }).imagesChanged(id, item);
  later(c, tell(eventId, gone));
  // 彩排開著：資料庫已經把這次的修改帶到分身，叫分身的控台與舞台也重讀
  later(c, (async () => {
    const t = twin !== undefined ? twin : await withTx(c.env, dbCtx(c), (q) => twinOf(q, eventId));
    if (t) await tell(t.event, t.item ?? undefined);
  })());
}
/** 這場活動現在的彩排分身，與分身裡對應的那一張（刪除前要先問，刪掉就查不到了） */
type Twin = { event: string; item: string | null; mask: boolean } | null;
async function twinOf(q: Query, eventId: string, item: string | null = null): Promise<Twin> {
  const [row] = await q<{ v: Twin }>('select app.rehearsal_twin($1, $2) as v', [eventId, item]);
  return row?.v ?? null;
}

/** 這一輪抽獎的得獎者有變（揭曉、作廢、指定頒獎、問答頒獎）：通知這一輪每位得獎者的手機。 */
function drawChanged(c: Context<{ Bindings: Env; Variables: Vars }>, eventId: string, drawId: string): void {
  later(c, (async () => {
    const [row] = await queryOnce<{ v: string[] }>(c.env, 'select app.draw_notice_targets($1, $2) as v', [eventId, drawId]);
    const who = row?.v ?? [];
    if (who.length === 0) return;
    const stub = c.env.EVENT_ROOM.get(c.env.EVENT_ROOM.idFromName(eventId), { locationHint: 'apac' });
    await stub.prizeChanged(eventId, who);
  })());
}

/**
 * 還沒有身分的手機打開活動連結：問這場活動的名稱、主視覺、能不能自助報到。
 * 動態 QR：帶著剛掃到的短碼來換一張 10 分鐘的通行證（綁這支手機），之後填資料不必趕時間。
 */
app.post('/api/a/:eventCode/gate', async (c) => {
  const eventCode = c.req.param('eventCode');
  if (!/^[a-z0-9]{6,12}$/.test(eventCode)) return err('找不到這場活動，請重新掃描 QR。', 404);
  const body = await jsonBody(c, 4096);
  if (!(await selfAllowed(c, eventCode, body.device))) return busy();
  const [row] = await queryOnce<{ v: { eventId: string; name: string; mode: string; status: string; look: LookRow; verify: boolean } | null }>(
    c.env, 'select app.self_gate($1) as v', [eventCode],
  );
  const v = row?.v;
  if (!v) return err('找不到這場活動，請重新掃描 QR。', 404);
  let pass: string | undefined;
  const device = typeof body.device === 'string' && DEVICE_ID.test(body.device) ? body.device : null;
  if (v.mode === 'dynamic' && device && typeof body.k === 'string') {
    const secret = secretFromString(c.env.ROOM_SECRET);
    const now = Math.floor(Date.now() / 1000);
    if (await selfQrValid(secret, eventCode, body.k, now)) pass = await signSelfPass(secret, eventCode, device, now + SELF_PASS_SECONDS);
  }
  const res = c.json({
    eventName: v.name, mode: v.mode, checkin: checkinPhase(v.status), look: publicLook(buildLook(v.eventId, v.look)),
    // 這場有人設了驗證碼，手機才提供「用驗證碼報到」
    ...(v.verify ? { verify: true } : {}),
    ...(pass ? { pass } : {}),
  });
  res.headers.set('cache-control', 'no-store');
  return res;
});

/**
 * 自助報到。兩種身分擇一：員工編號、姓名、驗證碼其中兩項（還沒有身分的手機），或個人碼（掃過座位卡的手機按「我到了」）。
 * id 由手機產生，同一次送出重送不會變兩筆。
 */
app.post('/api/a/:eventCode/self-checkin', async (c) => {
  const eventCode = c.req.param('eventCode');
  if (!/^[a-z0-9]{6,12}$/.test(eventCode)) return err('找不到這場活動，請重新掃描 QR。', 404);
  const body = await jsonBody(c, 4096);
  if (typeof body.id !== 'string' || !UUID.test(body.id)) return err(RULE_ERRORS.bad_checkin_id![0], 400, 'bad_checkin_id');
  if (!(await selfAllowed(c, eventCode, body.device))) return busy();
  const device = typeof body.device === 'string' && DEVICE_ID.test(body.device) ? body.device : null;
  const passOk = !!device && typeof body.pass === 'string'
    && (await verifySelfPass(secretFromString(c.env.ROOM_SECRET), eventCode, device, body.pass, Math.floor(Date.now() / 1000)));
  type Result = { status: string; result?: string; left?: number; retryAfter?: number; eventId?: string; attendeeId?: string; name?: string; table?: string | null; code?: string };
  let v: Result | undefined;
  const byCode = typeof body.code === 'string';
  const verifyCode = typeof body.verifyCode === 'string' ? body.verifyCode.slice(0, 40) : '';
  try {
    if (byCode) {
      const parsed = parsePersonalCode(body.code as string);
      if (!parsed) return err('這個 QR 無效或已重新產生，請到報到站請工作人員協助。', 404, 'not_found');
      [v] = (await queryOnce<{ v: Result }>(c.env, 'select app.self_checkin_code($1, $2, $3, $4, $5) as v',
        [eventCode, parsed.shortId, parsed.sig, body.id, passOk])).map((r) => r.v);
    } else {
      const employeeNo = typeof body.employeeNo === 'string' ? body.employeeNo.slice(0, 60) : '';
      const name = typeof body.name === 'string' ? body.name.slice(0, 120) : '';
      [v] = (await queryOnce<{ v: Result }>(c.env, 'select app.self_checkin($1, $2, $3, $4, $5, $6, $7) as v',
        [eventCode, employeeNo, name, device ?? '', body.id, passOk, verifyCode])).map((r) => r.v);
    }
  } catch (e) {
    const known = ruleError(e) ?? dataError(e, '資料重複了，請重新操作一次。');
    if (known) return known;
    throw e;
  }
  switch (v?.status) {
    case 'ok': {
      if (v.result === 'ok') checkinChanged(c, v.eventId!, v.attendeeId!);
      // result：ok（這次報到成功）、duplicate（之前就報到過了）、cancelled（這筆報到後來被工作人員取消）
      return c.json({ result: v.result, name: v.name, table: v.table ?? null, ...(byCode ? {} : { code: v.code }) });
    }
    case 'mismatch':
      // 不管員工編號存不存在、是哪一項不對，都回一樣的話（只看送來的是哪一種報到方式，不看名單）
      return Response.json({
        error: verifyCode.trim() ? '資料不符，請再確認一次。還是不行的話，請到報到站請工作人員協助。' : '員工編號或姓名不符，請再確認一次。還是不行的話，請到報到站請工作人員協助。',
        code: 'mismatch', left: v.left ?? 0,
      }, { status: 401 });
    case 'locked': {
      const seconds = Math.max(1, v.retryAfter ?? 60);
      return Response.json(
        { error: `試太多次了，請 ${seconds} 秒後再試，或直接到報到站請工作人員協助。`, code: 'locked', retryAfter: seconds },
        { status: 429, headers: { 'retry-after': String(seconds) } },
      );
    }
    case 'off':
      return err('這場活動沒有開放自助報到，請到報到站報到。', 409, 'self_off');
    case 'need_qr':
      return err('請用手機掃描現場大螢幕上的 QR 再報到（截圖或舊的 QR 不能用）。', 409, 'need_qr');
    case 'not_found':
      return err('這個 QR 無效或已重新產生，請到報到站請工作人員協助。', 404, 'not_found');
    default:
      return err('找不到這場活動，請重新掃描 QR。', 404);
  }
});

/** 活動 QR 的回應：舞台、控台、報到站共用。 */
async function selfQrBody(c: Context, v: { code: string; mode: string; status: string }): Promise<Response> {
  const base = `${new URL(c.req.url).origin}/a/${v.code}?openExternalBrowser=1`;
  const step = selfQrStep(Math.floor(Date.now() / 1000));
  const body = v.mode === 'off'
    ? { mode: v.mode, url: null, refreshMs: 10_000 }
    : v.mode === 'dynamic'
      ? { mode: v.mode, url: `${base}#k=${await selfQrCode(secretFromString(c.env.ROOM_SECRET), v.code, step)}`, refreshMs: Math.max(1000, (step + 1) * SELF_QR_STEP_SECONDS * 1000 - Date.now() + 200) }
      : { mode: v.mode, url: base, refreshMs: 10_000 };
  // 還沒開放報到時問得勤一點：主辦一按開放，螢幕幾秒內就出現 QR
  const phase = checkinPhase(v.status);
  const res = c.json({ ...body, ...(phase === 'before' ? { refreshMs: Math.min(body.refreshMs, 5_000) } : {}), checkin: phase });
  res.headers.set('cache-control', 'no-store');
  return res;
}

/**
 * 舞台與控台要顯示的活動 QR。用連線憑證確認身分（舞台沒有登入，只有控台給它的憑證）。
 * 動態 QR 的短碼每 30 秒換一次：refreshMs 是這一段剩下的時間，到了就再來拿。
 */
app.post('/api/live/:eventId/self-qr', async (c) => {
  const eventId = c.req.param('eventId');
  const raw = /^Room (\S{20,600})$/.exec(c.req.header('authorization') ?? '')?.[1];
  const secret = secretFromString(c.env.ROOM_SECRET);
  const now = Math.floor(Date.now() / 1000);
  const token = raw ? await verifyRoomToken(secret, raw, now) : null;
  if (!UUID.test(eventId) || !token || token.e !== eventId || (token.r !== 'stage' && token.r !== 'console')) return err('請重新登入。', 401);
  // 用配對碼接上的舞台沒有登入的人：看配對還有不有效
  // 配對的憑證只會有 p、登入的只會有 u：兩個都有的不收（不讓配對被解除的舞台改走成員身分）
  if (token.u && token.p) return err('請重新登入。', 401);
  const paired = token.r === 'stage' && typeof token.p === 'string' && UUID.test(token.p) ? token.p : null;
  if (!paired && (!token.u || !UUID.test(token.u))) return err('請重新登入。', 401);
  // 憑證上的人現在還是不是這個組織的成員，由資料庫當場確認：被移除的人手上還沒過期的憑證拿不到新的 QR
  const [row] = paired
    ? await queryOnce<{ v: { code: string; mode: string; status: string } | null }>(c.env, 'select app.stage_self_qr($1, $2) as v', [eventId, paired])
    : await queryOnce<{ v: { code: string; mode: string; status: string } | null }>(c.env, 'select app.live_self_qr($1, $2) as v', [eventId, token.u]);
  const v = row?.v;
  if (!v) return err('請重新登入。', 401);
  return selfQrBody(c, v);
});

/** 讀舞台內容的憑證：控台或登入的舞台帶使用者，用配對碼接上的舞台帶配對編號。現在還有沒有效由資料庫確認。 */
async function stageReader(c: Context<{ Bindings: Env; Variables: Vars }>): Promise<{ user: string | null; pairing: string | null; role: 'console' | 'stage'; device: string | null } | Response> {
  const eventId = c.req.param('eventId') ?? '';
  const raw = /^Room (\S{20,600})$/.exec(c.req.header('authorization') ?? '')?.[1];
  const token = raw ? await verifyRoomToken(secretFromString(c.env.ROOM_SECRET), raw, Math.floor(Date.now() / 1000)) : null;
  if (!UUID.test(eventId) || !token || token.e !== eventId || (token.r !== 'stage' && token.r !== 'console')) return err('請重新登入。', 401);
  // 配對的憑證只會有 p、登入的只會有 u：兩個都有的不收（不讓配對被解除的舞台改走成員身分）
  if (token.u && token.p) return err('請重新登入。', 401);
  const pairing = token.r === 'stage' && typeof token.p === 'string' && UUID.test(token.p) ? token.p : null;
  if (!pairing && (!token.u || !UUID.test(token.u))) return err('請重新登入。', 401);
  return { user: pairing ? null : token.u ?? null, pairing, role: token.r, device: typeof token.d === 'string' && DEVICE.test(token.d) ? token.d : null };
}

/** 同一台每分鐘最多收 10 次錯誤回報（正常是一分鐘一次；多開分頁、一直重新整理時擋在資料庫前面）。 */
async function reportLimited(c: Context<{ Bindings: Env; Variables: Vars }>, who: string): Promise<boolean> {
  if (!c.env.PAIR_LIMITER) return false;
  const key = `report:${(await sha256Hex(who)).slice(0, 32)}`;
  return c.env.PAIR_LIMITER.limit({ key }).then((r) => !r.success, () => false);
}

/**
 * 寫不進去時回 503、不記進平台的錯誤：現場電腦的狀況不該觸發系統通知，它一分鐘後會再送。
 * 控台與舞台的瀏覽器錯誤（顧場畫面看）。只收錯誤種類與自己程式的位置，原始訊息不收（cleanReport）。
 * 回 204：現場的電腦不必知道結果；憑證無效回 401，它就不再送。
 */
app.post('/api/live/:eventId/report', async (c) => {
  const who = await stageReader(c);
  if (who instanceof Response) return who;
  if (await reportLimited(c, who.pairing ?? who.device ?? who.user ?? '')) return c.body(null, 429);
  const errors = cleanReport(await jsonBody(c, 8192));
  if (errors.length === 0) return c.body(null, 204);
  // 舊的憑證沒帶裝置編號：用登入的人代替，同一個人的兩台會合在一起
  const device = who.pairing ? null : (await sha256Hex(who.device ?? `user:${who.user}`)).slice(0, 8);
  try {
    const [row] = await queryOnce<{ v: boolean }>(c.env, 'select app.live_report($1, $2, $3, $4, $5, $6::jsonb) as v',
      [c.req.param('eventId'), who.user, who.pairing, who.role, device, JSON.stringify(errors)]);
    return row?.v ? c.body(null, 204) : err('請重新登入。', 401);
  } catch {
    return c.body(null, 503);
  }
});

/**
 * 舞台的「抽獎規則」與「得獎者總覽」畫面（AC-DRW-13）。用連線憑證確認身分（和活動 QR 一樣：控台的成員、或配對的舞台）。
 * 規則在這裡組好（有自訂用自訂的）；得獎者只有已揭曉、沒作廢的。活動選了遮名時在這裡就遮好，未遮的姓名不送出去。
 */
app.post('/api/live/:eventId/stage/board', async (c) => {
  const eventId = c.req.param('eventId');
  const who = await stageReader(c);
  if (who instanceof Response) return who;
  const [row] = await queryOnce<{ v: { rules: unknown; claim?: unknown; mask: boolean; prizes: RulePrize[]; winners: StageBoard['winners'] } | null }>(
    c.env, 'select app.stage_board($1, $2, $3) as v', [eventId, who.user, who.pairing]);
  const v = row?.v;
  if (!v) return err('請重新登入。', 401);
  const winners = v.mask === false ? v.winners : v.winners.map((g) => ({ ...g, list: g.list.map((w) => ({ ...w, n: maskName(w.n) })) }));
  const board: StageBoard = { rules: drawRulesLines(v.prizes, typeof v.rules === 'string' ? v.rules : null, typeof v.claim === 'string' ? v.claim : null), winners };
  return noStore(c.json(board));
});

const stageIntros = (eventId: string, rows: IntroRow[]): StageIntro[] => rows.map((r) => introOf(eventId, r));
type StageImageRow = { id: string; name: string; hash: string };
const stageImages = (eventId: string, rows: StageImageRow[]): StageImage[] =>
  rows.map((r) => ({ id: r.id, name: r.name, ref: `${r.id}-${r.hash}`, image: stageImageUrl(eventId, `${r.id}-${r.hash}`) }));

/** 這場活動的全螢幕圖片（AC-LIV-01）與出場頁（AC-ENT-01）：控台列成按鈕，舞台先載入好，切換時不會閃白。 */
app.post('/api/live/:eventId/stage/images', async (c) => {
  const eventId = c.req.param('eventId');
  const who = await stageReader(c);
  if (who instanceof Response) return who;
  const [row] = await queryOnce<{ v: StageImageRow[] | null; intros: IntroRow[] | null; music: unknown; seats: unknown; party: boolean }>(c.env, 'select app.party_is_on($1) as party, app.live_stage_images($1, $2, $3) as v, app.live_intros($1, $2, $3) as intros, app.live_music($1, $2, $3) as music, app.seats_shown($1) as seats', [eventId, who.user, who.pairing]);
  if (!row?.v || !row.intros) return err('請重新登入。', 401);
  return noStore(c.json({ images: stageImages(eventId, row.v), intros: stageIntros(eventId, row.intros), music: toMusicSettings(row.music), seats: toSeatMap(row.seats), ...(row.party ? { party: true } : {}) }));
});

/** 公司字型（AC-CUS-04）：控台與舞台用連線憑證讀，不在公開網址。 */
app.post('/api/live/:eventId/font', async (c) => {
  const eventId = c.req.param('eventId');
  const who = await stageReader(c);
  if (who instanceof Response) return who;
  const { hash } = await jsonBody(c);
  if (typeof hash !== 'string' || !FONT_HASH.test(hash)) return err('找不到這套字型，可能剛被換掉。請重新整理。', 404);
  try {
    return await fontResponse(async (part) => (await queryOnce<FontPart>(c.env, 'select * from app.live_font_part($1, $2, $3, $4, $5)', [eventId, who.user, who.pairing, hash, part]))[0]);
  } catch (e) {
    // 配對剛被解除、剛被移出組織：說清楚，不當成系統故障
    const known = ruleError(e);
    if (known) return known;
    throw e;
  }
});

// ---------------------------------------------------------------- 抽獎（控台）
// 控台用連線憑證操作抽獎；每個請求都由資料庫當場確認憑證上的人還是成員。
// 得獎者在 draw_start 的同一筆交易裡抽出並寫入，回應與送給舞台的內容都不含得獎者；揭曉（draw_reveal）才交出來。
// 這裡沒有任何參數能指定誰會中（AC-DRW-07）。

type PrizeRow = { id: string; name: string; animation: DrawPrize['animation']; image: string | null; quantity: number; left: number; perDraw: number; rounds: number; eligible: number | null; next: number; version: number; kind: DrawPrize['kind']; provider: string | null; vacant: number; nextRedraw: number; autoReveal?: number | null };
const INT4 = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 2147483647;
const prizeImageUrl = (eventId: string, prizeId: string, hash: string | null) => (hash ? `/api/look/${eventId}/prize-${prizeId}-${hash}` : null);
const drawPrize = (eventId: string, p: PrizeRow): DrawPrize =>
  ({ id: p.id, name: p.name, animation: p.animation, image: prizeImageUrl(eventId, p.id, p.image), quantity: p.quantity, left: p.left, kind: p.kind, provider: p.provider });

/** 控台這台裝置的編號：瀏覽器產生的亂數（英數與連字號）。 */
const DEVICE = /^[A-Za-z0-9-]{16,64}$/;

/** 確認是這場活動的控台憑證，回傳憑證上的使用者與裝置。舞台的憑證不能操作。 */
async function consoleToken(c: Context<{ Bindings: Env; Variables: Vars }>): Promise<{ user: string; device: string | null } | Response> {
  const eventId = c.req.param('eventId') ?? '';
  const raw = /^Room (\S{20,600})$/.exec(c.req.header('authorization') ?? '')?.[1];
  const token = raw ? await verifyRoomToken(secretFromString(c.env.ROOM_SECRET), raw, Math.floor(Date.now() / 1000)) : null;
  if (!UUID.test(eventId) || !token || token.e !== eventId || !token.u || !UUID.test(token.u)) return err('請重新登入。', 401);
  if (token.r !== 'console') return err('只有控台可以操作抽獎，請從後台開啟控台。', 403, 'forbidden');
  return { user: token.u, device: typeof token.d === 'string' && DEVICE.test(token.d) ? token.d : null };
}

/** 只是看（面板、名單、找人）：是成員的控台就可以，不必是主控。 */
async function consoleUser(c: Context<{ Bindings: Env; Variables: Vars }>): Promise<string | Response> {
  const t = await consoleToken(c);
  return t instanceof Response ? t : t.user;
}

/**
 * 會改變現場的操作（抽獎、問答、指定頒獎）：這台裝置必須是現在的主控（AC-OFF-07）。
 * 回傳使用者與資料庫現在的世代編號；之後各個操作的資料庫函式會在同一筆交易裡再比對一次世代編號。
 */
async function holderUser(c: Context<{ Bindings: Env; Variables: Vars }>): Promise<{ user: string; epoch: number; device: string } | Response> {
  const t = await consoleToken(c);
  if (t instanceof Response) return t;
  const now = await liveCall<number>(c, 'select app.live_holder($1, $2, $3) as v', [c.req.param('eventId'), t.user, t.device]);
  if (now instanceof Response) return now;
  return { user: t.user, epoch: now, device: t.device! };
}
const controlLost = () => err(RULE_ERRORS.control_lost![0], 409, 'control_lost');
/**
 * 交易裡的主控確認（app.live_gate）：寫在操作的同一個 SQL 敘述裡，和操作同一筆交易。
 * 上面 holderUser 是先問一次（早點給出清楚的錯誤）；真正擋住「確認完、動手前剛好換主控或切離線」的是這個。
 * dev、ep 是參數的位置（裝置編號、控台以為的世代編號）。
 */
const gate = (dev: number, ep: number) => `app.live_gate($1, $2, $${dev}, $${ep})`;

/**
 * 把舞台上的抽獎換成這一份。舞台沒收到（或房間說沒換上）時回 false：資料庫已經寫好，控台可以重送。
 * base 只有「選獎項」「收起來」會帶：資料庫處理時這場活動最新一次抽獎的序號。
 */
async function stageDraw(c: Context<{ Bindings: Env; Variables: Vars }>, eventId: string, view: DrawView | null, base?: number, onlyIfSpinning?: string, epoch?: number, onlyIfShowing?: string): Promise<boolean> {
  try {
    // 有名字的畫面（轉動、揭曉）帶上這場活動選了遮名沒有：房間送給舞台前遮好（drawFor）。問不到就當成要遮，寧可多遮
    if (view && view.phase !== 'ready') view = { ...view, mask: await winnerMask(c.env, eventId) };
    const stub = c.env.EVENT_ROOM.get(c.env.EVENT_ROOM.idFromName(eventId), { locationHint: 'apac' });
    const applied = await Promise.race([
      stub.drawSet(eventId, view, base, onlyIfSpinning, epoch, onlyIfShowing),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('房間沒有回應')), 4000)),
    ]);
    return applied === true;
  } catch (e) {
    console.error(JSON.stringify({ at: 'stage_draw_failed', message: String((e as Error)?.message ?? e).slice(0, 200) }));
    return false;
  }
}

/** 這場活動的得獎者要不要遮名（問不到算要遮）。 */
async function winnerMask(env: Env, eventId: string): Promise<boolean> {
  try {
    const [row] = await queryOnce<{ v: boolean }>(env, "select coalesce(look->'winner'->>'mask', '') = 'true' as v from app.event_look($1)", [eventId]);
    return row?.v !== false;
  } catch {
    return true;
  }
}

async function liveCall<T>(c: Context<{ Bindings: Env; Variables: Vars }>, sql: string, params: unknown[]): Promise<T | Response> {
  try {
    const [row] = await queryOnce<{ v: T }>(c.env, sql, params);
    return row!.v;
  } catch (e) {
    const known = ruleError(e);
    // 少一個開關不是登入的問題：原樣說原因
    if (known) return known.status === 403 && !String((e as Error).message).includes('fafa:no_') ? err('請重新登入。', 401) : known;
    throw e;
  }
}

const noStore = (res: Response) => { res.headers.set('cache-control', 'no-store'); return res; };

// ---------------------------------------------------------------- 主控權（控台）
// 主控權綁定裝置（AC-OFF-07）：只有主控的那台能抽獎、控制問答、切換場景；其他控台只能看。
// 裝置編號在控台的連線憑證裡（換憑證時由控台帶上來），不放在每個請求的內容。

const sha256Hex = async (text: string): Promise<string> =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))), (b) => b.toString(16).padStart(2, '0')).join('');

type ControlRow = { epoch: number; holder: 'me' | 'other' | 'none'; status: string; at: string | null; changed?: boolean; rehearsal?: boolean };

/** 這台控台看到的主控權狀態。 */
app.post('/api/live/:eventId/control', async (c) => {
  const t = await consoleToken(c);
  if (t instanceof Response) return t;
  const v = await liveCall<ControlRow>(c, 'select app.live_control($1, $2, $3) as v', [c.req.param('eventId'), t.user, t.device]);
  if (v instanceof Response) return v;
  return noStore(c.json(v));
});

/** 目前有幾支手機連著（AC-LIV-04）。partial：有分片沒回應，實際人數可能更多。 */
app.post('/api/live/:eventId/connections', async (c) => {
  const t = await consoleToken(c);
  if (t instanceof Response) return t;
  const eventId = c.req.param('eventId');
  // 還能操作這場活動的人才給（別家公司、已移除的成員在這裡擋下）
  const allowed = await liveCall<ControlRow>(c, 'select app.live_control($1, $2, $3) as v', [eventId, t.user, t.device]);
  if (allowed instanceof Response) return allowed;
  try {
    const v = await roomCall(c, eventId, (room) => room.phones(eventId) as Promise<{ attendees: number; missing: number }>);
    return noStore(c.json({ attendees: v.attendees, partial: v.missing > 0 }));
  } catch {
    return roomDown();
  }
});

/**
 * 開場（還沒有人主控）或接手（別台正在主控，expect 是確認框上看到的世代編號）。
 * 資料庫寫好之後告訴房間：房間擋下非主控的場景切換，並通知其他控台「主控換人了」。
 * 房間沒回應時回 503，控台再按一次（同一台再取得一次不會多加世代編號）。
 */
app.post('/api/live/:eventId/control/take', async (c) => {
  const t = await consoleToken(c);
  if (t instanceof Response) return t;
  if (!t.device) return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  const eventId = c.req.param('eventId');
  const body = await jsonBody(c, 1024);
  if (!(body.expect === undefined || body.expect === null || INT4(body.expect))) return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  const v = await liveCall<ControlRow>(c, 'select app.live_control_take($1, $2, $3, $4) as v', [eventId, t.user, t.device, body.expect ?? null]);
  if (v instanceof Response) return v;
  try {
    const key = await sha256Hex(t.device);
    await roomCall(c, eventId, (room) => room.controlSet(eventId, v.epoch, key) as Promise<void>);
  } catch { return roomDown(); }
  return noStore(c.json(v));
});

// 離線（AC-OFF-01、AC-OFF-02）-----------------------------------------------------
type OfflineState = { since: string; source: 'synced' | 'all' } | null;
type PackRow = {
  v: number; at: string; event: Record<string, unknown>; look: LookRow;
  roster: unknown[]; here: unknown[]; won: unknown[]; pending: boolean;
  prizes: (Record<string, unknown> & { id: string; image: string | null })[];
  quizzes: (Record<string, unknown> & { questions: (Record<string, unknown> & { id: string; image: string | null })[] })[];
  images: StageImageRow[]; intros: IntroRow[]; music: unknown; flow: unknown;
};

/**
 * 主控的控台下載離線資料：名單、報到狀態、獎項與規則、得獎者、題庫（含正解）、主視覺。只有主控的那台裝置拿得到。
 * 圖片給的是網址（帶指紋），控台另外抓下來存。
 */
app.post('/api/live/:eventId/offline/pack', async (c) => {
  const t = await consoleToken(c);
  if (t instanceof Response) return t;
  const eventId = c.req.param('eventId');
  // 同步金鑰：離線時驗證報到站交過來的同步碼與同步檔用（只有主控拿得到）
  // synced：這台控台的離線紀錄已經入帳到第幾筆（已經算在這份資料裡，控台重算時要跳過，不然會算兩次）
  // controlKey：控台備份檔的檢查碼金鑰（和報到站的同步金鑰分開）。同時記下這台在這個世代當過主控（之後才能上傳離線紀錄）
  // images、intros、music：全螢幕圖片與出場頁的清單、背景音樂的設定，沒有網路時控台也能切
  const v = await liveCall<PackRow>(c, "select app.offline_pack($1, $2, $3) || app.control_pack_extra($1, $2, $3) || jsonb_build_object('images', coalesce(app.live_stage_images($1, $2, null), '[]'::jsonb), 'intros', coalesce(app.live_intros($1, $2, null), '[]'::jsonb), 'music', app.live_music($1, $2, null), 'flow', app.live_flow($1, $2)) as v", [eventId, t.user, t.device]);
  if (v instanceof Response) return v;
  return noStore(c.json({
    ...v,
    look: publicLook(buildLook(eventId, v.look)),
    prizes: v.prizes.map((p) => ({ ...p, image: prizeImageUrl(eventId, p.id, p.image) })),
    quizzes: v.quizzes.map((z) => ({ ...z, questions: z.questions.map((x) => ({ ...x, image: questionImageUrl(eventId, x.id, x.image) })) })),
    images: stageImages(eventId, v.images),
    intros: stageIntros(eventId, v.intros),
    music: toMusicSettings(v.music),
    flow: toFlow(v.flow),
  }));
});

/**
 * 控台電腦的時鐘和伺服器差多少毫秒（控台送出時附上它現在的時間）。離線的紀錄照這個差換算，先後與「有沒有切換離線」才不會因為時鐘不準而判錯。
 * 兩分鐘以內當作準（網路來回也要時間，換算反而會讓分批上傳的先後亂掉）；沒附上的（舊版的控台、備份檔）不換算。
 */
function clockSkew(now: unknown): number {
  if (typeof now !== 'number' || !Number.isFinite(now)) return 0;
  const diff = Date.now() - now;
  return Math.abs(diff) < 120_000 || Math.abs(diff) > SYNC_AT_MAX ? 0 : Math.round(diff);
}

/**
 * 切換離線／回到線上（只有主控）。資料庫記下來之後通知房間：手機顯示「現場改為離線進行」，舞台與其他控台標示離線。
 * 房間沒回應時回 503（資料庫已經記了，再按一次只會重新通知）。
 */
app.post('/api/live/:eventId/offline/set', async (c) => {
  const t = await consoleToken(c);
  if (t instanceof Response) return t;
  const eventId = c.req.param('eventId');
  const body = await jsonBody(c, 1024);
  // 沒帶裝置編號的憑證只能看，不能切
  if (!t.device) return err(RULE_ERRORS.not_holder![0], 409, 'not_holder');
  // on 一定要明說：少了這個欄位不能被當成「回到線上」
  if (typeof body.on !== 'boolean') return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  const on = body.on;
  if (!INT4(body.epoch) || (on && body.source !== 'synced' && body.source !== 'all')) return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  if (body.since !== undefined && body.since !== null && (typeof body.since !== 'string' || Number.isNaN(Date.parse(body.since)))) return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  const since = on && typeof body.since === 'string' ? new Date(Math.min(Math.max(Date.parse(body.since) + clockSkew(body.now), SYNC_AT_MIN), SYNC_AT_MAX)).toISOString() : null;
  const v = await liveCall<{ offline: boolean; since: string | null; source: 'synced' | 'all' | null; epoch: number }>(c,
    'select app.live_offline_set($1, $2, $3, $4, $5, $6, $7) as v', [eventId, t.user, t.device, body.epoch, on, on ? body.source : null, since]);
  if (v instanceof Response) return v;
  const state: OfflineState = v.offline && v.since && v.source ? { since: v.since, source: v.source } : null;
  try {
    await roomCall(c, eventId, (room) => room.offlineSet(eventId, state) as Promise<void>);
  } catch { return roomDown(); }
  return noStore(c.json({ offline: state, epoch: v.epoch }));
});

// 舞台配對（AC-LIV-02）-----------------------------------------------------------
// 另一台電腦（沒有登入）開舞台頁：要一組配對碼顯示在畫面上，控台輸入後才換得到「只能顯示」的連線憑證。
const PAIR_SECRET = /^[A-Za-z0-9_-]{32,64}$/;
const pairLimited = (c: Context<{ Bindings: Env; Variables: Vars }>) =>
  c.env.SESSION_LIMITER.limit({ key: `pair:${c.req.header('cf-connecting-ip') ?? 'unknown'}` }).then((r) => !r.success, () => false);

/** 要配對碼的次數另外限制（比問狀態嚴很多）：同一個來源對同一場活動每分鐘最多 10 次。沒有這個綁定（本機測試）時不限。 */
const pairBeginLimited = (c: Context<{ Bindings: Env; Variables: Vars }>, eventId: string) =>
  c.env.PAIR_LIMITER ? c.env.PAIR_LIMITER.limit({ key: `${eventId}:${c.req.header('cf-connecting-ip') ?? 'unknown'}` }).then((r) => !r.success, () => false) : Promise.resolve(false);

/** 舞台要一組配對碼。secret 是那台電腦自己產生的通行碼，之後問狀態都要帶；伺服器只存雜湊。 */
app.post('/api/stage/pair', async (c) => {
  if (await pairLimited(c)) return Response.json({ error: '太頻繁了，請稍後再試。', code: 'rate_limited' }, { status: 429, headers: { 'retry-after': '5' } });
  const body = await jsonBody(c, 1024);
  if (typeof body.event !== 'string' || !UUID.test(body.event)) return err(NO_EVENT, 404);
  if (typeof body.secret !== 'string' || !PAIR_SECRET.test(body.secret)) return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  if (await pairBeginLimited(c, body.event)) return Response.json({ error: '太頻繁了，請稍後再試。', code: 'rate_limited' }, { status: 429, headers: { 'retry-after': '30' } });
  // 來源位址只存加了密鑰的雜湊：IPv4 只有 43 億種，單純的雜湊查表就能還原
  const source = await sha256Hex(`pair-source:${c.env.ROOM_SECRET}:${c.req.header('cf-connecting-ip') ?? 'unknown'}`);
  try {
    const [row] = await queryOnce<{ v: { id: string; code: string; until: string } }>(c.env, 'select app.stage_pair_begin($1, $2, $3) as v', [body.event, await sha256Hex(body.secret), source]);
    return noStore(c.json(row!.v));
  } catch (e) {
    const known = ruleError(e);
    if (known) return known;
    throw e;
  }
});

/**
 * 舞台問配對的狀態。配對成功後每次回一張新的連線憑證（只能當舞台、綁這組配對，10 分鐘到期）；
 * 解除配對或活動結束後回 revoked，那台電腦就停止顯示。
 */
app.post('/api/stage/pair/status', async (c) => {
  if (await pairLimited(c)) return Response.json({ error: '太頻繁了，請稍後再試。', code: 'rate_limited' }, { status: 429, headers: { 'retry-after': '5' } });
  const body = await jsonBody(c, 1024);
  if (typeof body.id !== 'string' || !UUID.test(body.id) || typeof body.secret !== 'string' || !PAIR_SECRET.test(body.secret)) return noStore(c.json({ state: 'void' }));
  // 簽發時間用查資料庫之前的時間：解除配對剛好發生在查完之後、簽章之前，這張憑證也算解除前簽發的
  const issuedAt = Math.floor(Date.now() / 1000);
  const [row] = await queryOnce<{ v: { state: 'pending' | 'paired' | 'void' | 'revoked'; until?: string; event?: string } }>(c.env, 'select app.stage_pair_state($1, $2) as v', [body.id, await sha256Hex(body.secret)]);
  const v = row!.v;
  if (v.state !== 'paired' || !v.event) return noStore(c.json({ state: v.state, ...(v.until ? { until: v.until } : {}) }));
  const token = await roomToken(c.env, { e: v.event, r: 'stage', p: body.id, i: issuedAt, x: issuedAt + ROOM_TOKEN_SECONDS });
  return noStore(c.json({ state: 'paired', token, expiresIn: ROOM_TOKEN_SECONDS }));
});

/** 控台輸入舞台畫面上的配對碼。 */
/** 換掉或加上大螢幕會改變現場：要現在的主控才能做（AC-OFF-07）。離線進行時也可以，配對不影響抽獎紀錄。 */
const STAGE_GATE = 'app.live_holder_lock($1, $2, $4) as e';

app.post('/api/live/:eventId/stage/pair', async (c) => {
  const t = await consoleToken(c);
  if (t instanceof Response) return t;
  const eventId = c.req.param('eventId');
  const body = await jsonBody(c, 1024);
  const code = typeof body.code === 'string' ? body.code.replace(/\s/g, '') : '';
  if (!/^[0-9]{6}$/.test(code)) return err('配對碼是 6 個數字，請看舞台畫面再輸入一次。', 400, 'bad_code');
  const v = await liveCall<{ ok: boolean; id?: string }>(c, `with g as materialized (select ${STAGE_GATE}) select app.stage_pair_confirm($1, $2, $3) as v from g`, [eventId, t.user, code, t.device]);
  if (v instanceof Response) return v;
  if (!v.ok) return err('配對碼不對，或已經過期。請看舞台畫面上現在的配對碼再輸入一次。', 409, 'pair_mismatch');
  return noStore(c.json({ ok: true, id: v.id }));
});

/** 控台看已配對的舞台。 */
app.post('/api/live/:eventId/stage/list', async (c) => {
  const user = await consoleUser(c);
  if (user instanceof Response) return user;
  const v = await liveCall<{ id: string; pairedAt: string; seenAt: string | null }[]>(c, 'select app.stage_pair_list($1, $2) as v', [c.req.param('eventId'), user]);
  if (v instanceof Response) return v;
  return noStore(c.json({ stages: v }));
});

/** 解除配對：資料庫記下來之後通知房間切斷那台電腦的連線（通知沒送到時，房間定期確認也會切）。 */
app.post('/api/live/:eventId/stage/unpair', async (c) => {
  const t = await consoleToken(c);
  if (t instanceof Response) return t;
  const eventId = c.req.param('eventId');
  const body = await jsonBody(c, 1024);
  if (typeof body.id !== 'string' || !UUID.test(body.id)) return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  const id = body.id;
  const v = await liveCall<boolean>(c, `with g as materialized (select ${STAGE_GATE}) select app.stage_pair_revoke($1, $2, $3) as v from g`, [eventId, t.user, id, t.device]);
  if (v instanceof Response) return v;
  // 已經解除過的也再通知一次房間（上一次的通知可能沒送到）；房間沒回應不算失敗，定期確認會補上
  const closed = await roomCall(c, eventId, (room) => room.unpairStage(id) as Promise<number>).then(() => true, () => false);
  return noStore(c.json({ ok: true, closed }));
});

/** 控台的抽獎面板：獎項、剩餘數量、主控權的世代編號、有沒有還沒揭曉的抽獎。 */
app.post('/api/live/:eventId/draw/board', async (c) => {
  const user = await consoleUser(c);
  if (user instanceof Response) return user;
  const eventId = c.req.param('eventId');
  const v = await liveCall<{ epoch: number; status: string; pending: string | null; prizes: PrizeRow[] }>(c, 'select app.live_draw_board($1, $2) as v', [eventId, user]);
  if (v instanceof Response) return v;
  return noStore(c.json({
    epoch: v.epoch, status: v.status, pending: v.pending,
    prizes: v.prizes.map((p) => ({ ...drawPrize(eventId, p), perDraw: p.perDraw, rounds: p.rounds, next: p.next, version: p.version, vacant: p.vacant, autoReveal: p.autoReveal ?? null })),
  }));
});

/** 選一個獎項，舞台顯示獎項與符合人數；prize 是 null 表示把抽獎畫面收起來。 */
app.post('/api/live/:eventId/draw/select', async (c) => {
  const held = await holderUser(c);
  if (held instanceof Response) return held;
  const user = held.user;
  const eventId = c.req.param('eventId');
  const body = await jsonBody(c, 1024);
  if (body.prize === null) {
    // 先確認這個人還是成員；有抽獎還沒揭曉時不能收
    const last = await liveCall<number | string>(c, `with g as materialized (select ${gate(3, 4)} as e) select app.live_draw_clear($1, $2) as v from g`, [eventId, user, held.device, held.epoch]);
    if (last instanceof Response) return last;
    const base = Number(last);
    return noStore(c.json({ view: null, base, stage: await stageDraw(c, eventId, null, base, undefined, held.epoch) }));
  }
  if (typeof body.prize !== 'string' || !UUID.test(body.prize)) return err(RULE_ERRORS.prize_not_found![0], 404, 'prize_not_found');
  const redraw = body.redraw === true;
  const p = await liveCall<ReadyRow>(c, `with g as materialized (select ${gate(5, 6)} as e) select app.live_draw_select($1, $2, $3, $4) as v from g`, [eventId, user, body.prize, redraw, held.device, held.epoch]);
  if (p instanceof Response) return p;
  const view = readyView(eventId, p);
  const base = Number(p.base);
  // version：操作者確認的是這一版設定；開始時要帶回來，資料庫會比對
  return noStore(c.json({ view, base, version: p.version, stage: await stageDraw(c, eventId, view, base, undefined, held.epoch) }));
});

type DrawRow = { draw: string; seq: number; round: number; count: number; pool: number; prize: PrizeRow };
type ReadyRow = PrizeRow & { base: number | string; redraw: boolean; stale?: boolean; repeat?: boolean };
type RevealedRow = DrawRow & { kind: 'draw' | 'redraw' | 'assigned'; winners: DrawWinner[] };
const readyView = (eventId: string, p: ReadyRow): DrawView =>
  ({ phase: 'ready', prize: drawPrize(eventId, p), count: p.next, eligible: p.eligible ?? 0, ...(p.redraw ? { redraw: true } : {}) });
const revealedView = (eventId: string, v: RevealedRow): DrawView =>
  ({ phase: 'revealed', prize: drawPrize(eventId, v.prize), count: v.count, id: v.draw, seq: Number(v.seq), round: v.round, winners: v.winners, ...(v.kind === 'redraw' ? { redraw: true } : {}) });
/** 文字：長度以內，而且沒有資料庫存不進去的 NUL 字元。 */
const TEXT = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max && !v.includes('\u0000');

/** 開始抽獎：結果在這一步就寫進資料庫。回應不含得獎者。同一個 request 再送一次不會再抽。 */
app.post('/api/live/:eventId/draw/start', async (c) => {
  const held = await holderUser(c);
  if (held instanceof Response) return held;
  const user = held.user;
  const eventId = c.req.param('eventId');
  const body = await jsonBody(c, 1024);
  if (typeof body.prize !== 'string' || !UUID.test(body.prize)) return err(RULE_ERRORS.prize_not_found![0], 404, 'prize_not_found');
  if (typeof body.request !== 'string' || !UUID.test(body.request) || !INT4(body.epoch) || !INT4(body.version) || !INT4(body.count)) return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  // version、count 是操作者在確認框看到的那一份；和現在的不一樣就不抽（不是用來指定結果：只能讓這次開始被拒絕）
  // redraw：這一輪補的是作廢空出來的缺額（決定抽幾位與怎麼標示，不能影響抽到誰）
  const v = await liveCall<DrawRow & { sample: string[]; repeat: boolean; redraw: boolean; state: 'reveal' | 'cancel' | null; epoch?: number }>(
    c, `select app.draw_start($1, $2, $3, ${gate(9, 4)}, $5, $6, $7, $8) as v`, [eventId, user, body.prize, body.epoch, body.request, body.version, body.count, body.redraw === true, held.device]);
  if (v instanceof Response) return v;
  if (v.state === 'cancel') return err(RULE_ERRORS.draw_cancelled![0], 409, 'draw_cancelled');
  // 這個獎項設了自動揭曉：由主控的那台倒數、到了送出揭曉（伺服器不會自己揭曉）。揭曉的時刻由房間在送出轉動畫面時算好
  const auto = autoRevealOf(v.prize.autoReveal, v.epoch);
  const view: DrawView = { phase: 'spinning', prize: drawPrize(eventId, v.prize), count: v.count, id: v.draw, seq: Number(v.seq), round: v.round, sample: v.sample, ...(v.redraw ? { redraw: true } : {}), ...(auto ? { auto } : {}) };
  // 這一輪已經揭曉過（控台重送了舊的請求）：不把舞台退回轉動中
  const stage = v.state === 'reveal' ? true : await stageDraw(c, eventId, view);
  return noStore(c.json({ view: { ...view, sample: [] }, pool: v.pool, repeat: v.repeat, revealed: v.state === 'reveal', stage }));
});

/** 揭曉：這時才拿得到得獎者，送給控台與舞台。 */
app.post('/api/live/:eventId/draw/reveal', async (c) => {
  const held = await holderUser(c);
  if (held instanceof Response) return held;
  const user = held.user;
  const eventId = c.req.param('eventId');
  const body = await jsonBody(c, 1024);
  if (typeof body.draw !== 'string' || !UUID.test(body.draw)) return err(RULE_ERRORS.draw_not_found![0], 404, 'draw_not_found');
  if (!INT4(body.epoch)) return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  // auto：控台說這是倒數到了自己送的。只記進操作紀錄給人看，不影響能不能揭曉
  const v = await liveCall<RevealedRow>(c, `select app.draw_reveal($1, $2, $3, ${gate(5, 4)}, $6) as v`, [eventId, user, body.draw, body.epoch, held.device, body.auto === true]);
  if (v instanceof Response) return v;
  drawChanged(c, eventId, v.draw);
  // 這場有離線抽獎時，線上揭曉也可能造成名額超出、重複中獎：重掃一次對帳（沒有離線抽獎時很快就回來）
  rescan(c, eventId);
  const view = revealedView(eventId, v);
  return noStore(c.json({ view, stage: await stageDraw(c, eventId, view) }));
});

/** 整輪取消：只有還沒揭曉的能取消。回應不含名單（這時沒有人看過）。舞台回到這個獎項的「準備抽」。 */
app.post('/api/live/:eventId/draw/cancel', async (c) => {
  const held = await holderUser(c);
  if (held instanceof Response) return held;
  const user = held.user;
  const eventId = c.req.param('eventId');
  const body = await jsonBody(c, 1024);
  if (typeof body.draw !== 'string' || !UUID.test(body.draw)) return err(RULE_ERRORS.draw_not_found![0], 404, 'draw_not_found');
  if (!INT4(body.epoch) || !(CANCEL_REASONS as readonly unknown[]).includes(body.reason)) return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  const p = await liveCall<ReadyRow>(c, `select app.draw_cancel($1, $2, $3, ${gate(6, 4)}, $5) as v`, [eventId, user, body.draw, body.epoch, body.reason, held.device]);
  if (p instanceof Response) return p;
  // 重送了很久以前的取消（之後已經有別的抽獎）：不動舞台
  if (p.stale) return noStore(c.json({ view: null, stage: true, stale: true }));
  const view = readyView(eventId, p);
  const base = Number(p.base);
  // 這一輪之前就取消了（這次是重送）：只有舞台還卡在那一輪的轉動畫面時才換掉。
  // 控台之後可能已經選了別的獎項，不能把舞台換回這個獎項的準備畫面；控台的畫面跟著房間的通知走。
  if (p.repeat) return noStore(c.json({ view: null, stale: true, stage: await stageDraw(c, eventId, view, base, body.draw) }));
  return noStore(c.json({ view, base, version: p.version, stage: await stageDraw(c, eventId, view, base) }));
});

/** 作廢一位已經揭曉的得獎者（原因、要不要放回獎池）。回傳那一輪更新後的名單。 */
app.post('/api/live/:eventId/draw/void', async (c) => {
  const held = await holderUser(c);
  if (held instanceof Response) return held;
  const user = held.user;
  const eventId = c.req.param('eventId');
  const body = await jsonBody(c, 1024);
  if (typeof body.winner !== 'string' || !UUID.test(body.winner)) return err(RULE_ERRORS.winner_not_found![0], 404, 'winner_not_found');
  if (!INT4(body.epoch) || typeof body.reason !== 'string' || !(VOID_REASONS as readonly string[]).includes(body.reason) || typeof body.returnToPool !== 'boolean') {
    return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  }
  const v = await liveCall<RevealedRow>(c, `select app.winner_void($1, $2, $3, ${gate(7, 4)}, $5, $6) as v`, [eventId, user, body.winner, body.epoch, body.reason, body.returnToPool, held.device]);
  if (v instanceof Response) return v;
  drawChanged(c, eventId, v.draw);
  rescan(c, eventId);
  const view = revealedView(eventId, v);
  return noStore(c.json({ view, vacant: v.prize.vacant, stage: await stageDraw(c, eventId, view) }));
});

/** 一個獎項已經揭曉的各輪與得獎者（控台找人作廢用）。 */
app.post('/api/live/:eventId/draw/winners', async (c) => {
  const user = await consoleUser(c);
  if (user instanceof Response) return user;
  const eventId = c.req.param('eventId');
  const body = await jsonBody(c, 1024);
  if (typeof body.prize !== 'string' || !UUID.test(body.prize)) return err(RULE_ERRORS.prize_not_found![0], 404, 'prize_not_found');
  const v = await liveCall<{ rounds: RevealedRow[] }>(c, 'select app.live_prize_winners($1, $2, $3) as v', [eventId, user, body.prize]);
  if (v instanceof Response) return v;
  return noStore(c.json({ rounds: v.rounds.map((r) => revealedView(eventId, r)) }));
});

/** 現場加碼：新增一個加碼獎項並直接選好它（舞台出現加碼公告），接著照一般流程開始、揭曉。 */
app.post('/api/live/:eventId/draw/bonus', async (c) => {
  const held = await holderUser(c);
  if (held instanceof Response) return held;
  const user = held.user;
  const eventId = c.req.param('eventId');
  const body = await jsonBody(c, 2048);
  if (typeof body.request !== 'string' || !UUID.test(body.request) || !INT4(body.epoch)) return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  if (!TEXT(body.name, 200) || !INT4(body.quantity) || !(body.provider === undefined || body.provider === null || TEXT(body.provider, 200))) {
    return err(RULE_ERRORS.bad_prize![0], 400, 'bad_prize');
  }
  const p = await liveCall<ReadyRow>(c, `select app.live_bonus_create($1, $2, ${gate(9, 3)}, $4, $5, $6, $7, $8) as v`,
    [eventId, user, body.epoch, body.request, body.name, body.quantity, body.provider ?? null, body.repeat === true, held.device]);
  if (p instanceof Response) return p;
  // 晚到的重送（已經有抽獎在進行、或之後抽過別的）：獎項已經建好了，不動舞台
  // stage: false 是只加到清單：大螢幕留在現在的畫面
  if (p.stale || body.stage === false) return noStore(c.json({ view: null, stage: true, stale: true }));
  const view = readyView(eventId, p);
  const base = Number(p.base);
  return noStore(c.json({ view, base, version: p.version, stage: await stageDraw(c, eventId, view, base) }));
});

// ---------------------------------------------------------------- 指定頒獎（控台）
// 指定頒獎不是抽獎：它有自己的路徑與資料庫函式，紀錄的類型是「指定」，舞台與清冊都這樣標示。
// 抽獎的路徑（/draw/*）沒有任何參數能指定得獎者（AC-DRW-07）。

/** 找人（姓名、員工編號、部門）：選指定頒獎的對象。關鍵字放在內容裡，不放網址。 */
app.post('/api/live/:eventId/award/search', async (c) => {
  const user = await consoleUser(c);
  if (user instanceof Response) return user;
  const eventId = c.req.param('eventId');
  const body = await jsonBody(c, 1024);
  if (!TEXT(body.q, 100)) return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  const v = await liveCall<{ rows: unknown[]; more: boolean }>(c, 'select app.live_attendee_search($1, $2, $3) as v', [eventId, user, body.q]);
  if (v instanceof Response) return v;
  return noStore(c.json(v));
});

/** 指定頒獎：把一個獎直接頒給指定的人，舞台顯示「指定頒獎」（沒有抽獎動畫）。 */
app.post('/api/live/:eventId/award/assign', async (c) => {
  const held = await holderUser(c);
  if (held instanceof Response) return held;
  const user = held.user;
  const eventId = c.req.param('eventId');
  const body = await jsonBody(c, 2048);
  if (typeof body.attendee !== 'string' || !UUID.test(body.attendee)) return err(RULE_ERRORS.attendee_not_found![0], 404, 'attendee_not_found');
  if (typeof body.request !== 'string' || !UUID.test(body.request) || !INT4(body.epoch)) return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  const value = body.value === undefined || body.value === null ? null : body.value;
  if (!TEXT(body.name, 200) || !(body.provider === undefined || body.provider === null || TEXT(body.provider, 200)) || !(value === null || INT4(value))) {
    return err(RULE_ERRORS.bad_prize![0], 400, 'bad_prize');
  }
  const v = await liveCall<RevealedRow>(c, `select app.award_assign($1, $2, ${gate(9, 3)}, $4, $5, $6, $7, $8) as v`,
    [eventId, user, body.epoch, body.request, body.name, body.provider ?? null, value, body.attendee, held.device]);
  if (v instanceof Response) return v;
  drawChanged(c, eventId, v.draw);
  const view = revealedView(eventId, v);
  return noStore(c.json({ view, stage: await stageDraw(c, eventId, view) }));
});

// 問答頒獎（AC-QUZ-09）：也不是抽獎。名次由資料庫照已存的成績重算，控台只送哪一場、取前幾名、不頒給誰、什麼獎。
// confirm 是操作者確認時看到的那批人的指紋：和重算出來的不一樣就不頒（只能讓這次被拒絕，不能指定頒給誰）。

/** 要頒給一場問答的前幾名時會是哪些人（並列的都列出來）、這一場已經頒過什麼。只給控台。 */
app.post('/api/live/:eventId/award/ranks', async (c) => {
  const user = await consoleUser(c);
  if (user instanceof Response) return user;
  const eventId = c.req.param('eventId');
  const body = await jsonBody(c, 1024);
  if (typeof body.game !== 'string' || !UUID.test(body.game)) return err(RULE_ERRORS.quiz_game_not_found![0], 404, 'quiz_game_not_found');
  if (!INT4(body.top)) return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  const v = await liveCall<Record<string, unknown>>(c, 'select app.live_quiz_ranks($1, $2, $3, $4) as v', [eventId, user, body.game, body.top]);
  if (v instanceof Response) return v;
  return noStore(c.json(v));
});

/** 把一個獎頒給一場問答的前幾名，舞台顯示「問答頒獎」（沒有抽獎動畫）。同一個 request 再送一次不會多頒。 */
app.post('/api/live/:eventId/award/quiz', async (c) => {
  const held = await holderUser(c);
  if (held instanceof Response) return held;
  const user = held.user;
  const eventId = c.req.param('eventId');
  // 不頒的人最多就是名單上的人（並列很多時可能好幾百位），一位 39 個字元
  const body = await jsonBody(c, 256 * 1024);
  if (typeof body.game !== 'string' || !UUID.test(body.game)) return err(RULE_ERRORS.quiz_game_not_found![0], 404, 'quiz_game_not_found');
  if (typeof body.request !== 'string' || !UUID.test(body.request) || !INT4(body.epoch) || !INT4(body.top)
    || typeof body.confirm !== 'string' || !/^[0-9a-f]{64}$/.test(body.confirm) || !Array.isArray(body.exclude) || !body.exclude.every((x) => typeof x === 'string' && UUID.test(x))) {
    return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  }
  if (!TEXT(body.name, 200) || !(body.provider === undefined || body.provider === null || TEXT(body.provider, 200))) {
    return err(RULE_ERRORS.bad_prize![0], 400, 'bad_prize');
  }
  const v = await liveCall<RevealedRow>(c, `select app.award_quiz($1, $2, ${gate(11, 3)}, $4, $5, $6, $7::uuid[], $8, $9, $10) as v`,
    [eventId, user, body.epoch, body.request, body.game, body.top, body.exclude, body.name, body.provider ?? null, body.confirm, held.device]);
  if (v instanceof Response) return v;
  drawChanged(c, eventId, v.draw);
  const view = revealedView(eventId, v);
  return noStore(c.json({ view, stage: await stageDraw(c, eventId, view) }));
});

// 遊戲贏家頒獎（AC-GAM-10）：贏家由資料庫裡的遊戲紀錄決定，控台只送哪一場、不頒給誰、什麼獎，不能說頒給誰。
/** 最近結束的遊戲各有哪些贏家。只給控台。 */
app.post('/api/live/:eventId/award/party-winners', async (c) => {
  const user = await consoleUser(c);
  if (user instanceof Response) return user;
  const v = await liveCall<Record<string, unknown>>(c, 'select app.live_party_winners($1, $2) as v', [c.req.param('eventId'), user]);
  return v instanceof Response ? v : noStore(c.json(v));
});
app.post('/api/live/:eventId/award/party', async (c) => {
  const held = await holderUser(c);
  if (held instanceof Response) return held;
  const eventId = c.req.param('eventId');
  const body = await jsonBody(c, 256 * 1024);
  if (typeof body.game !== 'string' || !UUID.test(body.game) || typeof body.request !== 'string' || !UUID.test(body.request) || !INT4(body.epoch)
    || typeof body.confirm !== 'string' || !/^[0-9a-f]{64}$/.test(body.confirm) || !Array.isArray(body.exclude) || !body.exclude.every((x) => typeof x === 'string' && UUID.test(x))) {
    return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  }
  if (!TEXT(body.name, 200) || !(body.provider === undefined || body.provider === null || TEXT(body.provider, 200))) return err(RULE_ERRORS.bad_prize![0], 400, 'bad_prize');
  const v = await liveCall<RevealedRow>(c, `select app.award_party($1, $2, ${gate(10, 3)}, $4, $5, $6::uuid[], $7, $8, $9) as v`,
    [eventId, held.user, body.epoch, body.request, body.game, body.exclude, body.name, body.provider ?? null, body.confirm, held.device]);
  if (v instanceof Response) return v;
  drawChanged(c, eventId, v.draw);
  const view = revealedView(eventId, v);
  return noStore(c.json({ view, stage: await stageDraw(c, eventId, view) }));
});

// ---------------------------------------------------------------- 問答（控台）

/** 呼叫房間物件，最多等 4 秒；沒回應丟出例外（由呼叫的地方回 503）。 */
async function roomCall<T>(c: Context<{ Bindings: Env; Variables: Vars }>, eventId: string, fn: (stub: DurableObjectStub<import('./room.js').EventRoom>) => Promise<T>, ms = 4000): Promise<T> {
  const stub = c.env.EVENT_ROOM.get(c.env.EVENT_ROOM.idFromName(eventId), { locationHint: 'apac' });
  return Promise.race([fn(stub), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('房間沒有回應')), ms))]);
}
const roomDown = () => Response.json({ error: '現場的連線暫時沒有回應，請再按一次。', code: 'room_unavailable' }, { status: 503 });

/** 控台的遊戲面板：主控權編號、報到人數（AC-GAM-02） */
app.post('/api/live/:eventId/party/board', async (c) => {
  const user = await consoleUser(c);
  if (user instanceof Response) return user;
  const v = await liveCall<{ epoch: number; status: string; on: boolean; here: number; total: number }>(c, 'select app.live_party($1, $2) as v', [c.req.param('eventId'), user]);
  return v instanceof Response ? v : noStore(c.json(v));
});
/** 開始一場遊戲。只收「哪一個遊戲、怎麼玩」，沒有任何欄位能指定結果或指定誰（AC-GAM-03、04） */
app.post('/api/live/:eventId/party/start', async (c) => {
  const held = await holderUser(c);
  if (held instanceof Response) return held;
  const body = await jsonBody(c, 1024);
  const opts = toPartyOptions(body.options);
  if (!isPartyKind(body.kind) || !opts || typeof body.request !== 'string' || !UUID.test(body.request) || !INT4(body.epoch)) return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  if (body.kind === 'song' && !opts.licensed) return err(RULE_ERRORS.party_license![0], 409, 'party_license');
  if (body.epoch !== held.epoch) return controlLost();
  const eventId = c.req.param('eventId');
  let r: QuizStartResult;
  try {
    r = (await roomCall(c, eventId, (room) => room.partyStart(eventId, { user: held.user, kind: body.kind as PartyKind, opts, epoch: held.epoch, request: body.request as string }) as Promise<QuizStartResult>, 9000)) as QuizStartResult;
  } catch { return roomDown(); }
  if (r.ok) return noStore(c.json({ game: r.game }));
  const e = RULE_ERRORS[r.code];
  if (!e || e[1] === 403) return e ? err('請重新登入。', 401) : err(RULE_ERRORS.party_state![0], 409, 'party_state');
  return err(e[0], e[1], r.code);
});
/** 遊戲的指令：下一步、取消倒數、提前截止、結束。step 是控台看到的編號（連點兩下只算一次） */
app.post('/api/live/:eventId/party/command', async (c) => {
  const held = await holderUser(c);
  if (held instanceof Response) return held;
  const eventId = c.req.param('eventId');
  const body = await jsonBody(c, 1024);
  if (typeof body.game !== 'string' || !UUID.test(body.game)) return err(RULE_ERRORS.party_not_found![0], 404, 'party_not_found');
  if (!(PARTY_COMMANDS as readonly unknown[]).includes(body.cmd) || !INT4(body.step) || !INT4(body.epoch)) return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  if (body.epoch !== held.epoch) return controlLost();
  let r: PartyCommandResult;
  try {
    r = (await roomCall(c, eventId, (room) => room.partyCommand(eventId, body.game as string, body.cmd as PartyCommand, body.step as number, held.epoch) as Promise<PartyCommandResult>, 9000)) as PartyCommandResult;
  } catch { return roomDown(); }
  if (r.ok) return noStore(c.json({ view: r.view }));
  if (r.error === 'no_game') return err(RULE_ERRORS.party_not_found![0], 404, 'party_not_found');
  if (r.error === 'control_lost' || r.error === 'event_offline') return err(RULE_ERRORS[r.error]![0], 409, r.error);
  const code = r.error === 'stale' ? 'party_stale' : 'party_state';
  return noStore(c.json({ error: RULE_ERRORS[code]![0], code, view: r.view }, 409));
});

/** 控台的照片牆：設定、每一張是誰傳的（AC-GAM-15） */
app.post('/api/live/:eventId/photos/board', async (c) => {
  const user = await consoleUser(c);
  if (user instanceof Response) return user;
  // again：控台發現大螢幕上的和資料庫對不上，請房間重讀一次
  const { again } = await jsonBody(c, 1024);
  const v = await liveCall<Record<string, unknown>>(c, 'select app.live_photos($1, $2) as v', [c.req.param('eventId'), user]);
  if (again === true && !(v instanceof Response)) photosChanged(c, c.req.param('eventId'));
  return v instanceof Response ? v : noStore(c.json(v));
});
/** 圖案、每人幾張、先看過再上牆、收不收：只有主控 */
app.post('/api/live/:eventId/photos/set', async (c) => {
  const held = await holderUser(c);
  if (held instanceof Response) return held;
  const body = await jsonBody(c, 1024);
  const setup = toPhotoSetup(body.setup);
  if (!setup || !INT4(body.epoch)) return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  if (body.epoch !== held.epoch) return controlLost();
  const eventId = c.req.param('eventId');
  const v = await liveCall<unknown>(c, 'select app.photo_set($1, $2, $3, $4::jsonb) as v', [eventId, held.user, body.epoch, JSON.stringify(setup)]);
  if (v instanceof Response) return v;
  photosChanged(c, eventId);
  return noStore(c.json({ ok: true }));
});
/** 拿掉、通過、停止某個人上傳：每一台控台都可以 */
app.post('/api/live/:eventId/photos/act', async (c) => {
  const user = await consoleUser(c);
  if (user instanceof Response) return user;
  const body = await jsonBody(c, 32 * 1024);
  if (!['ok', 'off', 'block', 'unblock'].includes(body.act as string) || !Array.isArray(body.ids) || body.ids.length < 1 || body.ids.length > PHOTO_LIMITS.total || !body.ids.every((x) => typeof x === 'string' && UUID.test(x))) return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  const eventId = c.req.param('eventId');
  const may = await liveCall<boolean>(c, 'select app.live_need($1, $2) as v', [eventId, user]);
  if (may instanceof Response) return may;
  const v = await liveCall<unknown>(c, 'select app.photo_act($1, $2, $3, $4::uuid[]) as v', [eventId, user, body.act, body.ids]);
  if (v instanceof Response) return v;
  // 拿掉的照片，這裡留著的那一份也不要了
  assetCache.purge(`${eventId}/photo-`);
  photosChanged(c, eventId);
  return noStore(c.json({ ok: true }));
});

/** 控台的問答面板：這場活動的題庫（只有名稱與題數，不含答案）。 */
app.post('/api/live/:eventId/quiz/board', async (c) => {
  const user = await consoleUser(c);
  if (user instanceof Response) return user;
  const eventId = c.req.param('eventId');
  const v = await liveCall<{ epoch: number; status: string; quizzes: { id: string; name: string; count: number }[] }>(c, 'select app.live_quiz_board($1, $2) as v', [eventId, user]);
  if (v instanceof Response) return v;
  return noStore(c.json(v));
});

/** 開始一場問答：資料庫建好場次（抄下題目），房間物件進大廳，舞台切到問答。同一個 request 再送一次不會開第二場。 */
app.post('/api/live/:eventId/quiz/start', async (c) => {
  const held = await holderUser(c);
  if (held instanceof Response) return held;
  const user = held.user;
  const eventId = c.req.param('eventId');
  const body = await jsonBody(c, 8 * 1024);
  if (typeof body.quiz !== 'string' || !UUID.test(body.quiz)) return err(RULE_ERRORS.quiz_not_found![0], 404, 'quiz_not_found');
  if (typeof body.request !== 'string' || !UUID.test(body.request) || !INT4(body.epoch)) return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  // 模式：個人（每人一支手機）或舞台（以桌或隊計分）；排行榜前 5 或前 10 名（沒帶就是 5）
  const mode = body.mode === undefined ? 'solo' : body.mode;
  const top = body.top === undefined ? 5 : body.top;
  if ((mode !== 'solo' && mode !== 'stage') || (top !== 5 && top !== 10)) return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  // 舞台模式自訂隊名；沒帶就依桌次分隊（資料庫從名單的桌次產生）
  let teams: string[] | undefined;
  if (mode === 'stage' && body.teams !== undefined) {
    const t = checkTeams(body.teams);
    if (!t.ok) return err(t.error, 400, 'bad_teams');
    teams = t.teams;
  }
  // 開始由房間物件決定（它的佇列一次只處理一個，不會同時開兩場）；資料庫的場次也是房間在佇列裡建的
  // 交給房間的是剛確認過裝置的世代編號：控台自己帶的對不上（包含故意帶下一個編號）就擋下
  if (body.epoch !== held.epoch) return controlLost();
  let r: QuizStartResult;
  try {
    r = (await roomCall(c, eventId, (room) => room.quizStart(eventId, {
      user, quiz: body.quiz as string, epoch: body.epoch as number, request: body.request as string, mode, top, ...(teams ? { teams } : {}),
    }) as Promise<QuizStartResult>, 9000)) as QuizStartResult;
  } catch { return roomDown(); }
  if (!r.ok) {
    const e = RULE_ERRORS[r.code];
    // 和其他控台路由一樣：不是成員（已被移出）一律請他重新登入
    if (!e || e[1] === 403) return e ? err('請重新登入。', 401) : err(RULE_ERRORS.quiz_state![0], 409, 'quiz_state');
    return err(e[0], e[1], r.code);
  }
  return noStore(c.json({ game: r.game }));
});

/** 控台的問答指令：下一步、取消倒數、提前結束本題、作廢本題、結束。step 是控台看到的步驟編號（連點兩下只算一次）。 */
app.post('/api/live/:eventId/quiz/command', async (c) => {
  const held = await holderUser(c);
  if (held instanceof Response) return held;
  const user = held.user;
  const eventId = c.req.param('eventId');
  const body = await jsonBody(c, 1024);
  if (typeof body.game !== 'string' || !UUID.test(body.game)) return err(RULE_ERRORS.quiz_not_found![0], 404, 'quiz_not_found');
  if (!(QUIZ_COMMANDS as readonly unknown[]).includes(body.cmd) || !INT4(body.step) || !INT4(body.epoch)) return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  const ok = await liveCall<boolean>(c, `select app.live_quiz_check($1, $2, ${gate(4, 3)}) as v`, [eventId, user, body.epoch, held.device]);
  if (ok instanceof Response) return ok;
  let r: QuizCommandResult;
  // 房間在佇列裡真的要執行時會再向資料庫確認一次世代編號與離線狀態（指令可能排在接手的後面）
  try { r = (await roomCall(c, eventId, (room) => room.quizCommand(eventId, body.game as string, body.cmd as QuizCommand, body.step as number, held.epoch, INT4(body.total) ? body.total : undefined) as Promise<QuizCommandResult>)) as QuizCommandResult; } catch { return roomDown(); }
  if (r.ok) return noStore(c.json({ view: r.view }));
  if (r.error === 'no_game') return err(RULE_ERRORS.quiz_not_found![0], 404, 'quiz_not_found');
  if (r.error === 'control_lost' || r.error === 'event_offline') return err(RULE_ERRORS[r.error]![0], 409, r.error);
  const code = r.error === 'stale' ? 'quiz_stale' : 'quiz_state';
  return noStore(c.json({ error: RULE_ERRORS[code]![0], code, view: r.view as QuizView | undefined }, 409));
});

/** 進行中這一場的題目（含正解）與出過幾題：只給主控的控台，用來改還沒出的題目。 */
app.post('/api/live/:eventId/quiz/questions', async (c) => {
  const held = await holderUser(c);
  if (held instanceof Response) return held;
  const eventId = c.req.param('eventId');
  const body = await jsonBody(c, 1024);
  if (typeof body.game !== 'string' || !UUID.test(body.game)) return err(RULE_ERRORS.quiz_not_found![0], 404, 'quiz_not_found');
  if (!INT4(body.epoch)) return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  const ok = await liveCall<boolean>(c, `select app.live_quiz_check($1, $2, ${gate(4, 3)}) as v`, [eventId, held.user, body.epoch, held.device]);
  if (ok instanceof Response) return ok;
  type Got = QuizQuestions | 'control_lost' | 'event_offline' | null;
  let r: Got;
  try { r = (await roomCall(c, eventId, (room) => room.quizQuestions(eventId, body.game as string, held.epoch) as Promise<Got>, 9000)) as Got; } catch { return roomDown(); }
  if (typeof r === 'string') return err(RULE_ERRORS[r]![0], RULE_ERRORS[r]![1], r);
  if (!r) return err(RULE_ERRORS.quiz_not_found![0], 404, 'quiz_not_found');
  return noStore(c.json(gameQuestions(eventId, r)));
});
const gameQuestions = (eventId: string, r: QuizQuestions) => ({ fixed: r.fixed, rev: r.rev, questions: r.questions.map((q) => ({ ...q, image: q.id && q.image ? questionImageUrl(eventId, q.id, q.image) : null })) });

/** 問答進行中改還沒出的題目：fixed 是控台看到的「出過幾題」，rest 是後面整段（順序就是出題順序），rev 是讀到的那一版。題庫不動。 */
app.post('/api/live/:eventId/quiz/edit', async (c) => {
  const held = await holderUser(c);
  if (held instanceof Response) return held;
  const eventId = c.req.param('eventId');
  const body = await jsonBody(c, 256 * 1024);
  if (typeof body.game !== 'string' || !UUID.test(body.game)) return err(RULE_ERRORS.quiz_not_found![0], 404, 'quiz_not_found');
  if (!INT4(body.epoch) || !INT4(body.fixed) || body.fixed < 0 || typeof body.rev !== 'string') return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  const rest = questionList(body.rest, body.fixed);
  if (rest instanceof Response) return rest;
  const ok = await liveCall<boolean>(c, `select app.live_quiz_check($1, $2, ${gate(4, 3)}) as v`, [eventId, held.user, body.epoch, held.device]);
  if (ok instanceof Response) return ok;
  let r: QuizEditResult;
  try { r = (await roomCall(c, eventId, (room) => room.quizEdit(eventId, body.game as string, body.fixed as number, rest, held.user, held.epoch, body.rev as string) as Promise<QuizEditResult>, 9000)) as QuizEditResult; } catch { return roomDown(); }
  if (r.ok) return noStore(c.json(gameQuestions(eventId, r)));
  const code = { stale: 'quiz_edit_stale', changed: 'quiz_edit_changed', behind: 'quiz_state', bad_state: 'quiz_edit_done', no_game: 'quiz_not_found' }[r.error as string] ?? r.error;
  return err(RULE_ERRORS[code]![0], RULE_ERRORS[code]![1], code);
});

/** 舞台換一種排行（個人、各桌平均、各部門平均；null 是原本的畫面）。只在排行榜階段與結束後，不影響計分與流程。 */
app.post('/api/live/:eventId/quiz/show', async (c) => {
  const held = await holderUser(c);
  if (held instanceof Response) return held;
  const eventId = c.req.param('eventId');
  const body = await jsonBody(c, 1024);
  if (typeof body.game !== 'string' || !UUID.test(body.game)) return err(RULE_ERRORS.quiz_not_found![0], 404, 'quiz_not_found');
  if (!(body.by === null || (RANK_VIEWS as readonly unknown[]).includes(body.by)) || !INT4(body.epoch)) return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  const ok = await liveCall<boolean>(c, `select app.live_quiz_check($1, $2, ${gate(4, 3)}) as v`, [eventId, held.user, body.epoch, held.device]);
  if (ok instanceof Response) return ok;
  let r: QuizShowResult;
  try { r = (await roomCall(c, eventId, (room) => room.quizShow(eventId, body.game as string, body.by as RankView | null, held.epoch) as Promise<QuizShowResult>, 9000)) as QuizShowResult; } catch { return roomDown(); }
  if (r.ok) return noStore(c.json({ view: r.view }));
  if (r.error === 'no_game') return err(RULE_ERRORS.quiz_not_found![0], 404, 'quiz_not_found');
  const code = r.error === 'bad_state' ? 'quiz_state' : r.error;
  return err(RULE_ERRORS[code]![0], 409, code);
});

const TEAM_COMMANDS = ['next', 'score', 'adjust', 'end'] as const;

/** 舞台模式的指令：下一步、計分（勾選答對的隊伍）、加減分、結束。step 是控台看到的步驟編號。 */
app.post('/api/live/:eventId/team/command', async (c) => {
  const held = await holderUser(c);
  if (held instanceof Response) return held;
  const user = held.user;
  const eventId = c.req.param('eventId');
  const body = await jsonBody(c, 2048);
  if (typeof body.game !== 'string' || !UUID.test(body.game)) return err(RULE_ERRORS.quiz_not_found![0], 404, 'quiz_not_found');
  if (!(TEAM_COMMANDS as readonly unknown[]).includes(body.cmd) || !INT4(body.step) || !INT4(body.epoch)) return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  let command: TeamCommand;
  if (body.cmd === 'score') {
    if (!Array.isArray(body.correct) || body.correct.length > 60 || !body.correct.every((i) => Number.isInteger(i))) return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
    command = { cmd: 'score', correct: body.correct as number[] };
  } else if (body.cmd === 'adjust') {
    if (!Number.isInteger(body.team) || !Number.isInteger(body.delta)) return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
    command = { cmd: 'adjust', team: body.team as number, delta: body.delta as number };
  } else {
    command = { cmd: body.cmd as 'next' | 'end' };
  }
  const ok = await liveCall<boolean>(c, `select app.live_quiz_check($1, $2, ${gate(4, 3)}) as v`, [eventId, user, body.epoch, held.device]);
  if (ok instanceof Response) return ok;
  let r: TeamCommandResult;
  try { r = (await roomCall(c, eventId, (room) => room.teamCommand(eventId, body.game as string, command, body.step as number, user, held.epoch, INT4(body.total) ? body.total : undefined) as Promise<TeamCommandResult>, 9000)) as TeamCommandResult; } catch { return roomDown(); }
  if (r.ok) return noStore(c.json({ view: r.view }));
  if (r.error === 'no_game') return err(RULE_ERRORS.quiz_not_found![0], 404, 'quiz_not_found');
  if (r.error === 'bad_option') return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  if (r.error === 'control_lost' || r.error === 'event_closed' || r.error === 'event_offline') return err(RULE_ERRORS[r.error]![0], 409, r.error);
  const code = r.error === 'stale' ? 'quiz_stale' : 'quiz_state';
  return noStore(c.json({ error: RULE_ERRORS[code]![0], code, view: r.view }, 409));
});

// ---------------------------------------------------------------- 主視覺（公開）
// 主色、logo、背景圖會投在大螢幕上，不是機密：舞台與參加者手機用活動編號就能讀，不必登入。
type LookRow = { theme?: unknown; flat?: unknown; primary?: unknown; trial?: unknown; rehearsal?: unknown; assets?: unknown; claim?: unknown } | null;

/** 公開的主視覺端點每次沒命中快取都要讀資料庫：同一個來源太頻繁就請它稍等（門檻和換憑證一樣，各算各的）。 */
async function lookAllowed(c: Context<{ Bindings: Env; Variables: Vars }>, part = ''): Promise<boolean> {
  const source = c.req.header('cf-connecting-ip') ?? 'unknown';
  return c.env.SESSION_LIMITER.limit({ key: `look${part}:${source}` }).then(
    (r) => r.success,
    (e: unknown) => {
      console.error(JSON.stringify({ at: 'limiter_failed', message: String((e as Error)?.message ?? e).slice(0, 200) }));
      return true;
    },
  );
}
const busy = () => Response.json({ error: '現在人數較多，請稍等幾秒再試。', code: 'rate_limited' }, { status: 429, headers: { 'retry-after': '5' } });

app.get('/api/look/:eventId', async (c) => {
  const eventId = c.req.param('eventId');
  if (!UUID.test(eventId)) return err(NO_EVENT, 404);
  if (!(await lookAllowed(c))) return busy();
  const [row] = await queryOnce<{ name: string; look: LookRow; running: boolean }>(c.env, 'select name, look, app.event_running($1) as running from app.event_look($1)', [eventId]);
  if (!row) return err(NO_EVENT, 404);
  const res = c.json({ name: row.name, look: publicLook(buildLook(eventId, row.look)), ...(row.running ? { running: true } : {}) });
  res.headers.set('cache-control', 'no-store');
  return res;
});

/** 見 asset-cache.ts：同一張圖同時只讀一次資料庫；放 60 秒重新確認。這個執行個體自己處理的換圖、移除會立刻清掉。 */
const assetCache = new AssetCache();
class RateLimited extends Error {}

app.get('/api/look/:eventId/:file', async (c) => {
  const eventId = c.req.param('eventId');
  const file = c.req.param('file');
  const m = /^(logo|bg|bg_small|seatmap|bg_(?:standby|welcome|intro|draw|quiz|rules|winners))-([0-9a-f]{16})$/.exec(file);
  // 獎項、題目、舞台的圖片與出場頁的照片：種類-編號-指紋
  const pm = m ? null : /^(prize|question|stage|intro|photo)-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-([0-9a-f]{16})$/.exec(file);
  if (!UUID.test(eventId) || (!m && !pm)) return err('找不到這張圖，請重新整理。', 404);
  let hit;
  try {
    hit = await assetCache.get(`${eventId}/${file}`, async () => {
      // 照片牆一次會要幾百張：照編號分成幾組算，舞台剛打開不會擋到自己
      if (!(await lookAllowed(c, pm?.[1] === 'photo' ? pm[2]![0] : ''))) throw new RateLimited();
      // 指紋在資料庫裡比對：對不上（圖已經換掉或移除）就不會把圖讀出來
      const [row] = m
        ? await queryOnce<{ content_type: string; bytes: Uint8Array }>(c.env, 'select content_type, bytes from app.event_asset($1, $2, $3)', [eventId, m[1], m[2]])
        : await queryOnce<{ content_type: string; bytes: Uint8Array }>(c.env, `select content_type, bytes from app.${pm![1] as 'prize' | 'question' | 'stage' | 'intro' | 'photo'}_image($1, $2, $3)`, [eventId, pm![2], pm![3]]);
      return row ? { type: row.content_type, bytes: new Uint8Array(row.bytes) } : null;
    });
  } catch (e) {
    if (e instanceof RateLimited) return busy();
    throw e;
  }
  if (!hit) return err('找不到這張圖，請重新整理。', 404);
  return new Response(hit.bytes, {
    headers: {
      'content-type': hit.type,
      'content-length': String(hit.bytes.byteLength),
      // 座位圖可能印著姓名、全螢幕圖片與出場頁有人像：刪除後瀏覽器最多再留 1 小時；其他圖片網址帶指紋，可以長期快取
      'cache-control': c.req.path.includes('/photo-') ? 'private, max-age=3600' : /\/(seatmap|stage|intro)-/.test(c.req.path) ? 'public, max-age=3600' : 'public, max-age=31536000, immutable',
      'content-disposition': 'inline',
    },
  });
});

// ---------------------------------------------------------------- 報到站（連結＋PIN，不用帳號）
// 連結金鑰、PIN、個人碼、搜尋的姓名都放在請求內容，不放網址：網址會留在存取紀錄裡。
// 報到站每個請求都帶登入時拿到的憑證；資料庫每次都確認連結沒被停用，所以停用後下一個請求就失效。

function stationToken(c: Context): string | null {
  return /^Station ([A-Za-z0-9_-]{43})$/.exec(c.req.header('authorization') ?? '')?.[1] ?? null;
}

/** 沒帶報到站憑證的請求：在看任何內容之前就擋下。 */
const noStation = () => err(RULE_ERRORS.station_revoked![0], 401, 'station_revoked');

/** 呼叫一個報到站的資料庫函式（第一個參數一定是憑證）。規則錯誤轉成看得懂的回應。 */
async function stationCall(c: Context<{ Bindings: Env; Variables: Vars }>, fn: string, params: unknown[], casts: string[] = []): Promise<Record<string, unknown> | Response> {
  const token = stationToken(c);
  if (!token) return noStation();
  const args = ['$1', ...params.map((_, i) => `$${i + 2}${casts[i] ?? ''}`)].join(', ');
  try {
    const [row] = await queryOnce<{ v: Record<string, unknown> }>(c.env, `select app.${fn}(${args}) as v`, [token, ...params]);
    return row!.v;
  } catch (e) {
    const known = ruleError(e) ?? dataError(e, '資料重複了，請重新操作一次。');
    if (known) return known;
    throw e;
  }
}

/** 報到站的報到、取消、現場新增做完之後：通知房間更新人數與當事人的手機。回傳原本的結果。 */
function stationDone(c: Context<{ Bindings: Env; Variables: Vars }>, v: Record<string, unknown>): Record<string, unknown> {
  const attendee = v.attendee as { id?: string; eventId?: string } | undefined;
  if (attendee?.id && attendee.eventId && (v.result === 'ok' || v.result === 'cancelled')) {
    checkinChanged(c, attendee.eventId, attendee.id);
  }
  return v;
}

app.post('/api/station/:eventCode/login', async (c) => {
  const eventCode = c.req.param('eventCode');
  const body = await jsonBody(c, 4096);
  const key = typeof body.key === 'string' ? body.key : '';
  const pin = typeof body.pin === 'string' ? body.pin : '';
  const name = typeof body.name === 'string' ? body.name.normalize('NFKC').trim().slice(0, 30) : '';
  const badLink = () => err('這個報到站連結無效或已經停用，請向主辦確認。', 404, 'bad_link');
  if (!/^[a-z0-9]{6,12}$/.test(eventCode) || !/^[A-Za-z0-9_-]{20,64}$/.test(key)) return badLink();
  const source = c.req.header('cf-connecting-ip') ?? 'unknown';
  const allowed = await c.env.SESSION_LIMITER.limit({ key: `station:${source}` }).then((r) => r.success, () => true);
  if (!allowed) return busy();
  const [r] = await queryOnce<{ status: string; token: string | null; retry_after: number | null; attempts_left: number | null }>(
    c.env, 'select * from app.station_login($1, $2, $3, $4)', [eventCode, key, pin, name],
  );
  switch (r?.status) {
    case 'ok':
      // 記下是哪一個瀏覽器（顧場畫面用：重新登入的不算另一台）。記不成不影響登入
      if (typeof body.device === 'string' && DEVICE.test(body.device)) {
        await queryOnce(c.env, 'select app.station_device($1, $2)', [r.token, (await sha256Hex(body.device)).slice(0, 16)]).catch(() => undefined);
      }
      return c.json({ token: r.token });
    case 'bad_pin':
      return Response.json({ error: `PIN 不正確，還可以再試 ${r.attempts_left} 次。忘記的話請問主辦。`, code: 'bad_pin', attemptsLeft: r.attempts_left }, { status: 401 });
    case 'locked': {
      const seconds = Math.max(1, r.retry_after ?? 600);
      return Response.json(
        { error: `PIN 輸錯太多次，請 ${Math.ceil(seconds / 60)} 分鐘後再試，或請主辦確認 PIN。`, code: 'locked', retryAfter: seconds },
        { status: 429, headers: { 'retry-after': String(seconds) } },
      );
    }
    case 'too_many':
      return err('這場活動登記的報到站裝置太多了，請向主辦確認。', 409, 'too_many');
    default:
      return badLink();
  }
});

app.get('/api/station/state', async (c) => {
  const v = await stationCall(c, 'station_state', []);
  if (v instanceof Response) return v;
  const event = v.event as { id: string };
  const res = c.json({ ...v, look: publicLook(buildLook(event.id, v.look as LookRow)), seats: guestSeats(v.seats) });
  res.headers.set('cache-control', 'no-store');
  return res;
});

/** 報到站要顯示的活動 QR（自助報到）：憑證上那一場活動的。 */
app.post('/api/station/self-qr', async (c) => {
  const v = await stationCall(c, 'station_self_qr', []);
  return v instanceof Response ? v : selfQrBody(c, v as { code: string; mode: string; status: string });
});

/** 登出這台裝置：憑證馬上失效。已經失效的也回 204。 */
app.post('/api/station/logout', async (c) => {
  const token = stationToken(c);
  if (!token) return noStation();
  await queryOnce(c.env, 'select app.station_logout($1)', [token]);
  return c.body(null, 204);
});

/** 報到站的瀏覽器錯誤：和控台、舞台一樣只收種類與位置。 */
app.post('/api/station/report', async (c) => {
  const token = stationToken(c);
  if (!token) return noStation();
  if (await reportLimited(c, token)) return c.body(null, 429);
  const errors = cleanReport(await jsonBody(c, 8192));
  if (errors.length === 0) return c.body(null, 204);
  try {
    const [row] = await queryOnce<{ v: boolean }>(c.env, 'select app.station_report($1, $2::jsonb) as v', [token, JSON.stringify(errors)]);
    return row?.v ? c.body(null, 204) : noStation();
  } catch {
    return c.body(null, 503);
  }
});

/** 報到：掃到的個人 QR（code），或搜尋結果裡的那個人（attendee）。id 由裝置產生，重送不會變兩筆。 */
app.post('/api/station/checkin', async (c) => {
  if (!stationToken(c)) return noStation();
  const body = await jsonBody(c, 4096);
  if (typeof body.id !== 'string' || !UUID.test(body.id)) return err(RULE_ERRORS.bad_checkin_id![0], 400, 'bad_checkin_id');
  if (typeof body.attendee === 'string') {
    if (!UUID.test(body.attendee)) return err(RULE_ERRORS.attendee_not_found![0], 404, 'attendee_not_found');
    const v = await stationCall(c, 'station_checkin_attendee', [body.id, body.attendee]);
    return v instanceof Response ? v : c.json(stationDone(c, v));
  }
  // 看不懂的內容也照樣問資料庫：還沒開放、報到站被停用這些狀況要先回報
  const code = typeof body.code === 'string' ? personalCodeFromScan(body.code) : null;
  const parsed = code ? parsePersonalCode(code) : null;
  const v = await stationCall(c, 'station_checkin_code', [body.id, parsed?.shortId ?? null, parsed?.sig ?? null]);
  return v instanceof Response ? v : c.json(stationDone(c, v));
});

app.post('/api/station/search', async (c) => {
  if (!stationToken(c)) return noStation();
  const body = await jsonBody(c, 4096);
  const q = typeof body.q === 'string' ? body.q.slice(0, 50) : '';
  const v = await stationCall(c, 'station_search', [q]);
  return v instanceof Response ? v : c.json(v);
});

app.post('/api/station/cancel', async (c) => {
  if (!stationToken(c)) return noStation();
  const body = await jsonBody(c, 4096);
  if (typeof body.id !== 'string' || !UUID.test(body.id)) return err(RULE_ERRORS.bad_checkin_id![0], 400, 'bad_checkin_id');
  if (typeof body.attendee !== 'string' || !UUID.test(body.attendee)) return err(RULE_ERRORS.attendee_not_found![0], 404, 'attendee_not_found');
  const v = await stationCall(c, 'station_cancel', [body.id, body.attendee]);
  return v instanceof Response ? v : c.json(stationDone(c, v));
});

// 領獎（AC-DRW-09）。兌獎碼、個人碼、搜尋的姓名都放在請求內容。
const REDEEM_CODE = /^P\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9_-]{16})$/;

/** 領獎做完之後：通知當事人的手機重讀；attendee、eventId 只在這裡用，不送到報到站。 */
function claimDone(c: Context<{ Bindings: Env; Variables: Vars }>, v: Record<string, unknown>): Record<string, unknown> {
  const { attendee, eventId, ...rest } = v as { attendee?: string; eventId?: string; result?: string };
  if (attendee && eventId && (rest.result === 'claimed' || rest.result === 'unclaimed')) prizeChanged(c, eventId, [attendee]);
  return rest;
}

/** 找得獎紀錄：掃到的個人 QR（code），或搜尋姓名、員工編號、部門（q）。 */
app.post('/api/station/prizes', async (c) => {
  if (!stationToken(c)) return noStation();
  const body = await jsonBody(c, 4096);
  if (typeof body.code === 'string') {
    const code = personalCodeFromScan(body.code);
    const parsed = code ? parsePersonalCode(code) : null;
    // 看不懂的內容用一個不存在的編號去問：報到站被停用、活動還沒開放這些狀況要先回報
    const v = await stationCall(c, 'station_prize_rows', [null, parsed?.shortId ?? -1, parsed?.sig ?? null]);
    return v instanceof Response ? v : noStore(c.json(v));
  }
  const q = typeof body.q === 'string' && !body.q.includes('\u0000') ? body.q.slice(0, 50) : '';
  const v = await stationCall(c, 'station_prize_rows', [q, null, null]);
  return v instanceof Response ? v : noStore(c.json(v));
});

/** 標示已領取：掃到的兌獎 QR（code），或清單上的那一筆（winner）。id 由裝置產生，重送不會變兩筆。 */
app.post('/api/station/claim', async (c) => {
  if (!stationToken(c)) return noStation();
  const body = await jsonBody(c, 4096);
  if (typeof body.id !== 'string' || !UUID.test(body.id)) return err(RULE_ERRORS.bad_claim_id![0], 400, 'bad_claim_id');
  if (typeof body.winner === 'string') {
    if (!UUID.test(body.winner)) return err(RULE_ERRORS.winner_not_found![0], 404, 'winner_not_found');
    const v = await stationCall(c, 'station_claim', [body.id, body.winner]);
    return v instanceof Response ? v : noStore(c.json(claimDone(c, v)));
  }
  const m = typeof body.code === 'string' ? REDEEM_CODE.exec(body.code.trim()) : null;
  const v = await stationCall(c, 'station_claim_code', [body.id, m?.[1] ?? null, m?.[2] ?? null]);
  return v instanceof Response ? v : noStore(c.json(claimDone(c, v)));
});

/** 取消領取（按錯時）。 */
app.post('/api/station/claim/cancel', async (c) => {
  if (!stationToken(c)) return noStation();
  const body = await jsonBody(c, 4096);
  if (typeof body.id !== 'string' || !UUID.test(body.id)) return err(RULE_ERRORS.bad_claim_id![0], 400, 'bad_claim_id');
  if (typeof body.winner !== 'string' || !UUID.test(body.winner)) return err(RULE_ERRORS.winner_not_found![0], 404, 'winner_not_found');
  // claim：畫面上看到的那一筆領取。別台已經取消又重新領過的話就不是同一筆了，不能取消到新的那一筆
  if (typeof body.claim !== 'string' || !UUID.test(body.claim)) return err(RULE_ERRORS.claim_changed![0], 409, 'claim_changed');
  const v = await stationCall(c, 'station_claim_cancel', [body.id, body.winner, body.claim]);
  return v instanceof Response ? v : noStore(c.json(claimDone(c, v)));
});

/**
 * 現場新增來賓：姓名、身分類別，桌次選填。新增後直接報到，回傳個人連結讓報到站顯示成 QR。
 * same 是 ask：名單上已經有同名的人就先不新增，回 same_name 與那幾位，讓工作人員選。沒帶（舊版報到站）就直接新增。
 */
app.post('/api/station/walk-in', async (c) => {
  if (!stationToken(c)) return noStation();
  const body = await jsonBody(c, 4096);
  if (typeof body.id !== 'string' || !UUID.test(body.id)) return err(RULE_ERRORS.bad_checkin_id![0], 400, 'bad_checkin_id');
  const str = (v: unknown) => (typeof v === 'string' ? v : null);
  const checked = checkRosterRow({
    row_no: 1, employee_no: null, name: str(body.name) ?? '', department: null, table_label: str(body.table),
    category: str(body.category) ?? 'guest', lottery_eligible: false, hire_date: null, diet: null, tags: [], note: null,
  });
  if ('error' in checked) return err(checked.error === '沒有姓名，或姓名超過 100 個字。' ? '請輸入姓名（100 字以內）。' : checked.error, 400);
  const row = { name: checked.row.name, category: checked.row.category, table_label: checked.row.table_label, ask: body.same === 'ask' };
  const v = await stationCall(c, 'station_walk_in', [body.id, JSON.stringify(row)], ['', '::jsonb']);
  if (v instanceof Response) {
    if (v.status === 409 && ((await v.clone().json()) as { code?: string }).code === 'roster_limit') {
      return err('這場活動的名額已經滿了，不能再現場新增。請聯絡主辦。', 409, 'roster_limit');
    }
    return v;
  }
  if (v.result === 'same_name') return noStore(c.json(v));
  const { code, eventCode, ...rest } = stationDone(c, v) as { code: string; eventCode: string };
  return c.json({ ...rest, link: personalLink(new URL(c.req.url).origin, eventCode, code) }, 201);
});

// 離線報到（AC-OFF-03、AC-OFF-04）-------------------------------------------------
type StationHere = { status: string; opensAt: string | null; rosterVersion: number; codeFloor: number; now: string; counts: unknown; here: [number, number][] };

/** 報到站把名單下載到裝置上（沒有網路時用）：只有必要欄位與個人碼簽章的雜湊，加上同步碼用的金鑰。 */
app.get('/api/station/pack', async (c) => {
  const v = await stationCall(c, 'station_pack', []);
  if (v instanceof Response) return v;
  const event = v.event as { id: string };
  return noStore(c.json({ ...v, look: publicLook(buildLook(event.id, v.look as LookRow)), seats: guestSeats(v.seats) }));
});

/** 誰已報到、名單有沒有換過。報到站存了名單之後定期問。 */
app.get('/api/station/here', async (c) => {
  const v = await stationCall(c, 'station_here', []);
  return v instanceof Response ? v : noStore(c.json(v));
});

/**
 * 補傳離線紀錄（一次最多 200 筆，照序號）。每一筆的形狀在這裡檢查、雜湊在這裡重算；
 * 寫不寫入由資料庫決定，重傳不會變兩筆。現場新增的姓名照線上的規則檢查，不合的那一筆標記略過。
 */
const SYNC_AT_MIN = Date.UTC(2000, 0, 1);
const SYNC_AT_MAX = Date.UTC(2100, 0, 1);
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

type SyncState = { seq: number; hash: string | null; open: number };
type IngestResult = SyncState & { added: number; games: string[]; who: string[]; draws: string[] };
/** 一次上傳最多幾筆（控台會分批） */
const CONTROL_BATCH = 500;

/** 把控台的離線紀錄交給資料庫入帳，再重算離線問答的分數、通知當事人的手機。 */
async function ingestControl(c: Context<{ Bindings: Env; Variables: Vars }>, eventId: string, user: string, tag: string, records: ControlRecord[], skew = 0): Promise<IngestResult | Response> {
  const rows = records.map((r) => {
    let data: unknown = null;
    try { data = JSON.parse(r.data); } catch { /* 內容不是 JSON：當成對不上，不入帳 */ }
    const ok = controlIntact(r) && data !== null && typeof data === 'object' && !Array.isArray(data);
    const at = new Date(Math.min(Math.max(Date.parse(r.at) + skew, SYNC_AT_MIN), SYNC_AT_MAX)).toISOString();
    return { seq: r.seq, id: r.id, kind: r.kind, epoch: r.epoch, at, since: Math.max(-1, Math.min(r.since, 2_000_000_000)), prev: r.prev, hash: r.hash, hashOk: ok, data: ok ? data : {} };
  });
  const v = await liveCall<IngestResult>(c, 'select app.control_ingest($1, $2, $3, $4::jsonb) as v', [eventId, user, tag, JSON.stringify(rows)]);
  if (v instanceof Response) return v;
  for (const game of v.games) {
    const list = await liveCall<{ kind: string; epoch: number; data: unknown }[]>(c, 'select app.control_team_rows($1, $2, $3) as v', [eventId, user, game]);
    if (list instanceof Response) return list;
    const played = replayTeamRows(list);
    if (!played) continue;
    // 筆數一起送：資料庫只在這次算到的筆數不比上次少時才寫（同時有兩次重算時，舊的不會蓋掉新的）
    const saved = await liveCall<null>(c, 'select app.control_team_apply($1, $2, $3, $4::jsonb, $5, $6) as v',
      [eventId, user, game, JSON.stringify(played.flow), played.skipped === 0, played.applied + played.skipped]);
    if (saved instanceof Response) return saved;
  }
  // 回線後補通知：離線期間中獎、作廢、領取的人，手機重讀一次
  prizeChanged(c, eventId, v.who);
  // 補傳的取消、作廢如果是舞台正在顯示的那一輪，舞台跟著換
  later(c, refreshStageDraws(c, eventId, v.draws));
  return v;
}

/** 這台控台的離線紀錄，伺服器收到第幾筆了（控台用來決定從哪裡接著傳、傳完才清掉這台的紀錄）。 */
app.post('/api/live/:eventId/offline/synced', async (c) => {
  const t = await consoleToken(c);
  if (t instanceof Response) return t;
  const eventId = c.req.param('eventId');
  if (!t.device) return err(RULE_ERRORS.not_holder![0], 409, 'not_holder');
  const v = await liveCall<SyncState>(c, 'select app.control_sync_state($1, $2, $3) as v', [eventId, t.user, controlDeviceTag(eventId, t.device)]);
  if (v instanceof Response) return v;
  return noStore(c.json(v));
});

/**
 * 回線後上傳控台的離線紀錄（AC-OFF-06）。只收這台裝置自己的紀錄（代號由憑證裡的裝置編號算出來）；
 * 重傳不會重複；接不上的照樣收下並列進對帳。
 */
app.post('/api/live/:eventId/offline/upload', async (c) => {
  const t = await consoleToken(c);
  if (t instanceof Response) return t;
  const eventId = c.req.param('eventId');
  if (!t.device) return err(RULE_ERRORS.not_holder![0], 409, 'not_holder');
  const body = await jsonBody(c, 4_000_000);
  const bad = () => err(RULE_ERRORS.bad_sync![0], 400, 'bad_sync');
  // 空的一批：控台傳完之後再送一次，讓伺服器補做問答分數重算與通知（上一次可能沒做完）
  if (!Array.isArray(body.records) || body.records.length > CONTROL_BATCH) return bad();
  const tag = controlDeviceTag(eventId, t.device);
  const records: ControlRecord[] = [];
  let last = 0;
  for (const raw of body.records) {
    const r = parseControlRecord(raw);
    if (!r || r.device !== tag || r.seq <= last) return bad();
    last = r.seq;
    records.push(r);
  }
  const v = await ingestControl(c, eventId, t.user, tag, records, clockSkew(body.now));
  if (v instanceof Response) return v;
  return noStore(c.json({ seq: v.seq, hash: v.hash, open: v.open, added: v.added }));
});

/**
 * 匯入控台的備份檔（原本那台電腦不能用了）：主辦在後台匯入。檢查碼用這場活動的控台備份金鑰驗過才收；
 * 檔案裡的裝置要是在這場活動當過主控的那台；之後和上傳走同一條路（重複匯入不會重複入帳）。
 */
async function importControlFile(c: Context<{ Bindings: Env; Variables: Vars }>, eventId: string, user: string, text: unknown): Promise<Response> {
  if (typeof text !== 'string') return err(RULE_ERRORS.bad_sync![0], 400, 'bad_sync');
  const key = await liveCall<string | null>(c, 'select app.control_file_key($1, $2) as v', [eventId, user]);
  if (key instanceof Response) return key;
  if (!key) return err(RULE_ERRORS.bad_sync![0], 400, 'bad_sync');
  const file = readControlFile(syncKeyBytes(key), eventId, text);
  if ('error' in file) {
    return err(file.error === 'event' ? '這個備份檔不是這場活動的。' : file.error === 'mac' || file.error === 'chain' ? '這個備份檔的內容被改過或不完整，不能匯入。' : '這不是控台的備份檔。', 400, 'bad_sync');
  }
  let added = 0;
  let state: SyncState = { seq: 0, hash: null, open: 0 };
  for (let i = 0; i === 0 || i < file.records.length; i += CONTROL_BATCH) {
    const v = await ingestControl(c, eventId, user, file.device, file.records.slice(i, i + CONTROL_BATCH));
    if (v instanceof Response) return v;
    added += v.added;
    state = { seq: v.seq, hash: v.hash, open: v.open };
  }
  return noStore(c.json({ ...state, added, records: file.records.length }));
}

app.post('/api/station/sync', async (c) => {
  if (!stationToken(c)) return noStation();
  const body = await jsonBody(c, 200_000);
  const bad = () => err(RULE_ERRORS.bad_sync![0], 400, 'bad_sync');
  if (typeof body.device !== 'string' || !STATION_DEVICE.test(body.device) || !Array.isArray(body.records) || body.records.length === 0 || body.records.length > 200) return bad();
  const rows: Record<string, unknown>[] = [];
  let last = 0;
  for (const raw of body.records) {
    const r = parseStationRecord(raw);
    // 都是同一台裝置的、照序號由小到大
    if (!r || r.device !== body.device || r.seq <= last) return bad();
    last = r.seq;
    // 裝置的時鐘可以亂到資料庫存不下的年份：先收在合理範圍裡（資料庫還會再夾在「活動建立之後、現在之前」）
    const at = new Date(Math.min(Math.max(Date.parse(r.at), SYNC_AT_MIN), SYNC_AT_MAX)).toISOString();
    const row: Record<string, unknown> = { seq: r.seq, id: r.id, kind: r.kind, method: r.method, at, since: r.since, prev: r.prev, hash: r.hash, hashOk: recordIntact(r) };
    if (r.s !== undefined) row.s = r.s;
    if (r.g !== undefined) row.g = r.g;
    if (r.w !== undefined) row.w = r.w;
    if (r.walkIn && [r.walkIn.name, r.walkIn.category, r.walkIn.table ?? ''].some((t) => LONE_SURROGATE.test(t))) {
      // 不成對的代理字元資料庫存不了：只有這一筆不收，同一批其他的照樣寫
      row.skip = true;
    } else if (r.walkIn) {
      const checked = checkRosterRow({
        row_no: 1, employee_no: null, name: r.walkIn.name, department: null, table_label: r.walkIn.table,
        category: r.walkIn.category || 'guest', lottery_eligible: false, hire_date: null, diet: null, tags: [], note: null,
      });
      if ('error' in checked) row.skip = true;
      else row.walkIn = { name: checked.row.name, category: checked.row.category, table: checked.row.table_label };
    }
    rows.push(row);
  }
  const v = await stationCall(c, 'station_sync', [body.device, JSON.stringify(rows)], ['', '::jsonb']);
  if (v instanceof Response) return v;
  const { changed, eventId, ...rest } = v as { changed: string[]; eventId: string; results: unknown; state: StationHere };
  if (changed.length > 0) {
    const stub = c.env.EVENT_ROOM.get(c.env.EVENT_ROOM.idFromName(eventId), { locationHint: 'apac' });
    // 同一輪通知：每一位當事人的手機，加上整場人數
    later(c, stub.checkinChangedMany(eventId, [...new Set(changed)]));
    // 補傳進來的現場新增可能和別站的重複：重掃一次對帳
    rescan(c, eventId);
  }
  return noStore(c.json(rest));
});

// ---------------------------------------------------------------- 主辦（要登入）
const auth = new Hono<{ Bindings: Env; Variables: Vars }>();

auth.use('*', async (c, next) => {
  let user: AuthUser | null;
  try {
    user = await getUser(c.env, c.req.header('authorization'));
  } catch (e) {
    if (!(e instanceof AuthUnavailable)) throw e;
    const p = recordError(c.env, 'api', 'auth/user', e);
    try { c.executionCtx.waitUntil(p); } catch { void p; }
    return Response.json({ error: '登入服務暫時沒有回應，請稍後再試。', code: 'auth_unavailable' }, { status: 503, headers: { 'retry-after': '3' } });
  }
  if (!user) return err('請重新登入。', 401);
  c.set('user', user);
  c.set('startedAt', Math.floor(Date.now() / 1000));
  await next();
});

auth.onError((e, c) => {
  const known = ruleError(e);
  if (known) return known;
  throw e;
});

/**
 * 決定這個請求用哪個組織：客戶端用 x-org-id 指定（一個人可能被邀請進多個組織），沒指定就用最早加入的。
 * 每個請求都重新查成員資格，被移除後馬上失效；資料庫的資料列權限會再檢查一次。
 */
async function resolveOrg(env: Env, userId: string, requested: string | undefined, eventId: string | undefined): Promise<OrgRef | Response> {
  if (requested !== undefined && !UUID.test(requested)) return err(RULE_ERRORS.not_member![0], 403, 'not_member');
  const { orgs, eventOrg } = await withTx(env, { userId }, async (q) => ({
    orgs: await q<OrgRef & Record<string, unknown>>(
      `select o.id, o.name, m.role, app.rights_of(m) as rights from orgs o join org_members m on m.org_id = o.id
       where m.user_id = $1 order by m.created_at, o.id`,
      [userId],
    ),
    // 控台與舞台只帶活動編號、不帶組織：用活動找組織（只找得到自己是成員的）
    eventOrg: !requested && eventId
      ? (await q<{ id: string | null }>('select app.my_event_org($1) as id', [eventId]))[0]?.id ?? null
      : null,
  }));
  if (requested) {
    return orgs.find((o) => o.id === requested) ?? err(RULE_ERRORS.not_member![0], 403, 'not_member');
  }
  // 指名要某場活動卻沒有任何組織：多半是剛被移除的人開著的控台，講清楚原因
  if (orgs.length === 0 && eventId) return err(RULE_ERRORS.not_member![0], 403, 'not_member');
  return orgs.find((o) => o.id === eventOrg) ?? orgs[0] ?? err('請先建立組織。', 403, 'no_org');
}

auth.get('/me', async (c) => {
  const user = c.get('user');
  const requested = c.req.header('x-org-id');
  // 打開別人給的活動連結：那場活動在自己的另一個組織時，直接切過去（只找得到自己是成員的）
  const eventId = c.req.query('event');
  const { orgs, invites, platform, eventOrg } = await withTx(c.env, { userId: user.id }, async (q) => ({
    orgs: await q<OrgRef & Record<string, unknown>>(
      `select o.id, o.name, m.role, app.rights_of(m) as rights from orgs o join org_members m on m.org_id = o.id
       where m.user_id = $1 order by m.created_at, o.id`,
      [user.id],
    ),
    invites: await q<{ id: string; org_name: string; expires_at: Date }>('select id, org_name, expires_at from app.my_invites()'),
    platform: (await q<{ v: boolean }>('select app.is_platform_admin() as v'))[0]?.v === true,
    eventOrg: eventId && UUID.test(eventId) ? (await q<{ id: string | null }>('select app.my_event_org($1) as id', [eventId]))[0]?.id ?? null : null,
  }));
  const org = (eventOrg && orgs.find((o) => o.id === eventOrg)) || (requested && orgs.find((o) => o.id === requested)) || orgs[0] || null;
  return c.json({
    user: { id: user.id, email: user.email },
    org,
    orgs,
    invites: invites.map((i) => ({ id: i.id, orgName: i.org_name, expiresAt: i.expires_at })),
    platformAdmin: platform,
  });
});

auth.post('/orgs', async (c) => {
  const user = c.get('user');
  const body = (await jsonBody(c)) as { name?: unknown };
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 100) return err('請輸入組織名稱（100 字以內）。', 400);
  const org = await withTx(c.env, { userId: user.id }, async (q) => {
    const [row] = await q<{ id: string }>('select app.create_org($1) as id', [name]);
    return { id: row!.id, name, role: 'owner' as const };
  });
  // 每個組織一開始就有一場可以跑完的「尾牙test」。放不成不影響建立組織：活動列表的按鈕可以再放一次
  await demoEvent(c.env, { userId: user.id, orgId: org.id }).catch((e: unknown) => console.error(JSON.stringify({ at: 'demo_failed', message: String((e as Error)?.message ?? e).slice(0, 200) })));
  return c.json({ org }, 201);
});

// 邀請是給「人」的，不屬於目前選的組織 -----------------------------------------
auth.post('/invites/:id/accept', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err('這個邀請已經失效。', 404, 'invite_not_found');
  const user = c.get('user');
  const orgId = await withTx(c.env, { userId: user.id }, async (q) => {
    const [row] = await q<{ id: string }>('select app.accept_invite($1) as id', [id]);
    return row!.id;
  });
  return c.json({ orgId });
});

auth.post('/invites/:id/decline', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err('這個邀請已經失效。', 404, 'invite_not_found');
  await withTx(c.env, { userId: c.get('user').id }, (q) => q('select app.decline_invite($1)', [id]));
  return c.json({ ok: true });
});

// 以下都要先確定組織 -----------------------------------------------------------
const orgScoped = new Hono<{ Bindings: Env; Variables: Vars }>();

orgScoped.use('*', async (c, next) => {
  const eventId = /^\/api\/events\/([0-9a-f-]{36})(?:\/|$)/.exec(new URL(c.req.url).pathname)?.[1];
  const org = await resolveOrg(c.env, c.get('user').id, c.req.header('x-org-id'), eventId && UUID.test(eventId) ? eventId : undefined);
  if (org instanceof Response) return org;
  c.set('org', org);
  const need = needs(c.req.method, c.req.path.slice('/api'.length));
  if (need && !org.rights[need]) return err(RULE_ERRORS[`no_${need}`]![0], 403, `no_${need}`);
  await next();
});

/** 階段切換、對帳、匯入控台備份：要「控制現場」 */
const LIVE_PATHS = /^\/events\/[^/]+\/(open-checkin|end|reopen|retreat|cleared\/[^/]+\/restore|rehearsal(\/restart)?|demo\/restart|control-import|reconcile\/[^/]+)$/;
/** 用 POST 但不改東西的，或自己另外檢查身分的（成員與邀請只有擁有者、離開是自己的事） */
const OPEN_PATHS = /^\/(events\/[^/]+\/(search|prizes\/eligible|checkin\/board|room-token)|invites(\/[^/]+)?|members\/.+)$/;
/**
 * 這個請求要哪一個開關。唯一的把關點：只是看的不用；會改東西的預設都要「改設定」，
 * 所以之後新增的路徑就算忘了登記，也是擋下來，不是放過去。
 */
export function needs(method: string, path: string): 'edit' | 'live' | null {
  if (method === 'GET' || method === 'HEAD' || OPEN_PATHS.test(path)) return null;
  return LIVE_PATHS.test(path) ? 'live' : 'edit';
}

/** 這個請求的資料庫身分。 */
function dbCtx(c: { get(k: 'user'): AuthUser; get(k: 'org'): OrgRef }) {
  return { orgId: c.get('org').id, userId: c.get('user').id };
}

interface EventRow extends Record<string, unknown> {
  id: string; code: string; name: string; event_date: string; starts_at: string | null; status: string;
  trial: boolean; shard_count: number | null; roster_version: number;
}
/**
 * 這場是不是示範活動（尾牙test）：看建立時由伺服器寫的標記，不看名稱（自己取名「尾牙test」的活動不算）。
 * 標記裡有這場的編號和當時的名單版本：複製出去的、名單改成自己人的、已經開通的，都是一般活動。
 */
const IS_DEMO = "(rehearsal_of is null and activated_at is null and status not in ('ended', 'readonly') and coalesce(settings->'demo' = jsonb_build_object('id', id, 'roster', roster_version), false))";
const EVENT_COLUMNS = `${IS_DEMO} as demo, ` + 'id, code, name, event_date, starts_at, status, activated_at is null as trial, shard_count, roster_version, rehearsal_of, ' +
  // 試用活動沒開通會整場刪除的時間（P19）：後台在前 7 天提醒
  // 已回報匯款或已付款的不會刪：回 null
  'app.trial_delete_at(id) as trial_delete_at, purged_at is not null as purged, ' +
  // 開通後還能不能免費改期，以及付款時的活動日（改到比它晚才算改期）：畫面說明與確認用，判斷在資料庫
  'app.event_can_reschedule(id) as can_reschedule, app.event_paid_date(usable_until)::text as paid_date';

orgScoped.get('/events', async (c) => {
  const events = await withTx(c.env, dbCtx(c), (q) =>
    // 彩排用的分身不列在清單裡（從正式活動的頁面進去）
    q(`select ${EVENT_COLUMNS} from events where rehearsal_of is null order by event_date desc, created_at desc`),
  );
  return c.json({ events });
});

/** 活動名稱與日期：建立、複製、修改共用同一套檢查。 */
function eventNameAndDate(body: { name?: unknown; date?: unknown }): { name: string; date: string } | Response {
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const date = typeof body.date === 'string' ? body.date : '';
  if (!name || name.length > 100) return err('請輸入活動名稱（100 字以內）。', 400);
  if (!isRealDate(date)) return err('請選擇活動日期。', 400);
  return { name, date };
}

/** 新的一場（建立、複製）的日期：今天到兩年內。過去的日期名單會馬上到期被刪；太遠的多半是年份打錯。 */
function newEventInput(body: { name?: unknown; date?: unknown }): { name: string; date: string } | Response {
  const input = eventNameAndDate(body);
  if (input instanceof Response) return input;
  if (input.date < taipeiDay(0)) return err(RULE_ERRORS.date_past![0], 400, 'date_past');
  if (input.date > twoYearsOn()) return err(DATE_FAR, 400, 'date_far');
  return input;
}
/** 兩年後的同一天（2 月 29 日算到 2 月 28 日） */
function twoYearsOn(): string {
  const [y, md] = [Number(taipeiDay(0).slice(0, 4)) + 2, taipeiDay(0).slice(4)];
  return `${y}${md === '-02-29' ? '-02-28' : md}`;
}
const DATE_FAR = '活動日期最多排到兩年內，請確認年份後重新選擇。';
/** 台灣時間的今天，加幾天 */
function taipeiDay(plus: number): string {
  return new Date(clock.now() + 8 * 3600_000 + plus * 86_400_000).toISOString().slice(0, 10);
}
/** 帶時區的時間（例如 2027-01-22T18:00:00+08:00）換成 ISO；沒帶時區、沒有這一天或這個時間就回 null。 */
function zonedTime(v: unknown): string | null {
  const m = typeof v === 'string' ? /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?(?:Z|[+-](\d{2}):(\d{2}))$/.exec(v) : null;
  if (!m || !isRealDate(m[1]!) || Number(m[2]) > 23 || Number(m[3]) > 59 || Number(m[4] ?? 0) > 59 || Number(m[5] ?? 0) > 14 || Number(m[6] ?? 0) > 59
      || Number.isNaN(Date.parse(v as string))) return null;
  return new Date(v as string).toISOString();
}

orgScoped.post('/events', async (c) => {
  const org = c.get('org');
  const input = newEventInput(await jsonBody(c));
  if (input instanceof Response) return input;
  const event = await withTx(c.env, dbCtx(c), async (q) => {
    const [row] = await q<{ id: string; code: string }>(
      'insert into events (org_id, code, name, event_date) values ($1, $2, $3, $4) returning id, code',
      [org.id, randomEventCode(), input.name, input.date],
    );
    await q("select app.audit_write('event.create', $1, '{}')", [row!.id]);
    return row!;
  });
  return c.json({ event }, 201);
});

/** 示範活動的彩排：前兩桌的人先報到，其他人留給測試的人用手機報到。走參加者自助報到的同一個函式，不另外開後門。 */
async function demoArrivals(q: Query, code: string): Promise<void> {
  const rows = await q<{ status: string }>(
    "select app.self_checkin($1, p->>'employeeNo', p->>'name', 'demo-first-arrivals', gen_random_uuid(), true)->>'status' as status from jsonb_array_elements($2::jsonb) as p",
    [code, JSON.stringify(DEMO_ROSTER.slice(0, DEMO_HERE))]);
  // 有人沒報到成功就整筆取消，不留下一場人數不對的彩排
  if (rows.length !== DEMO_HERE || rows.some((r) => r.status !== 'ok')) throw new Error('示範活動的報到沒有放好');
}

/**
 * 示範活動（尾牙test）：一次建好名單、獎項、題目，打開自助報到，並開好彩排，從報到到問答可以跑完一場。
 * 這個組織已經有一場就用那一場，不再多做一份（連按兩下、回應斷掉再按也一樣）。
 * 和自己建立的活動一樣是試用活動，資料走同一套檢查與資料庫函式；全部在同一筆交易裡，不會只建一半。
 */
async function demoEvent(env: Env, ctx: { userId: string; orgId: string }): Promise<string> {
  const date = new Date(Date.now() + 8 * 3600_000 + DEMO_DAYS_AHEAD * 86_400_000).toISOString().slice(0, 10);
  return withTx(env, ctx, async (q) => {
    await q('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`demo:${ctx.orgId}`]);
    const [have] = await q<{ id: string }>(`select id from events where org_id = $1 and ${IS_DEMO} order by created_at desc limit 1`, [ctx.orgId]);
    if (have) return have.id;
    const [row] = await q<{ id: string }>('insert into events (org_id, code, name, event_date) values ($1, $2, $3, $4) returning id', [ctx.orgId, randomEventCode(), DEMO_NAME, date]);
    const id = row!.id;
    await q("select app.audit_write('event.create', $1, '{\"demo\": true}')", [id]);
    const people = DEMO_ROSTER.map((p) => ({ employee_no: p.employeeNo, name: p.name, department: p.department, table_label: p.table, category: 'employee', lottery_eligible: true, tags: [] }));
    await q("select app.add_attendee($1, r, 'manual') from jsonb_array_elements($2::jsonb) with ordinality as x(r, n) order by n", [id, JSON.stringify(people)]);
    for (const p of DEMO_PRIZES) {
      const [prize] = await q<{ id: string }>('select app.prize_save($1, null, $2, $3, $4, null, null, $5, $6::jsonb, null) as id', [id, p.name, p.quantity, p.perDraw, p.animation, JSON.stringify(p.rules)]);
      await q("select app.set_prize_image($1, $2, 'image/webp', decode($3, 'base64'))", [id, prize!.id, DEMO_PICTURES[p.picture]]);
    }
    for (const p of DEMO_INTROS) await q("select app.intro_save($1, null, $2, $3, $4, $5, 'set', 'image/webp', decode($6, 'base64'))", [id, p.kind, p.name, p.title, p.line, DEMO_PICTURES[p.picture]]);
    const [quiz] = await q<{ id: string }>('select app.quiz_save($1, null, $2, null) as id', [id, DEMO_QUIZ.name]);
    await q('select app.quiz_set_questions($1, $2, $3::jsonb, 1)', [id, quiz!.id, JSON.stringify(DEMO_QUIZ.questions)]);
    await q("select app.set_live_options($1, 'static', 'full')", [id]);
    await q("update events set settings = settings || jsonb_build_object('demo', jsonb_build_object('id', id, 'roster', roster_version)) where id = $1", [id]);
    // 直接開正式控台的人也馬上能抽獎：前兩桌一樣先報到
    const [here] = await q<{ n: number }>('select app.demo_here($1) as n', [id]);
    if (here?.n !== DEMO_HERE) throw new Error('示範活動的報到沒有放好');
    const code = randomEventCode();
    await q('select app.rehearsal_start($1, $2, false)', [id, code]);
    await demoArrivals(q, code);
    return id;
  });
}

orgScoped.post('/events/demo', async (c) => {
  const id = await demoEvent(c.env, { userId: c.get('user').id, orgId: c.get('org').id });
  return c.json({ event: { id } }, 201);
});

/** 修改活動的名稱、日期、開始時間。 */
orgScoped.patch('/events/:id', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const body = (await jsonBody(c)) as { name?: unknown; date?: unknown; startsAt?: unknown; confirmReschedule?: unknown };
  const input = eventNameAndDate(body);
  if (input instanceof Response) return input;
  let startsAt: string | null = null;
  if (body.startsAt !== null && body.startsAt !== undefined && body.startsAt !== '') {
    // 要帶時區，不然伺服器不知道是哪裡的 18:00
    startsAt = zonedTime(body.startsAt);
    if (!startsAt) return err('開始時間不正確，請重新選擇。', 400);
  }
  const result = await withTx(c.env, dbCtx(c), async (q) => {
    const [found] = await q<{ status: string; rehearsal_of: string | null; trial: boolean }>('select status, rehearsal_of, activated_at is null as trial from events where id = $1 for update', [id]);
    if (!found) return 'missing' as const;
    if (found.rehearsal_of) return 'rehearsal' as const;
    if (found.status === 'ended' || found.status === 'readonly') return 'closed' as const;
    // 開通後的上限（付款時的日期往後一年）由資料庫管；試用的和建立時一樣，最遠兩年
    if (found.trial && input.date > twoYearsOn()) return 'far' as const;
    // 日期由資料庫的函式改：開通後能不能連使用期限一起延長（只有一次）、能不能改到那一天，都在那裡判斷
    const [date] = await q<{ v: { moved: boolean; opens: 'moved' | 'cancelled' | null } }>('select app.event_reschedule($1, $2, $3) as v', [id, input.date, body.confirmReschedule === true]);
    await q('update events set name = $2, starts_at = $3 where id = $1', [id, input.name, startsAt]);
    await q("select app.audit_write('event.update', $1, '{}')", [id]);
    return date!.v;
  });
  if (result === 'far') return err(DATE_FAR, 400, 'date_far');
  if (result === 'missing') return err(NO_EVENT, 404);
  if (result === 'rehearsal') return err('彩排用的分身不能改名稱與日期，請到正式活動修改。', 409, 'is_rehearsal');
  if (result === 'closed') return err(RULE_ERRORS.event_closed![0], 409, 'event_closed');
  return c.json({ ok: true, extended: result.moved, opens: result.opens });
});

/** 複製活動（AC-PLT-13）：帶走設定、獎項、題庫、主視覺，不含名單與紀錄。 */
orgScoped.post('/events/:id/copy', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const input = newEventInput(await jsonBody(c));
  if (input instanceof Response) return input;
  const row = await withTx(c.env, dbCtx(c), async (q) => {
    // 彩排用的分身不能複製成一場看起來正常的活動（要複製請從正式活動複製）
    const [src] = await q<{ rehearsal_of: string | null }>('select rehearsal_of from events where id = $1', [id]);
    if (src?.rehearsal_of) return null;
    return (await q<{ id: string }>('select app.copy_event($1, $2, $3, $4) as id', [id, randomEventCode(), input.name, input.date]))[0];
  });
  if (!row) return err('彩排用的分身不能複製。請從正式活動複製。', 409, 'is_rehearsal');
  return c.json({ event: { id: row.id } }, 201);
});

/**
 * 開始彩排（AC-LIV-03）：把這場活動複製成彩排用的分身（名單、獎項、題庫、主視覺），之後控台與舞台對分身操作。
 * 已經有分身就回傳同一個，並把後來改的名單、獎項、題庫、流程帶過去（AC-ONE-07）；彩排的紀錄不動。allHere：名單上的人都算已報到。
 */
orgScoped.post('/events/:id/rehearsal', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const body = await jsonBody(c, 1024);
  const [row] = await withTx(c.env, dbCtx(c), (q) =>
    q<{ v: { id: string; created: boolean; changed?: boolean; stale?: boolean; skipped?: boolean } }>('select app.rehearsal_start($1, $2, $3) as v', [id, randomEventCode(), body.allHere === true]));
  const v = row!.v;
  // 開著的彩排控台、舞台、報到站：名單、獎項、流程換過了，重讀一次
  if (v.changed) { imagesChanged(c, v.id); checkinChanged(c, v.id); }
  return c.json({ rehearsal: v.id, created: v.created, changed: !!v.changed, ...(v.stale ? { stale: true } : {}), ...(v.skipped ? { skipped: true } : {}) }, v.created ? 201 : 200);
});

/**
 * 重新彩排（AC-ONE-08）：清掉這一輪、用現在的設定開新的一輪，在同一筆交易裡，不會只做一半。正式活動不受影響。
 * expect：畫面上看到的那一輪。別人剛重新開始過，就不清也不開，請操作的人重新確認。
 */
orgScoped.post('/events/:id/rehearsal/restart', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const body = await jsonBody(c, 1024);
  const expect = typeof body.expect === 'string' && UUID.test(body.expect) ? body.expect : null;
  const done = await withTx(c.env, dbCtx(c), async (q) => {
    const [end] = await q<{ v: EndedRehearsal | null }>('select app.rehearsal_end($1, $2) as v', [id, expect]);
    // 那一輪已經被別人結束了
    if (!end?.v) throw new Error('fafa:rehearsal_changed');
    const [start] = await q<{ v: { id: string; created: boolean } }>('select app.rehearsal_start($1, $2, $3) as v', [id, randomEventCode(), body.allHere === true]);
    // 有人剛結束又開了一輪：rehearsal_start 回的是那一輪，不是新的
    if (!start!.v.created) throw new Error('fafa:rehearsal_changed');
    return { id: start!.v.id, gone: end.v };
  });
  return c.json({ rehearsal: done.id, cleared: await wipeRehearsal(c, done.gone) }, 201);
});

interface EndedRehearsal { id: string; code: string; shards: number | null; of: string }

/**
 * 分身的資料刪掉之後，把房間與分片存的畫面也清掉。
 * 房間或某個分片清不到（暫時沒回應）時回 false：房間會自己再試，連線的人下一次換憑證就進不來，
 * 定期確認也會在 1 分鐘內切斷。畫面要照實說，不能說「都清掉了」。
 */
function wipeRehearsal(c: Context<{ Bindings: Env; Variables: Vars }>, gone: EndedRehearsal): Promise<boolean> {
  assetCache.purge(`${gone.id}/`);
  return roomCall(c, gone.id, (room) => room.wipe(gone.id, gone.shards ?? 0) as Promise<boolean>, 8000).then((ok) => ok === true, () => false);
}

/** 示範活動現在跑到哪：彩排的代碼（報到 QR）、已報到人數、還沒報到的人。不是示範活動就 404。 */
orgScoped.get('/events/:id/demo', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const row = await withTx(c.env, dbCtx(c), async (q) => {
    const [demo] = await q(`select 1 from events where id = $1 and ${IS_DEMO}`, [id]);
    if (!demo) return null;
    const [now] = await q<{ id: string; code: string; v: { total: number; checkedIn: number; missing: { employeeNo: string | null; name: string }[] } }>(
      'select id, code, app.checkin_board(id, null, $2) as v from events where rehearsal_of = $1', [id, DEMO_ROSTER.length]);
    return { rehearsal: now ? { id: now.id, code: now.code, checkedIn: now.v.checkedIn, total: now.v.total, missing: now.v.missing.map((p) => ({ employeeNo: p.employeeNo, name: p.name })) } : null };
  });
  if (!row) return err(NO_EVENT, 404);
  return noStore(c.json(row));
});

/**
 * 示範活動重新開始：清掉畫面上那一輪彩排、開新的一輪、前兩桌先報到，在同一筆交易裡，不會只做一半。
 * expect：畫面上看到的那一輪。別人剛重新開始過、或開了別的彩排，就不清也不開，請操作的人重新確認。
 */
orgScoped.post('/events/:id/demo/restart', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const body = await jsonBody(c, 1024);
  const expect = typeof body.expect === 'string' && UUID.test(body.expect) ? body.expect : null;
  const done = await withTx(c.env, dbCtx(c), async (q) => {
    const [demo] = await q(`select 1 from events where id = $1 and ${IS_DEMO} for update`, [id]);
    if (!demo) return null;
    const [end] = expect ? await q<{ v: EndedRehearsal | null }>('select app.rehearsal_end($1, $2) as v', [id, expect]) : [];
    // 有人試過別的報到方式：重新開始就回到掃固定 QR，卡片上的步驟才走得通
    await q("select app.set_live_options($1, 'static', 'full')", [id]);
    const code = randomEventCode();
    const [start] = await q<{ v: { id: string; created: boolean } }>('select app.rehearsal_start($1, $2, false) as v', [id, code]);
    if (!start!.v.created) return 'changed' as const;
    await demoArrivals(q, code);
    return { id: start!.v.id, gone: end?.v ?? null };
  });
  if (!done) return err(NO_EVENT, 404);
  if (done === 'changed') return err(RULE_ERRORS.rehearsal_changed![0], 409, 'rehearsal_changed');
  const cleared = done.gone ? await wipeRehearsal(c, done.gone) : true;
  return c.json({ rehearsal: done.id, cleared }, 201);
});

/** 結束彩排：分身整場刪掉（彩排的報到、抽獎、問答紀錄一起），房間與分片存的畫面也清掉。正式活動不受影響。 */
orgScoped.delete('/events/:id/rehearsal', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  // expect：操作者畫面上看到的那個分身。別人已經結束它又開了新的一輪時，不能把新的刪掉
  // （沒帶的話，有分身時資料庫會回「設定的內容不正確」；找不到活動、沒有分身照原本的回應）
  const given = c.req.query('expect') ?? '';
  const expect = UUID.test(given) ? given : null;
  const [row] = await withTx(c.env, dbCtx(c), (q) => q<{ v: EndedRehearsal | null }>('select app.rehearsal_end($1, $2) as v', [id, expect]));
  const gone = row?.v ?? null;
  if (!gone) return c.json({ ok: true, ended: false });
  const cleared = await wipeRehearsal(c, gone);
  return c.json({ ok: true, ended: true, cleared, rehearsal: gone.id, event: gone.of });
});

/** 畫面上一次最多列出幾位參加者；更多的用搜尋找。 */
const ROSTER_PAGE = 200;

// 搜尋的姓名或員工編號放在請求內容（POST /events/:id/search），不放網址：網址會留在存取紀錄裡。
/** 後台總覽：準備到哪裡（只有數字，不含名單）。 */
orgScoped.get('/events/:id/ready', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const [row] = await withTx(c.env, dbCtx(c), (q) => q<{ v: Record<string, unknown> & { holder?: string | null; clone?: { id: string; holder: string | null } | null } | null }>('select app.event_ready($1) as v', [id]));
  if (!row?.v) return err(NO_EVENT, 404);
  const { holder = null, clone = null, ...facts } = row.v;
  // 有人開過場才問房間（多數活動還在準備，不必叫醒房間）；問不到不影響總覽
  const state = async (event: string, dev: string | null) => holderState(dev, dev ? await roomCall(c, event, (r) => r.devices() as Promise<RoomDevice[]>, 1500).catch(() => null) : null, Date.now());
  const [console, rehearsalConsole] = await Promise.all([state(id, holder), clone ? state(clone.id, clone.holder) : null]);
  return noStore(c.json({ ...facts, console, rehearsalConsole }));
});

/** 活動成果與抽獎說明（給老闆、給員工看的一頁）：只有統計與規則，沒有姓名、員工編號。看得到名單的人都看得到。 */
orgScoped.get('/events/:id/summary', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const [row] = await withTx(c.env, dbCtx(c), (q) => q<{ v: EventSummary | null }>('select app.event_summary($1) as v', [id]));
  if (!row?.v) return err(NO_EVENT, 404);
  return noStore(c.json(row.v));
});

/** 顧場畫面：每一台控台、舞台、報到站現在怎麼樣，最近的錯誤。房間問不到時照樣回報到站與錯誤（room: false）。 */
orgScoped.get('/events/:id/watch', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const [row] = await withTx(c.env, dbCtx(c), (q) => q<{ v: WatchRow | null }>('select app.event_watch($1) as v', [id]));
  if (!row?.v) return err(NO_EVENT, 404);
  const room = await roomCall(c, id, (r) => r.devices() as Promise<RoomDevice[]>).catch(() => null);
  return noStore(c.json(buildWatch(row.v, room, Date.now())));
});

// 名單有姓名與個人連結：打開「名單」那一頁才要（roster=0 就不給）
orgScoped.get('/events/:id', (c) => eventDetail(c, '', c.req.query('roster') !== '0'));
orgScoped.post('/events/:id/search', async (c) => {
  const body = (await jsonBody(c, 1024)) as { q?: unknown } | null;
  return eventDetail(c, typeof body?.q === 'string' ? body.q : '');
});

async function eventDetail(c: Context<{ Bindings: Env; Variables: Vars }>, raw: string, listed = true): Promise<Response> {
  const id = c.req.param('id') ?? '';
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const origin = new URL(c.req.url).origin;
  const search = raw.normalize('NFKC').trim().slice(0, 50);
  // 使用者打的 % 和 _ 當成一般字，不是萬用字元
  const like = `%${search.toLowerCase().replace(/\s+/g, '').replace(/[\\%_]/g, '\\$&')}%`;
  const result = await withTx(c.env, dbCtx(c), async (q) => {
    const [event] = await q<EventRow>(`select ${EVENT_COLUMNS} from events where id = $1`, [id]);
    if (!event) return null;
    const [usage] = await q<{ trial: boolean; roster_limit: number; roster: number; total: number }>('select * from app.roster_usage($1)', [id]);
    const [lastImport] = await q<{ batch: string; applied_at: string; summary: Record<string, number>; can_undo: boolean }>('select * from app.import_last($1)', [id]);
    const rows = !listed ? [] : await q<{ id: string; short_id: number; seat_no: string | null; nickname: string | null; stage_ok: boolean; name: string; employee_no: string | null; department: string | null; table_label: string | null; category: string; source: string; code_version: number; has_verify: boolean }>(
      `select id, short_id, name, employee_no, department, table_label, seat_no, nickname, stage_ok, category, source, code_version,
              exists (select 1 from attendee_verify_codes v where v.attendee_id = attendees.id) as has_verify
       from attendees
       where event_id = $1
         and ($2 = '%%' or app.norm_key(name) like $2 or lower(coalesce(employee_no, '')) like $2)
       order by short_id limit ${ROSTER_PAGE}`,
      [id, like],
    );
    const [sec] = await q<{ secret: Uint8Array | null }>('select app.event_secret_in_org($1) as secret', [id]);
    const [look] = await q<{ look: LookRow }>('select look from app.event_look($1)', [id]);
    const [clone] = await q<{ id: string }>('select id from events where rehearsal_of = $1', [id]);
    if (!sec?.secret || !usage) return null;
    return { event, usage, lastImport: lastImport ?? null, rows, secret: new Uint8Array(sec.secret), look: look?.look ?? null, rehearsal: clone?.id ?? null };
  });
  if (!result) return err(NO_EVENT, 404);
  const attendees = await Promise.all(
    result.rows.map(async (a) => ({
      id: a.id,
      name: a.name,
      employeeNo: a.employee_no,
      department: a.department,
      table: a.table_label, seat: a.seat_no, nickname: a.nickname, onStage: a.stage_ok,
      category: a.category,
      source: a.source,
      // 只說有沒有設，內容與雜湊都不出資料庫
      hasVerifyCode: a.has_verify,
      link: personalLink(origin, result.event.code, await signPersonalCode(result.secret, a.short_id, a.code_version)),
    })),
  );
  return c.json({
    event: result.event,
    usage: { trial: result.usage.trial, limit: result.usage.roster_limit, roster: result.usage.roster, total: result.usage.total },
    lastImport: result.lastImport && {
      batch: result.lastImport.batch,
      appliedAt: result.lastImport.applied_at, summary: result.lastImport.summary, canUndo: result.lastImport.can_undo,
    },
    attendees,
    listed,
    search,
    look: buildLook(id, result.look),
    // 這場活動現在的彩排分身（沒有就是 null）；自己是分身時，event.rehearsal_of 是正式活動的編號
    rehearsal: result.rehearsal,
  });
}

// 主視覺（AC-PLT-09）-----------------------------------------------------------
function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function lookOf(q: Query, eventId: string) {
  const [row] = await q<{ look: LookRow }>('select look from app.event_look($1)', [eventId]);
  return buildLook(eventId, row?.look ?? null);
}

/**
 * 設定主色（傳 null 改回這個主題的預設）、主題、舞台上得獎者怎麼顯示、抽獎規則、領獎說明，或一起改（同一筆交易：其中一個不行就都不改）。
 * 只送 winner 時只改得獎者顯示。
 */
orgScoped.put('/events/:id/look', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const body = (await jsonBody(c)) as { primary?: unknown; theme?: unknown; flat?: unknown; shade?: unknown; winner?: unknown; rules?: unknown; claim?: unknown; texts?: unknown; layout?: unknown; font?: unknown };
  const setTheme = body.theme !== undefined;
  const setFlat = body.flat !== undefined;
  if (setFlat && typeof body.flat !== 'boolean') return err(RULE_ERRORS.bad_scene![0], 400, 'bad_scene');
  // 背景圖上的遮罩：0 到 100
  const setShade = body.shade !== undefined;
  if (setShade && (!Number.isInteger(body.shade) || (body.shade as number) < 0 || (body.shade as number) > 100)) return err(RULE_ERRORS.bad_shade![0], 400, 'bad_shade');
  const setWinner = body.winner !== undefined;
  const setRules = body.rules !== undefined;
  const setClaim = body.claim !== undefined;
  // 大螢幕的標題文字：整份一起送，沒寫的那幾項用預設
  const setTexts = body.texts !== undefined;
  const texts = setTexts ? parseStageTexts(body.texts) : undefined;
  if (setTexts && !texts) return err(RULE_ERRORS.bad_stage_texts![0], 400, 'bad_stage_texts');
  // 大螢幕自己排的位置：整份一起送，沒有的畫面照主題排
  const setLayout = body.layout !== undefined;
  const layout = setLayout ? parseStageLayout(body.layout) : undefined;
  if (setLayout && !layout) return err(RULE_ERRORS.bad_stage_layout![0], 400, 'bad_stage_layout');
  // 大字的字體：null 是照主題
  const setFont = body.font !== undefined;
  const font = normalizeStageFont(body.font);
  if (setFont && body.font !== null && !font) return err(RULE_ERRORS.bad_stage_font![0], 400, 'bad_stage_font');
  const setColor = body.primary !== undefined || (!setTheme && !setFlat && !setShade && !setWinner && !setRules && !setClaim && !setTexts && !setLayout && !setFont);
  // 抽獎規則：null 或空白表示改回自動產生
  const rules = setRules ? normalizeDrawRules(body.rules) : null;
  if (setRules && rules === undefined) return err(RULE_ERRORS.bad_draw_rules![0], 400, 'bad_draw_rules');
  // 領獎說明：null 或空白表示改回固定的那一句
  const claim = setClaim ? normalizeClaimNote(body.claim) : null;
  if (setClaim && claim === undefined) return err(RULE_ERRORS.bad_claim_note![0], 400, 'bad_claim_note');
  const w = (setWinner && body.winner && typeof body.winner === 'object' ? body.winner : {}) as { show?: unknown; mask?: unknown };
  const show = WINNER_SHOWS.find((s) => s === w.show);
  if (setWinner && (!show || typeof w.mask !== 'boolean')) return err(RULE_ERRORS.bad_winner_display![0], 400, 'bad_winner_display');
  const primary = body.primary === null ? null : normalizeHex(body.primary);
  if (setColor && body.primary !== null && !primary) return err('顏色格式不正確，請輸入 # 加 6 碼的色碼，例如 #0C5A47。', 400, 'bad_color');
  const theme = THEMES.find((t) => t === body.theme);
  if (setTheme && !theme) return err(RULE_ERRORS.bad_theme![0], 400, 'bad_theme');
  const look = await withTx(c.env, dbCtx(c), async (q) => {
    if (setTheme) await q('select app.set_event_theme($1, $2)', [id, theme]);
    if (setFlat) await q('select app.set_stage_flat($1, $2)', [id, body.flat]);
    if (setShade) await q('select app.set_stage_shade($1, $2)', [id, body.shade]);
    if (setColor) await q('select app.set_event_color($1, $2)', [id, primary]);
    if (setWinner) await q('select app.set_winner_display($1, $2, $3)', [id, show, w.mask]);
    if (setRules) await q('select app.set_draw_rules($1, $2)', [id, rules]);
    if (setClaim) await q('select app.set_claim_note($1, $2)', [id, claim]);
    if (setTexts) await q('select app.set_stage_texts($1, $2::jsonb)', [id, JSON.stringify(texts)]);
    if (setLayout) await q('select app.set_stage_layout($1, $2::jsonb)', [id, JSON.stringify(layout)]);
    if (setFont) await q('select app.set_stage_font($1, $2)', [id, font]);
    return lookOf(q, id);
  });
  // 舞台可能正顯示著得獎者：照新的設定重送（送不到的話，舞台下次連上時房間會重新問）
  if (setWinner) {
    const tell = (to: string, mask: boolean) => c.env.EVENT_ROOM.get(c.env.EVENT_ROOM.idFromName(to), { locationHint: 'apac' }).maskChanged(to, mask);
    later(c, tell(id, w.mask as boolean));
    later(c, (async () => { const t = await withTx(c.env, dbCtx(c), (q) => twinOf(q, id)); if (t) await tell(t.event, t.mask); })()); // 分身照它自己存的，不照這次送來的
  }
  return c.json({ look });
});

/** 檢查一張上傳的圖：大小、真的是圖片、尺寸合理。 */
function checkImage(bytes: Uint8Array, kind: AssetKind | 'intro'): { type: string } | Response {
  const max = kind === 'intro' ? INTRO_PHOTO_MAX_BYTES : ASSET_MAX_BYTES[kind], most = kind === 'intro' ? INTRO_PHOTO_MAX_SIDE : ASSET_MAX_SIDE[kind];
  if (bytes.length < 1) return err('沒有收到圖片，請重新選擇。', 400, 'bad_asset');
  if (bytes.length > max) return err(`圖片太大了（上限 ${Math.round(max / 1024)} KB），請縮小或換一張。`, 413, 'too_large');
  const type = sniffImage(bytes);
  const size = type && imageSize(bytes);
  if (!type || !size) return err('只能上傳 PNG、JPEG 或 WebP 圖片，請換一張。', 400, 'bad_asset');
  if (Math.max(size.width, size.height) > most) return err(`圖片的尺寸太大了（最長邊上限 ${most} 像素），請縮小或換一張。`, 400, 'bad_asset');
  return { type };
}

/** 上傳 logo。內容是圖片本身（不是表單）；瀏覽器已經先縮到上限以內。 */
orgScoped.put('/events/:id/assets/logo', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const max = ASSET_MAX_BYTES.logo;
  const bytes = await readCapped(c, max, `圖片太大了（上限 ${Math.round(max / 1024)} KB），請縮小或換一張。`);
  const checked = checkImage(bytes, 'logo');
  if (checked instanceof Response) return checked;
  const look = await withTx(c.env, dbCtx(c), async (q) => {
    await q("select app.set_event_asset($1, 'logo', $2, decode($3, 'base64'))", [id, checked.type, toBase64(bytes)]);
    return lookOf(q, id);
  });
  assetCache.purge(`${id}/logo-`);
  return c.json({ look });
});

/**
 * 換背景：大螢幕用的大圖（bg）與手機用的小圖（small）放在同一個表單一次送來，一起寫入。
 * 任何一張有問題就兩張都不換，原本的背景留著。
 */
orgScoped.put('/events/:id/background', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const max = ASSET_MAX_BYTES.bg + ASSET_MAX_BYTES.bg_small + 8 * 1024;
  const raw = await readCapped(c, max, `圖片太大了（上限 ${Math.round(ASSET_MAX_BYTES.bg / 1024)} KB），請縮小或換一張。`);
  const form = await new Response(raw, { headers: { 'content-type': c.req.header('content-type') ?? '' } }).formData().catch(() => null);
  const part = async (name: string) => {
    const v: unknown = form?.get(name);
    return v instanceof Blob ? new Uint8Array(await v.arrayBuffer()) : new Uint8Array(0);
  };
  const bg = await part('bg');
  const small = await part('small');
  const bgChecked = checkImage(bg, 'bg');
  if (bgChecked instanceof Response) return bgChecked;
  const smallChecked = checkImage(small, 'bg_small');
  if (smallChecked instanceof Response) return smallChecked;
  const look = await withTx(c.env, dbCtx(c), async (q) => {
    await q("select app.set_event_background($1, $2, decode($3, 'base64'), $4, decode($5, 'base64'))",
      [id, bgChecked.type, toBase64(bg), smallChecked.type, toBase64(small)]);
    return lookOf(q, id);
  });
  assetCache.purge(`${id}/bg`);
  return c.json({ look });
});

/** 空白主題：單獨換一個畫面的背景（AC-CUS-10）。內容是圖片本身；瀏覽器已經先縮到上限以內。 */
orgScoped.put('/events/:id/backgrounds/:view', async (c) => {
  const id = c.req.param('id');
  const view = BG_VIEWS.find((v) => v === c.req.param('view'));
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  if (!view) return err('沒有這個畫面，請重新整理。', 404);
  const max = ASSET_MAX_BYTES.bg;
  const bytes = await readCapped(c, max, `圖片太大了（上限 ${Math.round(max / 1024)} KB），請縮小或換一張。`);
  const checked = checkImage(bytes, 'bg');
  if (checked instanceof Response) return checked;
  const look = await withTx(c.env, dbCtx(c), async (q) => {
    await q("select app.set_event_asset($1, $2, $3, decode($4, 'base64'))", [id, `bg_${view}`, checked.type, toBase64(bytes)]);
    return lookOf(q, id);
  });
  assetCache.purge(`${id}/bg_${view}-`);
  return c.json({ look });
});

orgScoped.delete('/events/:id/assets/:kind', async (c) => {
  const id = c.req.param('id');
  const kind = c.req.param('kind');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  if (kind !== 'logo' && kind !== 'bg' && kind !== 'seatmap' && !BG_VIEWS.some((v) => kind === `bg_${v}`)) return err(RULE_ERRORS.bad_asset![0], 400, 'bad_asset');
  const look = await withTx(c.env, dbCtx(c), async (q) => {
    await q('select app.delete_event_asset($1, $2)', [id, kind]);
    return lookOf(q, id);
  });
  assetCache.purge(`${id}/${kind}-`);
  if (kind === 'bg') assetCache.purge(`${id}/bg_small-`);
  return c.json({ look });
});

// 公司字型（AC-CUS-04）-----------------------------------------------------------
type FontPart = { content_type: string; size: number; bytes: Uint8Array };
/** 一段一段讀、一段一段送：整個檔（最大 10 MB）一次放進記憶體，好幾台一起讀時會不夠。每一段都由資料庫重新確認身分 */
async function fontResponse(read: (part: number) => Promise<FontPart | undefined>): Promise<Response> {
  const first = await read(0);
  if (!first) return err('找不到這套字型，可能剛被換掉。請重新整理。', 404);
  let next = 1;
  let sent = first.bytes.byteLength;
  const body = new ReadableStream<Uint8Array>({
    start(ctl) { ctl.enqueue(new Uint8Array(first.bytes)); if (sent >= first.size) ctl.close(); },
    async pull(ctl) {
      const part = await read(next++);
      // 傳到一半被換掉、被移除：整個算失敗，不給半個檔
      if (!part || part.bytes.byteLength === 0) { ctl.error(new Error('font_gone')); return; }
      sent += part.bytes.byteLength;
      ctl.enqueue(new Uint8Array(part.bytes));
      if (sent >= first.size) ctl.close();
    },
  });
  return new Response(body, { headers: { 'content-type': first.content_type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-font-size': String(first.size) } });
}
const FONT_HASH = /^[0-9a-f]{16}$/;

/** 上傳公司字型：內容就是檔案；檔名與授權確認放在標頭（檔名不放網址，不留在存取紀錄）。 */
orgScoped.put('/events/:id/font', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  if (c.req.header('x-font-licensed') !== 'yes') return err(RULE_ERRORS.font_license![0], 400, 'font_license');
  const bytes = await readCapped(c, FONT_FILE_MAX_BYTES, FONT_PROBLEMS.large);
  const got = readFontFile(bytes);
  if ('problem' in got) return err(FONT_PROBLEMS[got.problem], got.problem === 'large' ? 413 : 400, 'bad_font');
  let name = '';
  try { name = decodeURIComponent((c.req.header('x-font-name') ?? '').slice(0, 2000)); } catch { /* 用預設名稱 */ }
  const look = await withTx(c.env, dbCtx(c), async (q) => {
    await q("select app.set_company_font($1, $2, $3, $4, true)", [id, fontName(name), got.type, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)]);
    return lookOf(q, id);
  });
  return c.json({ look });
});
orgScoped.delete('/events/:id/font', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const look = await withTx(c.env, dbCtx(c), async (q) => {
    await q('select app.delete_company_font($1)', [id]);
    return lookOf(q, id);
  });
  return c.json({ look });
});
/** 後台預覽用 */
orgScoped.get('/events/:id/font/:hash', async (c) => {
  const id = c.req.param('id');
  const hash = c.req.param('hash');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  if (!FONT_HASH.test(hash)) return err('找不到這套字型，可能剛被換掉。請重新整理。', 404);
  const ctx = dbCtx(c);
  return fontResponse(async (part) => (await withTx(c.env, ctx, (q) => q<FontPart>('select * from app.org_font_part($1, $2, $3)', [id, hash, part])))[0]);
});

// 全螢幕圖片（AC-LIV-01）----------------------------------------------------------
async function stageImageList(q: Query, eventId: string) {
  const [row] = await q<{ v: StageImageRow[] }>('select app.stage_image_list($1) as v', [eventId]);
  return { images: stageImages(eventId, row!.v) };
}
/** 圖片名稱（控台按鈕上的字）：換行與控制字元換成空白，再檢查長度。 */
function stageImageName(v: unknown): string | Response {
  const name = typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim() : '';
  const n = [...name].length;
  if (n < 1 || n > STAGE_IMAGE_NAME_MAX) return err(RULE_ERRORS.bad_stage_image_name![0], 400, 'bad_stage_image_name');
  if (containsTwId(name)) return err('圖片名稱看起來含有身分證字號，請拿掉。', 400, 'bad_stage_image_name');
  return name;
}

orgScoped.get('/events/:id/stage-images', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  return noStore(c.json(await withTx(c.env, dbCtx(c), (q) => stageImageList(q, id))));
});

/** 新增一張全螢幕圖片：名稱（name）與圖片（image）放在同一個表單；瀏覽器已經先縮到上限以內。 */
orgScoped.post('/events/:id/stage-images', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const max = ASSET_MAX_BYTES.bg;
  const raw = await readCapped(c, max + 8 * 1024, `圖片太大了（上限 ${Math.round(max / 1024)} KB），請縮小或換一張。`);
  const form = await new Response(raw, { headers: { 'content-type': c.req.header('content-type') ?? '' } }).formData().catch(() => null);
  const name = stageImageName(form?.get('name'));
  if (name instanceof Response) return name;
  const part: unknown = form?.get('image');
  const bytes = part instanceof Blob ? new Uint8Array(await part.arrayBuffer()) : new Uint8Array(0);
  const checked = checkImage(bytes, 'bg');
  if (checked instanceof Response) return checked;
  const out = await withTx(c.env, dbCtx(c), async (q) => {
    await q("select app.stage_image_add($1, $2, $3, decode($4, 'base64'))", [id, name, checked.type, toBase64(bytes)]);
    return stageImageList(q, id);
  });
  imagesChanged(c, id);
  return c.json(out);
});

orgScoped.put('/events/:id/stage-images/order', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const body = await jsonBody(c);
  const ids = orderIds(body.ids);
  if (!ids) return err(RULE_ERRORS.stage_image_not_found![0], 400, 'stage_image_not_found');
  const out = await withTx(c.env, dbCtx(c), async (q) => {
    await q('select app.stage_image_order($1, $2::uuid[])', [id, ids]);
    return stageImageList(q, id);
  });
  imagesChanged(c, id);
  return c.json(out);
});

/** 改名。 */
orgScoped.put('/events/:id/stage-images/:imageId', async (c) => {
  const id = c.req.param('id');
  const imageId = c.req.param('imageId');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  if (!UUID.test(imageId)) return err(RULE_ERRORS.stage_image_not_found![0], 404, 'stage_image_not_found');
  const name = stageImageName((await jsonBody(c)).name);
  if (name instanceof Response) return name;
  const out = await withTx(c.env, dbCtx(c), async (q) => {
    await q('select app.stage_image_rename($1, $2, $3)', [id, imageId, name]);
    return stageImageList(q, id);
  });
  imagesChanged(c, id);
  return c.json(out);
});

orgScoped.delete('/events/:id/stage-images/:imageId', async (c) => {
  const id = c.req.param('id');
  const imageId = c.req.param('imageId');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  if (!UUID.test(imageId)) return err(RULE_ERRORS.stage_image_not_found![0], 404, 'stage_image_not_found');
  const out = await withTx(c.env, dbCtx(c), async (q) => {
    const twin = await twinOf(q, id, imageId);
    await q('select app.stage_image_delete($1, $2)', [id, imageId]);
    return { list: await stageImageList(q, id), twin };
  });
  assetCache.purge(`${id}/stage-${imageId}-`);
  if (out.twin?.item) assetCache.purge(`${out.twin.event}/stage-${out.twin.item}-`);
  imagesChanged(c, id, imageId, out.twin);
  return c.json(out.list);
});

// 出場頁（AC-ENT）--------------------------------------------------------------
async function introList(q: Query, eventId: string) {
  const [row] = await q<{ v: IntroRow[] }>('select app.intro_list($1) as v', [eventId]);
  return { intros: stageIntros(eventId, row!.v) };
}
interface IntroInput { kind: string; name: string; title: string; line: string; photo: 'keep' | 'none' | 'set'; type: string | null; bytes: string | null }
/** 出場頁的表單：kind、name、title、line；photo 是圖片檔（換照片）、「none」（拿掉照片），沒帶就是不動。瀏覽器已經先把照片縮到上限以內。 */
async function introInput(c: Context): Promise<IntroInput | Response> {
  const max = INTRO_PHOTO_MAX_BYTES;
  const raw = await readCapped(c, max + 8 * 1024, `照片太大了（上限 ${Math.round(max / 1024)} KB），請縮小或換一張。`);
  const form = await new Response(raw, { headers: { 'content-type': c.req.header('content-type') ?? '' } }).formData().catch(() => null);
  const text = (k: string) => { const v: unknown = form?.get(k); return typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim() : ''; };
  const [kind, name, title, line] = [text('kind'), text('name'), text('title'), text('line')];
  const long = (v: string, most: number) => [...v].length > most;
  if (!(INTRO_KINDS as readonly string[]).includes(kind) || !name || long(name, INTRO_MAX.name) || long(title, INTRO_MAX.title) || long(line, INTRO_MAX.line)) return err(RULE_ERRORS.bad_intro![0], 400, 'bad_intro');
  if ([name, title, line].some(containsTwId)) return err('內容看起來含有身分證字號，請拿掉。', 400, 'bad_intro');
  const part: unknown = form?.get('photo');
  if (!(part instanceof Blob)) return { kind, name, title, line, photo: part === 'none' ? 'none' : 'keep', type: null, bytes: null };
  const bytes = new Uint8Array(await part.arrayBuffer());
  const checked = checkImage(bytes, 'intro');
  if (checked instanceof Response) return checked;
  return { kind, name, title, line, photo: 'set', type: checked.type, bytes: toBase64(bytes) };
}
const introSave = (q: Query, eventId: string, introId: string | null, v: IntroInput) =>
  q("select app.intro_save($1, $2, $3, $4, $5, $6, $7, $8, decode($9, 'base64'))", [eventId, introId, v.kind, v.name, v.title, v.line, introId === null && v.photo === 'keep' ? 'none' : v.photo, v.type, v.bytes]);

orgScoped.get('/events/:id/intros', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  return noStore(c.json(await withTx(c.env, dbCtx(c), (q) => introList(q, id))));
});

orgScoped.post('/events/:id/intros', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const input = await introInput(c);
  if (input instanceof Response) return input;
  const out = await withTx(c.env, dbCtx(c), async (q) => {
    await introSave(q, id, null, input);
    return introList(q, id);
  });
  imagesChanged(c, id);
  return noStore(c.json(out));
});

/** 一份順序：id 清單；不是就回 null。was（看到的順序）有帶的話，和現在的不一樣就不換 */
const orderIds = (v: unknown) => (Array.isArray(v) && v.length <= 100 && v.every((x) => typeof x === 'string' && UUID.test(x)) ? (v as string[]) : null);

/** 座位圖（AC-SEA-01、02）：現在的圖，與名單上的桌次和人數 */
type SeatsRow = { map: unknown; locked: boolean; labels: SeatLabel[] };
const seatsOf = async (q: Query, id: string) => {
  const [row] = await q<{ v: SeatsRow }>('select app.seats_get($1) as v', [id]);
  return { ...row!.v, map: toSeatMap(row!.v.map) };
};
orgScoped.get('/events/:id/seats', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  return noStore(c.json(await withTx(c.env, dbCtx(c), (q) => seatsOf(q, id))));
});
/** 入口張貼用：座位圖與全部的人坐哪一桌（給主辦列印，只有登入後台的人拿得到） */
orgScoped.get('/events/:id/seats/print', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const out = await withTx(c.env, dbCtx(c), async (q) => {
    const [ev] = await q<{ name: string }>('select name from events where id = $1', [id]);
    if (!ev) return null;
    const people = await q<{ name: string; department: string | null; table_label: string | null; seat_no: string | null }>(
      'select name, department, table_label, seat_no from attendees where event_id = $1 order by short_id limit 6000', [id]);
    return { eventName: ev.name, map: (await seatsOf(q, id)).map, image: (await lookOf(q, id)).seatmap, people: people.map((p) => ({ name: p.name, department: p.department, table: p.table_label, seat: p.seat_no })) };
  });
  return out ? noStore(c.json(out)) : err(NO_EVENT, 404);
});
/** 整份存。map 是 null 就拿掉；was 是看到的那一份，中間被別人改過就不存 */
orgScoped.put('/events/:id/seats', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const body = await jsonBody(c, 128 * 1024);
  const map = body.map === null ? null : toSeatMap(body.map);
  const was = body.was === null ? null : toSeatMap(body.was);
  if ((body.map !== null && !map) || (body.was !== null && !was)) return err(RULE_ERRORS.bad_seats![0], 400, 'bad_seats');
  const out = await withTx(c.env, dbCtx(c), async (q) => {
    // 名單上的桌次都要在圖上，才能給賓客看
    if (map?.on && seatGaps(map, (await seatsOf(q, id)).labels).missing.length > 0) return null;
    await q('select app.seats_put($1, $2::jsonb, $3::jsonb)', [id, map && JSON.stringify(map), was && JSON.stringify(was)]);
    return seatsOf(q, id);
  });
  // 舞台與控台換成新的圖；剛報到的人也照新的設定重給
  if (out) { imagesChanged(c, id); checkinChanged(c, id); }
  return out ? noStore(c.json(out)) : err(RULE_ERRORS.seats_missing![0], 409, 'seats_missing');
});

/** 團康遊戲的開關（AC-GAM-01） */
orgScoped.get('/events/:id/party', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const [row] = await withTx(c.env, dbCtx(c), (q) => q<{ v: { on: boolean; locked: boolean } }>('select app.party_get($1) as v', [id]));
  return noStore(c.json(row!.v));
});
orgScoped.put('/events/:id/party', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const body = await jsonBody(c, 1024);
  if (typeof body.on !== 'boolean') return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  const [row] = await withTx(c.env, dbCtx(c), async (q) => {
    await q('select app.party_set($1, $2)', [id, body.on]);
    return q<{ v: { on: boolean; locked: boolean } }>('select app.party_get($1) as v', [id]);
  });
  // 開著的控台重讀一次，分頁跟著出現或收起；關掉時手機也不能再傳照片
  imagesChanged(c, id);
  photosChanged(c, id);
  return noStore(c.json(row!.v));
});

/** 節目流程表（AC-CON-19）：流程與可以排進去的節目 */
orgScoped.get('/events/:id/flow', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const [row] = await withTx(c.env, dbCtx(c), (q) => q<{ v: unknown }>('select app.flow_get($1) as v', [id]));
  return noStore(c.json(row!.v));
});
/** 整份存。was 是看到的那一份（null 是還沒排過）：中間被別人改過就不存，不會默默蓋掉 */
orgScoped.put('/events/:id/flow', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const body = await jsonBody(c, 128 * 1024);
  const items = toFlow(body.items);
  const was = body.was === null ? null : toFlow(body.was);
  if (!items || (body.was !== null && !was)) return err(RULE_ERRORS.bad_flow![0], 400, 'bad_flow');
  const [row] = await withTx(c.env, dbCtx(c), async (q) => {
    await q('select app.flow_put($1, $2::jsonb, $3::jsonb)', [id, JSON.stringify(items), was && JSON.stringify(was)]);
    return q<{ v: unknown }>('select app.flow_get($1) as v', [id]);
  });
  // 開著的控台跟著換
  imagesChanged(c, id);
  return noStore(c.json(row!.v));
});

orgScoped.put('/events/:id/intros/order', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const body = await jsonBody(c);
  const ids = orderIds(body.ids);
  if (!ids) return err(RULE_ERRORS.intro_not_found![0], 400, 'intro_not_found');
  const was = orderIds(body.was);
  const out = await withTx(c.env, dbCtx(c), async (q) => {
    if (was) await q('select app.intro_order($1, $2::uuid[], $3::uuid[])', [id, ids, was]);
    else await q('select app.intro_order($1, $2::uuid[])', [id, ids]);
    return introList(q, id);
  });
  imagesChanged(c, id);
  return noStore(c.json(out));
});

orgScoped.put('/events/:id/intros/:introId', async (c) => {
  const id = c.req.param('id');
  const introId = c.req.param('introId');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  if (!UUID.test(introId)) return err(RULE_ERRORS.intro_not_found![0], 404, 'intro_not_found');
  const input = await introInput(c);
  if (input instanceof Response) return input;
  const out = await withTx(c.env, dbCtx(c), async (q) => {
    await introSave(q, id, introId, input);
    return introList(q, id);
  });
  if (input.photo !== 'keep') assetCache.purge(`${id}/intro-${introId}-`);
  imagesChanged(c, id);
  return noStore(c.json(out));
});

orgScoped.delete('/events/:id/intros/:introId', async (c) => {
  const id = c.req.param('id');
  const introId = c.req.param('introId');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  if (!UUID.test(introId)) return err(RULE_ERRORS.intro_not_found![0], 404, 'intro_not_found');
  const out = await withTx(c.env, dbCtx(c), async (q) => {
    const twin = await twinOf(q, id, introId);
    await q('select app.intro_delete($1, $2)', [id, introId]);
    return { list: await introList(q, id), twin };
  });
  assetCache.purge(`${id}/intro-${introId}-`);
  if (out.twin?.item) assetCache.purge(`${out.twin.event}/intro-${out.twin.item}-`);
  imagesChanged(c, id, introId, out.twin);
  return noStore(c.json(out.list));
});

// 背景音樂（AC-BGM-02）-----------------------------------------------------------
async function musicSetup(q: Query, eventId: string) {
  const [row] = await q<{ v: unknown }>('select app.music_get($1) as v', [eventId]);
  return { music: toMusicSettings(row!.v), ...(await introList(q, eventId)) };
}
orgScoped.get('/events/:id/music', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  return noStore(c.json(await withTx(c.env, dbCtx(c), (q) => musicSetup(q, id))));
});

/** 改一件事：mode（自動或手動）、spot＋track（某種場景放哪一首）、intro＋track（某一頁出場；track 是 null 就照這一類的）。 */
orgScoped.put('/events/:id/music', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const { mode, spot, intro, track } = await jsonBody(c);
  const bad = () => err(RULE_ERRORS.bad_music![0], 400, 'bad_music');
  if (typeof intro === 'string') {
    if (!UUID.test(intro)) return err(RULE_ERRORS.intro_not_found![0], 404, 'intro_not_found');
    if (track !== null && !isBuiltIn(track)) return bad();
  } else if (spot !== undefined ? !(MUSIC_SPOTS as readonly unknown[]).includes(spot) || !isBuiltIn(track) : mode !== 'auto' && mode !== 'manual') return bad();
  const out = await withTx(c.env, dbCtx(c), async (q) => {
    if (typeof intro === 'string') await q('select app.intro_music($1, $2, $3)', [id, intro, track]);
    else await q('select app.music_save($1, $2::jsonb)', [id, JSON.stringify(spot !== undefined ? { spots: { [spot as string]: track } } : { mode })]);
    return musicSetup(q, id);
  });
  imagesChanged(c, id);
  return noStore(c.json(out));
});

/** 後台新增一位參加者。 */
orgScoped.post('/events/:id/attendees', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const body = (await jsonBody(c)) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' ? v : null);
  const checked = checkRosterRow({
    row_no: 1,
    employee_no: str(body.employeeNo),
    name: str(body.name) ?? '',
    department: str(body.department),
    table_label: str(body.table),
    category: str(body.category) ?? 'employee',
    lottery_eligible: body.lotteryEligible !== false,
    hire_date: null,
    diet: str(body.diet),
    tags: [],
    note: str(body.note),
    verify_code: str(body.verifyCode),
    seat_no: str(body.seatNo),
    nickname: str(body.nickname),
    stage_ok: body.onStage !== false,
  });
  if ('error' in checked) return err(checked.error === '沒有姓名，或姓名超過 100 個字。' ? '請輸入姓名（100 字以內）。' : checked.error, 400);
  try {
    const [row] = await withTx(c.env, dbCtx(c), (q) =>
      q<{ id: string }>("select app.add_attendee($1, $2::jsonb, 'manual') as id", [id, JSON.stringify(checked.row)]),
    );
    checkinChanged(c, id);   // 名單人數變了：歡迎牆與控台的總人數跟著更新
    return c.json({ attendee: { id: row!.id } }, 201);
  } catch (e) {
    const known = dataError(e, '這個員工編號已經在名單裡了。');
    if (known) return known;
    throw e;
  }
});

/** 從名單刪除一位。已經報到或得獎的人不能刪。 */
orgScoped.delete('/events/:id/attendees/:attendee', async (c) => {
  const id = c.req.param('id');
  const attendee = c.req.param('attendee');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  if (!UUID.test(attendee)) return err(RULE_ERRORS.attendee_not_found![0], 404, 'attendee_not_found');
  // 確認當下看到的是誰：名單剛被重新匯入、這一筆已經是別人時不刪
  const { name, employeeNo } = await jsonBody(c);
  if (typeof name !== 'string' || (employeeNo !== null && typeof employeeNo !== 'string')) return err(RULE_ERRORS.attendee_changed![0], 409, 'attendee_changed');
  try {
    await withTx(c.env, dbCtx(c), (q) => q('select app.remove_attendee($1, $2, $3, $4)', [id, attendee, name, employeeNo]));
  } catch (e) {
    const known = checkedInError(e, RULE_ERRORS.attendee_checked_in![0]);
    if (known) return known;
    throw e;
  }
  checkinChanged(c, id);   // 名單人數變了：歡迎牆與控台的總人數跟著更新
  return c.json({ ok: true });
});

/**
 * 開放報到。這時候把分片數固定下來（design.md 5.2）：用「人數上限加上現場新增的額度」來算，
 * 之後名單再增加也在這個範圍內，同一個人整場都落在同一個分片。
 */
orgScoped.post('/events/:id/open-checkin', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  // 分片數在資料庫裡算（和定時自動開放用同一個算法）
  const [row] = await withTx(c.env, dbCtx(c), (q) => q<{ shards: number; round: number; round_shards: number }>('select o.shards, e.round, e.round_shards from (select app.open_checkin($1) as shards) o join events e on e.id = $1', [id]));
  const shards = row?.shards ?? null;
  if (shards === null) return err(NO_EVENT, 404);
  // 等在頁面上的手機馬上看到「我到了」；沒送到的，手機切回畫面或重新整理時會自己再問。
  // 上次退回時房間沒清到的，開放前先清（清過的會略過）
  if (row!.round > 0) await resetRoom(c, id, row!.round_shards, row!.round);
  later(c, c.env.EVENT_ROOM.get(c.env.EVENT_ROOM.idFromName(id), { locationHint: 'apac' }).checkinOpened(id));
  return c.json({ ok: true, shards });
});

/** 換了一輪：房間（場景、抽獎畫面、問答、作答暫存）清空，手機、舞台、控台都重新連線。沒清到的排程會再清。 */
function resetRoom(c: Context<{ Bindings: Env; Variables: Vars }>, id: string, shards: number, round: number): Promise<boolean> {
  assetCache.purge(`${id}/`);
  return roomCall(c, id, (room) => room.reset(id, shards, round) as Promise<boolean>, 8000).then((ok) => ok === true, () => false);
}

/** 退回準備中會清掉多少，和這個人能不能清（AC-ONE-10）。 */
orgScoped.get('/events/:id/retreat', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const [row] = await withTx(c.env, dbCtx(c), (q) => q<{ v: unknown }>('select app.round_look($1) as v', [id]));
  return row?.v ? noStore(c.json(row.v)) : err(NO_EVENT, 404);
});

/** 正式開始之後退回設定（AC-ONE-10、11）：counts 是警告畫面上的數字，和現在不一樣就不做。 */
orgScoped.post('/events/:id/retreat', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const body = (await c.req.json().catch(() => null)) as { counts?: unknown; name?: unknown } | null;
  if (!body?.counts || typeof body.counts !== 'object' || Array.isArray(body.counts) || (body.name !== undefined && typeof body.name !== 'string')) return err('資料格式不對，請重新整理後再試。', 400);
  const [row] = await withTx(c.env, dbCtx(c), (q) => q<{ v: { shards: number; round: number; kept: boolean } }>(
    'select app.event_retreat($1, $2::jsonb, $3) as v', [id, JSON.stringify(body.counts), body.name ?? null]));
  return c.json({ ok: true, kept: row!.v.kept, room: await resetRoom(c, id, row!.v.shards, row!.v.round) });
});

/** 結束活動、重新打開（AC-ONE-15）：紀錄都不動；開著的控台馬上換畫面。 */
for (const [path, fn] of [['end', 'event_end'], ['reopen', 'event_reopen']] as const) {
  orgScoped.post(`/events/:id/${path}`, async (c) => {
    const id = c.req.param('id');
    if (!UUID.test(id)) return err(NO_EVENT, 404);
    const [row] = await withTx(c.env, dbCtx(c), (q) => q<{ v: { status: string; changed: boolean } }>(`select app.${fn}($1) as v`, [id]));
    // 沒有變也說一次：上次沒通知到的控台、大螢幕，再按一次就會跟上
    later(c, c.env.EVENT_ROOM.get(c.env.EVENT_ROOM.idFromName(id), { locationHint: 'apac' }).phaseChanged(id));
    return c.json({ ok: true, status: row!.v.status });
  });
}

/** 7 天內清掉的每一輪，和退回之前就斷線、後來才傳上來的紀錄（AC-ONE-12、13）。只有擁有者。 */
orgScoped.get('/events/:id/cleared', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const [row] = await withTx(c.env, dbCtx(c), (q) => q<{ v: unknown }>('select app.cleared_list($1) as v', [id]));
  return noStore(c.json(row!.v as object));
});
orgScoped.get('/events/:id/cleared/:round', async (c) => {
  const [id, round] = [c.req.param('id'), c.req.param('round')];
  if (!UUID.test(id) || !UUID.test(round)) return err(NO_EVENT, 404);
  const [row] = await withTx(c.env, dbCtx(c), async (q) => {
    await q('select app.cleared_of($1, $2)', [id, round]);
    return q<{ v: object }>('select app.cleared_view($1) as v', [round]);
  });
  return noStore(c.json(row!.v));
});
/** 匯出清掉的那一輪：報到與中獎各一份 */
orgScoped.get('/events/:id/cleared/:round/export', async (c) => {
  const [id, round] = [c.req.param('id'), c.req.param('round')];
  if (!UUID.test(id) || !UUID.test(round)) return err(NO_EVENT, 404);
  type View = { event: string; checkins: { name: string; employeeNo: string | null; at: string }[]; winners: { name: string | null; employeeNo: string | null; prize: string; at: string; state: 'won' | 'claimed' | 'void'; claimedAt: string | null; station: string | null }[]; quiz: { game: string; name: string; employeeNo: string | null; points: number }[] };
  const [row] = await withTx(c.env, dbCtx(c), async (q) => {
    await q('select app.cleared_of($1, $2)', [id, round]);
    const list = await q<{ v: View }>('select app.cleared_view($1) as v', [round]);
    await q("select app.audit_write('cleared.export', $1, '{}')", [id]);
    return list;
  });
  const state = { won: '未領取', claimed: '已領取', void: '作廢' };
  return csvFile(toCsv(['類別', '姓名', '員工編號', '獎項或場次', '狀態', '時間（台北）', '領取時間（台北）', '領取站別'], [
    ...row!.v.checkins.map((p) => ['報到', p.name, p.employeeNo ?? '', '', '', taipeiDateTime(new Date(p.at)), '', '']),
    ...row!.v.winners.map((w) => ['中獎', w.name ?? '', w.employeeNo ?? '', w.prize, state[w.state], taipeiDateTime(new Date(w.at)), w.claimedAt ? taipeiDateTime(new Date(w.claimedAt)) : '', w.station ?? '']),
    ...row!.v.quiz.map((p) => ['問答', p.name, p.employeeNo ?? '', p.game, `${p.points} 分`, '', '', '']),
  ]), 'cleared-records.csv');
});
/** 整份放回去：報到、中獎、領獎、問答、遊戲、照片都和清掉之前一樣（AC-ONE-12）。 */
orgScoped.post('/events/:id/cleared/:round/restore', async (c) => {
  const [id, round] = [c.req.param('id'), c.req.param('round')];
  if (!UUID.test(id) || !UUID.test(round)) return err(NO_EVENT, 404);
  const [row] = await withTx(c.env, dbCtx(c), async (q) => {
    // 先確定是這一場的：網址拼錯時不能復原到別場
    await q('select app.cleared_of($1, $2)', [id, round]);
    return q<{ v: { shards: number; round: number } }>('select app.event_restore($1) as v', [round]);
  });
  return c.json({ ok: true, room: await resetRoom(c, id, row!.v.shards, row!.v.round) });
});

// 報到：設定、報到站連結、座位卡、匯出 ------------------------------------------

orgScoped.get('/events/:id/checkin', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const [row] = await withTx(c.env, dbCtx(c), (q) => q<{ v: Record<string, unknown> | null }>('select app.checkin_summary($1) as v', [id]));
  if (!row?.v) return err(NO_EVENT, 404);
  return c.json(row.v);
});

/** 自助報到（關閉／固定 QR／動態 QR）與歡迎牆顯示剛報到的人（不顯示／遮名／全名）。 */
orgScoped.put('/events/:id/live-options', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const body = await jsonBody(c);
  if (typeof body.selfCheckin !== 'string' || typeof body.welcomeNames !== 'string') return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  await withTx(c.env, dbCtx(c), (q) => q('select app.set_live_options($1, $2, $3)', [id, body.selfCheckin, body.welcomeNames]));
  // 歡迎牆馬上照新設定顯示（例如改成不顯示姓名）
  checkinChanged(c, id);
  return c.json({ ok: true });
});

/** 控台的報到看板：報到率（全部與各部門）與還沒到的人。部門放在請求內容。 */
orgScoped.post('/events/:id/checkin/board', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const body = await jsonBody(c, 4096);
  const department = typeof body.department === 'string' ? body.department.slice(0, 60) : null;
  const limit = typeof body.limit === 'number' && Number.isInteger(body.limit) ? Math.min(Math.max(body.limit, 1), 3000) : 300;
  const [row] = await withTx(c.env, dbCtx(c), (q) => q<{ v: Record<string, unknown> | null }>('select app.checkin_board($1, $2, $3) as v', [id, department, limit]));
  if (!row?.v) return err(NO_EVENT, 404);
  const res = c.json(row.v);
  res.headers.set('cache-control', 'no-store');
  return res;
});

/** 上傳座位圖（參加者頁在桌次下面顯示）。內容是圖片本身；瀏覽器已經先縮到上限以內。 */
orgScoped.put('/events/:id/assets/seatmap', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const max = ASSET_MAX_BYTES.seatmap;
  const bytes = await readCapped(c, max, `圖片太大了（上限 ${Math.round(max / 1024)} KB），請縮小或換一張。`);
  const checked = checkImage(bytes, 'seatmap');
  if (checked instanceof Response) return checked;
  const look = await withTx(c.env, dbCtx(c), async (q) => {
    await q("select app.set_event_asset($1, 'seatmap', $2, decode($3, 'base64'))", [id, checked.type, toBase64(bytes)]);
    return lookOf(q, id);
  });
  assetCache.purge(`${id}/seatmap-`);
  return c.json({ look });
});

// ---------------------------------------------------------------- 獎項設定（後台）
function prizeInput(body: Record<string, unknown>): { name: string; quantity: number; perDraw: number; provider: string | null; value: number | null; animation: string; rules: string; type: string | null; basis: string | null; autoReveal: number | null | undefined } | Response {
  const bad = (m: string) => err(m, 400, 'bad_prize');
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (name.length < 1 || name.length > 60) return bad('請填獎項名稱（60 個字以內）。');
  if (containsTwId(name)) return bad('獎項名稱看起來含有身分證字號，請拿掉。');
  const int = (v: unknown, min: number, max: number) => (typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : null);
  const quantity = int(body.quantity, 1, 5000);
  if (quantity === null) return bad('數量要是 1 到 5,000 的整數。');
  const perDraw = int(body.perDraw, 1, 300);
  if (perDraw === null || perDraw > quantity) return bad('每次抽幾位要是 1 到 300 的整數，而且不能比數量多。');
  const provider = typeof body.provider === 'string' && body.provider.trim() !== '' ? body.provider.trim() : null;
  if (provider !== null && (provider.length > 60 || containsTwId(provider))) return bad('提供者請在 60 個字以內。');
  const value = body.value === null || body.value === undefined || body.value === '' ? null : int(body.value, 0, 100_000_000);
  if (value === null && !(body.value === null || body.value === undefined || body.value === '')) return bad('價值請填 0 到 1 億之間的整數（元）。');
  const animation = typeof body.animation === 'string' && (PRIZE_ANIMATIONS as readonly string[]).includes(body.animation) ? body.animation : null;
  if (!animation) return bad('動畫的選項不正確。');
  const rules = parseRules(body.rules);
  if (!rules) return bad('資格設定的內容不正確。');
  // 清冊用的兩個選填欄位：沒選就是空的
  const pick = (v: unknown, labels: Record<string, string>) => (v === undefined || v === null || v === '' ? null : typeof v === 'string' && Object.hasOwn(labels, v) ? v : undefined);
  const type = pick(body.type, PRIZE_TYPES);
  const basis = pick(body.basis, VALUE_BASES);
  if (type === undefined || basis === undefined) return bad('獎品類型或價值依據的選項不正確。');
  // 自動揭曉：null 是手動；沒帶這個欄位（舊的頁面還開著）就不動原本的設定
  const autoReveal = body.autoReveal === undefined ? undefined : body.autoReveal === null ? null : autoRevealSeconds(body.autoReveal);
  if (autoReveal === null && body.autoReveal !== null) return bad(`自動揭曉要在開始後 ${AUTO_REVEAL_MIN} 到 ${AUTO_REVEAL_MAX} 秒，請重新選擇。`);
  return { name, quantity, perDraw, provider, value, animation, rules: JSON.stringify(rules), type, basis, autoReveal };
}

type PrizeListRow = { pending: boolean; departments: string[]; tags: string[]; prizes: (Record<string, unknown> & { id: string; image: string | null })[] };
async function prizeList(q: Query, eventId: string) {
  const [row] = await q<{ v: PrizeListRow }>('select app.prize_list($1) as v', [eventId]);
  const v = row!.v;
  return { ...v, prizes: v.prizes.map((p) => ({ ...p, image: prizeImageUrl(eventId, p.id, p.image) })) };
}

orgScoped.get('/events/:id/prizes', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  return noStore(c.json(await withTx(c.env, dbCtx(c), (q) => prizeList(q, id))));
});

orgScoped.post('/events/:id/prizes', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const p = prizeInput(await jsonBody(c));
  if (p instanceof Response) return p;
  return c.json(await withTx(c.env, dbCtx(c), async (q) => {
    const [row] = await q<{ id: string }>('select app.prize_save($1, null, $2, $3, $4, $5, $6, $7, $8::jsonb, null) as id', [id, p.name, p.quantity, p.perDraw, p.provider, p.value, p.animation, p.rules]);
    await q('select app.prize_set_record($1, $2, $3, $4)', [id, row!.id, p.type, p.basis]);
    if (p.autoReveal !== undefined) await q('select app.prize_set_auto_reveal($1, $2, $3)', [id, row!.id, p.autoReveal]);
    return { id: row!.id, ...(await prizeList(q, id)) };
  }));
});

// 還沒存的資格條件現在有幾個人符合（設定獎項時邊點邊看）。只回人數。
orgScoped.post('/events/:id/prizes/eligible', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const body = await jsonBody(c);
  // 沒帶條件（或內容壞掉）就說不對，不要拿預設條件的人數充數
  const rules = body.rules === undefined || body.rules === null ? null : parseRules(body.rules);
  if (!rules) return err('資格設定的內容不正確，請重新整理後再設定一次。', 400);
  const prize = body.prize ?? null;
  if (prize !== null && (typeof prize !== 'string' || !UUID.test(prize))) return err(RULE_ERRORS.prize_not_found![0], 404, 'prize_not_found');
  const [row] = await withTx(c.env, dbCtx(c), (q) => q<{ v: { pending: boolean; eligible: number | null } }>('select app.prize_pool_count($1, $2::jsonb, $3) as v', [id, JSON.stringify(rules), prize]));
  return noStore(c.json(row!.v));
});

orgScoped.put('/events/:id/prizes/order', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const body = await jsonBody(c);
  const ids = orderIds(body.ids);
  if (!ids) return err(RULE_ERRORS.prize_not_found![0], 400, 'prize_not_found');
  const was = orderIds(body.was);
  return c.json(await withTx(c.env, dbCtx(c), async (q) => {
    if (was) await q('select app.prize_order($1, $2::uuid[], $3::uuid[])', [id, ids, was]);
    else await q('select app.prize_order($1, $2::uuid[])', [id, ids]);
    return prizeList(q, id);
  }));
});

orgScoped.put('/events/:id/prizes/:prizeId', async (c) => {
  const id = c.req.param('id');
  const prizeId = c.req.param('prizeId');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  if (!UUID.test(prizeId)) return err(RULE_ERRORS.prize_not_found![0], 404, 'prize_not_found');
  const body = await jsonBody(c);
  const p = prizeInput(body);
  if (p instanceof Response) return p;
  // 畫面上那一份的版本：別人先改過了就不覆蓋
  const version = INT4(body.version) ? body.version : null;
  if (version === null) return err(RULE_ERRORS.prize_changed![0], 409, 'prize_changed');
  return c.json(await withTx(c.env, dbCtx(c), async (q) => {
    await q('select app.prize_save($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)', [id, prizeId, p.name, p.quantity, p.perDraw, p.provider, p.value, p.animation, p.rules, version]);
    await q('select app.prize_set_record($1, $2, $3, $4)', [id, prizeId, p.type, p.basis]);
    if (p.autoReveal !== undefined) await q('select app.prize_set_auto_reveal($1, $2, $3)', [id, prizeId, p.autoReveal]);
    return prizeList(q, id);
  }));
});

orgScoped.delete('/events/:id/prizes/:prizeId', async (c) => {
  const id = c.req.param('id');
  const prizeId = c.req.param('prizeId');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  if (!UUID.test(prizeId)) return err(RULE_ERRORS.prize_not_found![0], 404, 'prize_not_found');
  const out = await withTx(c.env, dbCtx(c), async (q) => {
    await q('select app.prize_delete($1, $2)', [id, prizeId]);
    return prizeList(q, id);
  });
  assetCache.purge(`${id}/prize-${prizeId}-`);
  return c.json(out);
});

/** 上傳獎項圖片。內容是圖片本身；瀏覽器已經先縮到上限以內。 */
orgScoped.put('/events/:id/prizes/:prizeId/image', async (c) => {
  const id = c.req.param('id');
  const prizeId = c.req.param('prizeId');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  if (!UUID.test(prizeId)) return err(RULE_ERRORS.prize_not_found![0], 404, 'prize_not_found');
  const bytes = await readCapped(c, PRIZE_IMAGE_MAX_BYTES, `圖片太大了（上限 ${Math.round(PRIZE_IMAGE_MAX_BYTES / 1024)} KB），請縮小或換一張。`);
  if (bytes.length < 1) return err('沒有收到圖片，請重新選擇。', 400, 'bad_asset');
  const type = sniffImage(bytes);
  const size = type && imageSize(bytes);
  if (!type || !size) return err('只能上傳 PNG、JPEG 或 WebP 圖片，請換一張。', 400, 'bad_asset');
  if (Math.max(size.width, size.height) > PRIZE_IMAGE_MAX_SIDE) return err(`圖片的尺寸太大了（最長邊上限 ${PRIZE_IMAGE_MAX_SIDE} 像素），請縮小或換一張。`, 400, 'bad_asset');
  const out = await withTx(c.env, dbCtx(c), async (q) => {
    await q("select app.set_prize_image($1, $2, $3, decode($4, 'base64'))", [id, prizeId, type, toBase64(bytes)]);
    return prizeList(q, id);
  });
  assetCache.purge(`${id}/prize-${prizeId}-`);
  return c.json(out);
});

orgScoped.delete('/events/:id/prizes/:prizeId/image', async (c) => {
  const id = c.req.param('id');
  const prizeId = c.req.param('prizeId');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  if (!UUID.test(prizeId)) return err(RULE_ERRORS.prize_not_found![0], 404, 'prize_not_found');
  const out = await withTx(c.env, dbCtx(c), async (q) => {
    await q('select app.delete_prize_image($1, $2)', [id, prizeId]);
    return prizeList(q, id);
  });
  assetCache.purge(`${id}/prize-${prizeId}-`);
  return c.json(out);
});

// ---------------------------------------------------------------- 題庫（後台）

const questionImageUrl = (eventId: string, questionId: string, hash: string | null) => (hash ? `/api/look/${eventId}/question-${questionId}-${hash}` : null);
type QuizRow = { id: string; name: string; version: number; questions: (Record<string, unknown> & { id: string; image: string | null })[] };
async function quizList(q: Query, eventId: string) {
  const [row] = await q<{ v: QuizRow[] }>('select app.quiz_list($1) as v', [eventId]);
  return { quizzes: row!.v.map((z) => ({ ...z, questions: z.questions.map((x) => ({ ...x, image: questionImageUrl(eventId, x.id, x.image) })) })) };
}
const QUIZ_NAME = (v: unknown): v is string => TEXT(v, 200);

/** 這場活動的問答紀錄（新的在前）。 */
orgScoped.get('/events/:id/quiz-games', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const list = await withTx(c.env, dbCtx(c), async (q) => (await q<{ v: unknown[] }>('select app.quiz_game_list($1) as v', [id]))[0]!.v);
  return noStore(c.json({ games: list }));
});

/** 對帳清單（AC-OFF-06）：回線後有七種情況不自動處理，列在這裡由主辦逐筆決定。 */
orgScoped.get('/events/:id/reconcile', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const items = await withTx(c.env, dbCtx(c), async (q) => (await q<{ v: unknown[] }>('select app.reconcile_list($1) as v', [id]))[0]!.v);
  return noStore(c.json({ items }));
});

/** 後台匯入控台的備份檔（AC-OFF-06）。 */
orgScoped.post('/events/:id/control-import', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  // 只能匯入自己組織的活動（別家的回「找不到」，不透露有這場）
  const own = await withTx(c.env, dbCtx(c), async (q) => (await q<{ v: boolean }>('select exists (select 1 from public.events e where e.id = $1) as v', [id]))[0]!.v);
  if (!own) return err(NO_EVENT, 404);
  const body = await jsonBody(c, 24_000_000);
  return importControlFile(c, id, c.get('user').id, body.file);
});

/** 決定一筆對帳：保留或作廢。決定本身留操作紀錄。 */
orgScoped.post('/events/:id/reconcile/:item', async (c) => {
  const id = c.req.param('id');
  const item = c.req.param('item');
  if (!UUID.test(id) || !UUID.test(item)) return err(RULE_ERRORS.reconcile_not_found![0], 404, 'reconcile_not_found');
  const body = await jsonBody(c, 1024);
  if (typeof body.keep !== 'boolean') return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  const v = await withTx(c.env, dbCtx(c), async (q) =>
    (await q<{ v: { status: string; who: string[]; draws?: string[]; checkin: boolean } }>('select app.reconcile_decide($1, $2, $3, $4) as v', [id, item, body.keep, typeof body.sight === 'string' ? body.sight.slice(0, 64) : null]))[0]!.v);
  const who = [...new Set(v.who)];
  if (who.length > 0) {
    const stub = c.env.EVENT_ROOM.get(c.env.EVENT_ROOM.idFromName(id), { locationHint: 'apac' });
    later(c, v.checkin ? stub.checkinChangedMany(id, who) : stub.prizeChanged(id, who));
  }
  // 名額、重複中獎會跟著變：其他筆對帳重算一次；舞台正在顯示這一輪時更新
  if (!body.keep) rescan(c, id);
  later(c, refreshStageDraws(c, id, v.draws ?? []));
  return noStore(c.json({ status: v.status }));
});

/** 匯出一場問答的完整名次與每題明細（AC-QUZ-07）。 */
orgScoped.get('/events/:id/quiz-games/:game/export', async (c) => {
  const id = c.req.param('id');
  const game = c.req.param('game');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  if (!UUID.test(game)) return err(RULE_ERRORS.quiz_not_found![0], 404, 'quiz_not_found');
  const data = await withTx(c.env, dbCtx(c), async (q) => {
    const [row] = await q<{ v: ExportData & { event: { name: string; date: string } } }>('select app.quiz_export($1, $2) as v', [id, game]);
    await q("select app.audit_write('quiz.export', $1, $2)", [id, JSON.stringify({ game, rows: row!.v.rows.length })]);
    return row!.v;
  });
  const t = quizExportTable(data);
  return csvFile(toCsv(t.header, t.rows), 'quiz-results.csv');
});

orgScoped.get('/events/:id/quizzes', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  return noStore(c.json(await withTx(c.env, dbCtx(c), (q) => quizList(q, id))));
});

orgScoped.post('/events/:id/quizzes', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const body = await jsonBody(c, 4096);
  if (!QUIZ_NAME(body.name)) return err(RULE_ERRORS.bad_quiz![0], 400, 'bad_quiz');
  return c.json(await withTx(c.env, dbCtx(c), async (q) => {
    const [row] = await q<{ id: string }>('select app.quiz_save($1, null, $2, null) as id', [id, body.name]);
    return { id: row!.id, ...(await quizList(q, id)) };
  }));
});

orgScoped.put('/events/:id/quizzes/:quizId', async (c) => {
  const id = c.req.param('id');
  const quizId = c.req.param('quizId');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  if (!UUID.test(quizId)) return err(RULE_ERRORS.quiz_not_found![0], 404, 'quiz_not_found');
  const body = await jsonBody(c, 4096);
  if (!QUIZ_NAME(body.name)) return err(RULE_ERRORS.bad_quiz![0], 400, 'bad_quiz');
  if (!INT4(body.version)) return err(RULE_ERRORS.quiz_changed![0], 409, 'quiz_changed');
  return c.json(await withTx(c.env, dbCtx(c), async (q) => {
    await q('select app.quiz_save($1, $2, $3, $4)', [id, quizId, body.name, body.version]);
    return quizList(q, id);
  }));
});

orgScoped.delete('/events/:id/quizzes/:quizId', async (c) => {
  const id = c.req.param('id');
  const quizId = c.req.param('quizId');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  if (!UUID.test(quizId)) return err(RULE_ERRORS.quiz_not_found![0], 404, 'quiz_not_found');
  const out = await withTx(c.env, dbCtx(c), async (q) => {
    await q('select app.quiz_delete($1, $2)', [id, quizId]);
    return quizList(q, id);
  });
  assetCache.purge(`${id}/question-`);
  return c.json(out);
});

/** 帶來的題目用 packages/core 的規則檢查；有問題就指出第幾題。before：前面還有幾題（題號從那裡接著算）。 */
function questionList(raw: unknown, before: number): Question[] | Response {
  if (!Array.isArray(raw)) return err(RULE_ERRORS.bad_question![0], 400, 'bad_question');
  if (before + raw.length > MAX_QUESTIONS) return err(`一份題庫最多 ${MAX_QUESTIONS} 題，請分成兩份。`, 400, 'bad_question');
  const list: Question[] = [];
  for (const [i, one] of (raw as unknown[]).entries()) {
    const n = before + i + 1;
    const r = checkQuestion(one);
    if (!r.ok) return err(`第 ${n} 題：${r.error}`, 400, 'bad_question');
    if (r.q.id !== undefined && !UUID.test(r.q.id)) return err(RULE_ERRORS.bad_question![0], 400, 'bad_question');
    if (containsTwId(r.q.text) || r.q.options.some(containsTwId)) return err(`第 ${n} 題：題目裡不能放身分證字號，請刪掉後再存。`, 400, 'bad_question');
    list.push(r.q);
  }
  return list;
}

/** 整份題目一次存（順序就是出題順序）。每一題都用 packages/core 的規則檢查；有問題就指出第幾題。 */
orgScoped.put('/events/:id/quizzes/:quizId/questions', async (c) => {
  const id = c.req.param('id');
  const quizId = c.req.param('quizId');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  if (!UUID.test(quizId)) return err(RULE_ERRORS.quiz_not_found![0], 404, 'quiz_not_found');
  const body = await jsonBody(c, 256 * 1024);
  if (!INT4(body.version)) return err(RULE_ERRORS.quiz_changed![0], 409, 'quiz_changed');
  const list = questionList(body.questions, 0);
  if (list instanceof Response) return list;
  const out = await withTx(c.env, dbCtx(c), async (q) => {
    await q('select app.quiz_set_questions($1, $2, $3::jsonb, $4)', [id, quizId, JSON.stringify(list), body.version]);
    return quizList(q, id);
  });
  assetCache.purge(`${id}/question-`);
  return c.json(out);
});

/** 複製題庫：to 是目標活動（同一個組織），不給就複製到同一場。 */
orgScoped.post('/events/:id/quizzes/:quizId/copy', async (c) => {
  const id = c.req.param('id');
  const quizId = c.req.param('quizId');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  if (!UUID.test(quizId)) return err(RULE_ERRORS.quiz_not_found![0], 404, 'quiz_not_found');
  const body = await jsonBody(c, 1024);
  const to = body.to === undefined || body.to === null ? id : body.to;
  if (typeof to !== 'string' || !UUID.test(to)) return err(NO_EVENT, 404);
  return c.json(await withTx(c.env, dbCtx(c), async (q) => {
    const [row] = await q<{ id: string }>('select app.quiz_copy($1, $2, $3) as id', [id, quizId, to]);
    return { id: row!.id, ...(await quizList(q, id)) };
  }));
});

/** 上傳題目圖片（大螢幕顯示）。瀏覽器已經先縮到上限以內。 */
orgScoped.put('/events/:id/questions/:questionId/image', async (c) => {
  const id = c.req.param('id');
  const questionId = c.req.param('questionId');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  if (!UUID.test(questionId)) return err(RULE_ERRORS.question_not_found![0], 404, 'question_not_found');
  const bytes = await readCapped(c, PRIZE_IMAGE_MAX_BYTES, `圖片太大了（上限 ${Math.round(PRIZE_IMAGE_MAX_BYTES / 1024)} KB），請縮小或換一張。`);
  if (bytes.length < 1) return err('沒有收到圖片，請重新選擇。', 400, 'bad_asset');
  const type = sniffImage(bytes);
  const size = type && imageSize(bytes);
  if (!type || !size) return err('只能上傳 PNG、JPEG 或 WebP 圖片，請換一張。', 400, 'bad_asset');
  if (Math.max(size.width, size.height) > PRIZE_IMAGE_MAX_SIDE) return err(`圖片的尺寸太大了（最長邊上限 ${PRIZE_IMAGE_MAX_SIDE} 像素），請縮小或換一張。`, 400, 'bad_asset');
  const out = await withTx(c.env, dbCtx(c), async (q) => {
    await q("select app.set_question_image($1, $2, $3, decode($4, 'base64'))", [id, questionId, type, toBase64(bytes)]);
    return quizList(q, id);
  });
  assetCache.purge(`${id}/question-${questionId}-`);
  return c.json(out);
});

orgScoped.delete('/events/:id/questions/:questionId/image', async (c) => {
  const id = c.req.param('id');
  const questionId = c.req.param('questionId');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  if (!UUID.test(questionId)) return err(RULE_ERRORS.question_not_found![0], 404, 'question_not_found');
  const out = await withTx(c.env, dbCtx(c), async (q) => {
    await q('select app.delete_question_image($1, $2)', [id, questionId]);
    return quizList(q, id);
  });
  assetCache.purge(`${id}/question-${questionId}-`);
  return c.json(out);
});

orgScoped.put('/events/:id/checkin-options', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const body = await jsonBody(c);
  let opensAt: string | null = null;
  if (body.opensAt !== null && body.opensAt !== undefined) {
    opensAt = zonedTime(body.opensAt);
    if (!opensAt) return err(RULE_ERRORS.bad_open_time![0], 400, 'bad_open_time');
  }
  if (typeof body.walkInLottery !== 'boolean') return err('請選擇現場新增的人能不能參加抽獎。', 400);
  await withTx(c.env, dbCtx(c), async (q) => {
    // 定時開始等於按「正式開始」：改時間要有「控制現場」；沒動到時間的照樣能存
    if (!c.get('org').rights.live && (await q('select 1 from events where id = $1 and checkin_opens_at is distinct from $2::timestamptz', [id, opensAt])).length) throw new Error('fafa:no_live');
    await q('select app.set_checkin_options($1, $2, $3)', [id, opensAt, body.walkInLottery]);
  });
  return c.json({ ok: true });
});

/** 建立報到站連結。連結和 PIN 只在這裡回傳一次，系統只存雜湊，之後查不到。 */
orgScoped.post('/events/:id/staff-links', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const body = await jsonBody(c);
  const label = typeof body.label === 'string' ? body.label.normalize('NFKC').trim() : '';
  if (label.length < 1 || label.length > 30) return err('請輸入站別名稱（30 字以內），例如「一樓入口」。', 400);
  if (containsTwId(label)) return err('站別名稱看起來含有身分證字號，請改掉。', 400);
  const made = await withTx(c.env, dbCtx(c), async (q) => {
    const [ev] = await q<{ code: string }>('select code from events where id = $1', [id]);
    if (!ev) return null;
    const [link] = await q<{ id: string; key: string; pin: string }>('select * from app.create_staff_link($1, $2)', [id, label]);
    return { code: ev.code, link: link! };
  });
  if (!made) return err(NO_EVENT, 404);
  const res = c.json({
    link: { id: made.link.id, label, url: `${new URL(c.req.url).origin}/live/station/${made.code}#k=${made.link.key}`, pin: made.link.pin },
  }, 201);
  res.headers.set('cache-control', 'no-store');
  return res;
});

orgScoped.delete('/events/:id/staff-links/:link', async (c) => {
  const { id, link } = c.req.param();
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  if (!UUID.test(link)) return err(RULE_ERRORS.link_not_found![0], 404, 'link_not_found');
  await withTx(c.env, dbCtx(c), (q) => q('select app.revoke_staff_link($1, $2)', [id, link]));
  return c.json({ ok: true });
});

/** 通知每一片：個人碼版本比 floor 舊的手機斷開。全部通知到才回 true。 */
async function resetPhones(env: Env, eventId: string, floor: number, shards: number): Promise<boolean> {
  const one = async (i: number) => {
    const stub = env.ROOM_SHARD.get(env.ROOM_SHARD.idFromName(`${eventId}:${i}`), { locationHint: 'apac' });
    for (let attempt = 0; ; attempt++) {
      try { await withTimeout(stub.codesReset(floor) as Promise<number>, 3000, '分片沒有回應'); return; } catch (e) { if (attempt >= 1) throw e; }
    }
  };
  const res = await Promise.allSettled(Array.from({ length: Math.min(shards, 32) }, (_, i) => one(i)));
  return res.every((r) => r.status === 'fulfilled');
}

/** 整場重新產生個人 QR：舊的全部失效。 */
orgScoped.post('/events/:id/codes/regenerate', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const row = await withTx(c.env, dbCtx(c), async (q) => {
    const [made] = await q<{ n: number }>('select app.regenerate_codes($1) as n', [id]);
    const [ev] = await q<{ floor: number; shards: number | null }>('select code_floor as floor, shard_count as shards from events where id = $1', [id]);
    return { n: made!.n, floor: ev!.floor, shards: ev!.shards };
  });
  // 用舊 QR 進來、還開著的手機一起斷開；通知不到的，手上的憑證最長 10 分鐘到期
  const closed = await resetPhones(c.env, id, row.floor, row.shards ?? shardCount(row.n));
  return c.json({ ok: true, count: row.n, closed });
});

/** 座位卡一批最多幾張（AC-CHK-02）：一次畫太多 QR 會把瀏覽器拖垮。 */
const CARD_BATCH = 300;
type CardBy = 'table' | 'department';
const cardBy = (v: string | undefined): CardBy | null => (v === 'table' || v === 'department' ? v : null);

/**
 * 名單字型檢查（AC-DRW-12）：名單裡姓名、部門用到的每一個字（不重複）。瀏覽器拿去檢查這台電腦、舞台字型顯示不顯示得出來。
 * 只回字，不回是誰；看得到名單的人才拿得到（events、attendees 都有組織隔離）。
 */
orgScoped.get('/events/:id/roster/chars', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const result = await withTx(c.env, dbCtx(c), async (q) => {
    const [ev] = await q<{ id: string }>('select id from events where id = $1', [id]);
    if (!ev) return null;
    const [row] = await q<{ chars: string }>(
      `select coalesce(string_agg(ch, '' order by ch), '') as chars from (
         select distinct ch from attendees a, regexp_split_to_table(a.name || coalesce(a.department, ''), '') ch
         where a.event_id = $1 and ch !~ '^[[:space:]]$') x`, [id]);
    return row?.chars ?? '';
  });
  if (result === null) return err(NO_EVENT, 404);
  return c.json({ chars: result });
});

orgScoped.get('/events/:id/cards/groups', async (c) => {
  const id = c.req.param('id');
  const by = cardBy(c.req.query('by'));
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  if (!by) return err('請選擇依桌次或依部門分批。', 400);
  const result = await withTx(c.env, dbCtx(c), async (q) => {
    const [ev] = await q<{ name: string }>('select name from events where id = $1', [id]);
    if (!ev) return null;
    return { name: ev.name, groups: await q<{ key: string | null; n: number }>('select key, n from app.event_card_groups($1, $2)', [id, by]) };
  });
  if (!result) return err(NO_EVENT, 404);
  return c.json({ eventName: result.name, batch: CARD_BATCH, groups: result.groups.map((g) => ({ key: g.key, count: g.n })) });
});

interface CardRow extends Record<string, unknown> {
  id: string; name: string; employee_no: string | null; department: string | null; table_label: string | null; category: string; source: string; code: string;
}

/** 一批座位卡：某一桌或某個部門（none=1 是沒有填的那一組），超過 300 人用 page 往後翻。 */
orgScoped.get('/events/:id/cards', async (c) => {
  const id = c.req.param('id');
  const by = cardBy(c.req.query('by'));
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  if (!by) return err('請選擇依桌次或依部門分批。', 400);
  const key = c.req.query('none') === '1' ? null : (c.req.query('key') ?? '').slice(0, 60);
  const page = Number(c.req.query('page') ?? '0');
  if (!Number.isInteger(page) || page < 0 || page > 1000) return err('頁碼不正確，請重新整理。', 400);
  const origin = new URL(c.req.url).origin;
  const result = await withTx(c.env, dbCtx(c), async (q) => {
    const [ev] = await q<{ code: string; name: string }>('select code, name from events where id = $1', [id]);
    if (!ev) return null;
    // 多拿一筆，才知道後面還有沒有
    const rows = await q<CardRow>('select * from app.event_cards($1, $2, $3, $4, $5)', [id, by, key, CARD_BATCH + 1, page * CARD_BATCH]);
    // 卡片上有每個人的 QR：和匯出個人連結一樣留下紀錄（資料庫會擋掉短時間的重複）
    if (rows.length) await q("select app.audit_write('roster.cards', $1, '{}')", [id]);
    return { ev, rows };
  });
  if (!result) return err(NO_EVENT, 404);
  const res = c.json({
    eventName: result.ev.name,
    more: result.rows.length > CARD_BATCH,
    cards: result.rows.slice(0, CARD_BATCH).map((r) => ({
      id: r.id, name: r.name, employeeNo: r.employee_no, department: r.department, table: r.table_label, category: r.category,
      link: personalLink(origin, result.ev.code, r.code),
    })),
  });
  res.headers.set('cache-control', 'no-store');
  return res;
});

const csvFile = (csv: string, filename: string) => new Response(csv, {
  headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${filename}"`, 'cache-control': 'no-store' },
});
const categoryLabel = (v: string) => (CATEGORY_LABELS as Record<string, string>)[v] ?? v;

/** 匯出每個人的個人連結（給主辦自己用 Email、LINE 發）。 */
orgScoped.get('/events/:id/links/export', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const origin = new URL(c.req.url).origin;
  const result = await withTx(c.env, dbCtx(c), async (q) => {
    const [ev] = await q<{ code: string }>('select code from events where id = $1', [id]);
    if (!ev) return null;
    const rows = await q<CardRow>("select * from app.event_cards($1, 'all', null, 6000, 0)", [id]);
    await q("select app.audit_write('roster.export_links', $1, $2)", [id, JSON.stringify({ rows: rows.length })]);
    const seats = new Map((await q<{ id: string; seat_no: string | null; nickname: string | null }>('select id, seat_no, nickname from attendees where event_id = $1 and (seat_no is not null or nickname is not null)', [id])).map((r) => [r.id, r]));
    return { ev, rows, seats };
  });
  if (!result) return err(NO_EVENT, 404);
  return csvFile(toCsv(
    ['員工編號', '姓名', '部門', '桌次', '座位號', '暱稱', '身分類別', '個人連結'],
    result.rows.map((r) => [r.employee_no ?? '', r.name, r.department ?? '', r.table_label ?? '', result.seats.get(r.id)?.seat_no ?? '', result.seats.get(r.id)?.nickname ?? '', categoryLabel(r.category), personalLink(origin, result.ev.code, r.code)]),
  ), 'personal-links.csv');
});

const CHECKIN_METHODS: Record<string, string> = { qr: '掃個人 QR', search: '搜尋', walk_in: '現場新增', self: '自助報到' };

/** 報到明細（AC-CHK-07）：每一筆報到與取消報到。 */
orgScoped.get('/events/:id/checkins/export', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  type Row = { occurred_at: string; kind: string; effective: boolean; employee_no: string | null; name: string; department: string | null; table_label: string | null; category: string; method: string; station: string | null; source: string };
  const rows = await withTx(c.env, dbCtx(c), async (q) => {
    const [ev] = await q('select 1 from events where id = $1', [id]);
    if (!ev) return null;
    const list = await q<Row>('select * from app.checkin_export($1)', [id]);
    await q("select app.audit_write('checkin.export', $1, $2)", [id, JSON.stringify({ rows: list.length })]);
    return list;
  });
  if (!rows) return err(NO_EVENT, 404);
  return csvFile(toCsv(
    ['時間（台北）', '動作', '目前狀態', '員工編號', '姓名', '部門', '桌次', '身分類別', '方式', '站別', '來源'],
    rows.map((r) => [
      taipeiDateTime(new Date(r.occurred_at)),
      r.kind === 'cancel' ? '取消報到' : '報到',
      r.kind === 'cancel' ? '' : r.effective ? '有效' : '已取消',
      r.employee_no ?? '', r.name, r.department ?? '', r.table_label ?? '', categoryLabel(r.category),
      r.kind === 'cancel' ? '' : CHECKIN_METHODS[r.method] ?? r.method,
      r.station ?? '', r.source === 'offline' ? '離線' : '線上',
    ]),
  ), 'checkins.csv');
});

// 名單匯入 ---------------------------------------------------------------------
// 檔案在瀏覽器解析；這裡收到的是整理過的資料列，每一列都重新檢查。
// 流程：開始 → 分批上傳（每批最多 500 列）→ 預覽 → 套用；最近一次可以復原。

/**
 * 主辦指定「檔案的第幾列和名單上的誰是同一人」。沒給就是沒有指定；給了但格式不對回 null（整個請求不收，
 * 不能把看不懂的那幾筆默默丟掉：丟掉的那一列會被當成新增，原本那個人可能被移除）。
 */
function cleanChoices(input: unknown): Record<string, string> | null {
  if (input === undefined || input === null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) return null;
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length > 200) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (!/^[1-9][0-9]{0,3}$/.test(k) || Number(k) > ROSTER_MAX_ROWS || typeof v !== 'string' || !UUID.test(v)) return null;
    out[k] = v;
  }
  return out;
}
const BAD_CHOICES = () => err('「同一人」的選擇格式不正確，請重新預覽。', 400, 'import_bad_choices');

/** 確認這份草稿屬於網址上的這場活動（而且是我自己開的、還沒套用）。 */
async function draftBelongs(q: Query, batch: string, eventId: string): Promise<boolean> {
  const [row] = await q<{ event: string }>('select app.import_draft_event($1) as event', [batch]);
  return row?.event === eventId;
}

orgScoped.post('/events/:id/imports', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const body = (await jsonBody(c)) as { fileName?: unknown; rows?: unknown };
  const rows = Number.isInteger(body.rows) ? (body.rows as number) : 0;
  if (rows < 1) return err('這個檔案裡沒有名單，請確認有填資料後再匯入。', 400);
  if (rows > ROSTER_MAX_ROWS) return err(RULE_ERRORS.import_too_many![0], 400, 'import_too_many');
  // 檔名只是給人看的標記；看起來夾著證號的檔名不存
  const given = typeof body.fileName === 'string' ? body.fileName.slice(0, 200) : '';
  const fileName = containsTwId(given) ? '' : given;
  const [row] = await withTx(c.env, dbCtx(c), (q) =>
    q<{ batch: string; roster_version: number }>('select * from app.import_start($1, $2, $3)', [id, fileName, rows]),
  );
  return c.json({ batch: row!.batch, rosterVersion: row!.roster_version }, 201);
});

orgScoped.put('/events/:id/imports/:batch/rows', async (c) => {
  const { id, batch } = c.req.param();
  if (!UUID.test(id) || !UUID.test(batch)) return err('這次匯入已經失效，請重新選擇檔案。', 404, 'import_not_found');
  const body = (await jsonBody(c, 2 * 1024 * 1024)) as { rows?: unknown };
  if (!Array.isArray(body.rows) || body.rows.length < 1 || body.rows.length > ROSTER_BATCH) {
    return err('匯入的資料格式不正確，請重新選擇檔案。', 400, 'import_bad_rows');
  }
  const clean: RosterRow[] = [];
  // 部署前就開著的頁面不會帶座位號、暱稱、上大螢幕這三欄：名單上已經有填的話不收，免得整批清掉
  const old = body.rows.some((r) => typeof r === 'object' && r !== null && !('stage_ok' in r));
  const problems: { rowNo: number; message: string }[] = [];
  const seen = new Set<number>();
  for (const raw of body.rows) {
    const checked = checkRosterRow(raw);
    if ('error' in checked) problems.push({ rowNo: Number((raw as { row_no?: unknown })?.row_no) || 0, message: checked.error });
    else if (seen.has(checked.row.row_no)) problems.push({ rowNo: checked.row.row_no, message: '同一列送了兩次。' });
    else { seen.add(checked.row.row_no); clean.push(checked.row); }
  }
  if (problems.length > 0) {
    return Response.json({ error: `有 ${problems.length} 列資料不正確，沒有匯入。請修正後重新選擇檔案。`, code: 'import_bad_rows', problems: problems.slice(0, 50) }, { status: 400 });
  }
  try {
    const staged = await withTx(c.env, dbCtx(c), async (q) => {
      if (!(await draftBelongs(q, batch, id))) return null;
      if (old) {
        const [has] = await q<{ v: boolean }>('select exists(select 1 from attendees where event_id = $1 and (seat_no is not null or nickname is not null or not stage_ok)) as v', [id]);
        if (has!.v) return 'old' as const;
      }
      const [row] = await q<{ n: number }>('select app.import_add_rows($1, $2::jsonb) as n', [batch, JSON.stringify(clean)]);
      return row!.n;
    });
    if (staged === null) return err('這次匯入已經失效，請重新選擇檔案。', 404, 'import_not_found');
    if (staged === 'old') return err('這一頁是舊版，匯入會清掉名單上的座位號與暱稱。請重新整理頁面再匯入。', 409, 'page_outdated');
    return c.json({ staged });
  } catch (e) {
    const known = dataError(e, '檔案裡有重複的資料列，請重新選擇檔案。');
    if (known) return known;
    throw e;
  }
});

orgScoped.post('/events/:id/imports/:batch/preview', async (c) => {
  const { id, batch } = c.req.param();
  if (!UUID.test(id) || !UUID.test(batch)) return err('這次匯入已經失效，請重新選擇檔案。', 404, 'import_not_found');
  const body = (await jsonBody(c)) as { choices?: unknown };
  const choices = cleanChoices(body.choices);
  if (!choices) return BAD_CHOICES();
  const preview = await withTx(c.env, dbCtx(c), async (q) => {
    if (!(await draftBelongs(q, batch, id))) return null;
    // 名單版本是和差異在同一個查詢裡讀的（在 import_preview 裡），不會一個新一個舊
    const [row] = await q<{ p: Record<string, unknown> }>('select app.import_preview($1, $2::jsonb) as p', [batch, JSON.stringify(choices)]);
    return row!.p;
  });
  if (!preview) return err('這次匯入已經失效，請重新選擇檔案。', 404, 'import_not_found');
  return c.json({ preview });
});

orgScoped.post('/events/:id/imports/:batch/apply', async (c) => {
  const { id, batch } = c.req.param();
  if (!UUID.test(id) || !UUID.test(batch)) return err('這次匯入已經失效，請重新選擇檔案。', 404, 'import_not_found');
  const body = (await jsonBody(c)) as { choices?: unknown; remove?: unknown; rosterVersion?: unknown };
  if (!Number.isInteger(body.rosterVersion)) return err('請先預覽再匯入。', 400);
  const choices = cleanChoices(body.choices);
  if (!choices) return BAD_CHOICES();
  try {
    const summary = await withTx(c.env, dbCtx(c), async (q) => {
      if (!(await draftBelongs(q, batch, id))) return null;
      const [row] = await q<{ s: Record<string, number> }>(
        'select app.import_apply($1, $2::jsonb, $3, $4) as s',
        [batch, JSON.stringify(choices), body.remove === true, body.rosterVersion],
      );
      return row!.s;
    });
    if (!summary) return err('這次匯入已經失效，請重新選擇檔案。', 404, 'import_not_found');
    checkinChanged(c, id);   // 名單人數變了：歡迎牆與控台的總人數跟著更新
    rescan(c, id);   // 得獎者被移除或補回來：對帳跟著更新
    return c.json({ summary });
  } catch (e) {
    const known = checkedInError(e, '不在檔案裡的人當中，有人已經有報到紀錄，不能移除。請取消勾選「移除不在檔案裡的人」再匯入。')
      ?? dataError(e, '匯入後會有重複的員工編號（名單上已經有人用了同一個編號）。請修正檔案後重新匯入。');
    if (known) return known;
    throw e;
  }
});

orgScoped.delete('/events/:id/imports/:batch', async (c) => {
  const { id, batch } = c.req.param();
  if (!UUID.test(id) || !UUID.test(batch)) return err('這次匯入已經失效，請重新選擇檔案。', 404, 'import_not_found');
  const ok = await withTx(c.env, dbCtx(c), async (q) => {
    if (!(await draftBelongs(q, batch, id))) return false;
    await q('select app.import_cancel($1)', [batch]);
    return true;
  });
  if (!ok) return err('這次匯入已經失效，請重新選擇檔案。', 404, 'import_not_found');
  return c.json({ ok: true });
});

/** 復原最近一次匯入。要指明是哪一次（畫面上看到的那一次）：如果之後又有人匯入，就不會復原錯。 */
orgScoped.post('/events/:id/imports/undo', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const body = (await jsonBody(c)) as { batch?: unknown };
  if (typeof body.batch !== 'string' || !UUID.test(body.batch)) return err('請重新整理頁面，確認要復原的是哪一次匯入。', 400, 'undo_stale');
  try {
    const [row] = await withTx(c.env, dbCtx(c), (q) => q<{ s: Record<string, number> }>('select app.import_undo($1, $2) as s', [id, body.batch]));
    checkinChanged(c, id);   // 名單人數變了：歡迎牆與控台的總人數跟著更新
    return c.json({ summary: row!.s });
  } catch (e) {
    const known = checkedInError(e, '這次匯入新增的人當中，已經有人報到了，所以不能復原。')
      ?? dataError(e, '復原會讓員工編號重複：匯入之後有人新增了同一個編號。請先處理那一位再復原。');
    if (known) return known;
    throw e;
  }
});

/** 控台與舞台的連線憑證。T01 只有控台與由控台開啟的舞台；主控權與配對碼在 T08、T14。 */
orgScoped.post('/events/:id/room-token', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const body = (await jsonBody(c)) as { role?: unknown; device?: unknown };
  const role = body.role === 'stage' ? 'stage' : body.role === 'console' ? 'console' : null;
  if (!role) return err(RULE_ERRORS.bad_role![0], 400);
  // 帶上這台裝置的編號：控台的主控權綁定裝置，格式不對就當作沒帶（只能看）；舞台只用來在顧場畫面分辨是哪一台
  const device = typeof body.device === 'string' && DEVICE.test(body.device) ? body.device : undefined;
  const exists = await withTx(c.env, dbCtx(c), (q) => q('select 1 from events where id = $1', [id]));
  if (exists.length === 0) return err(NO_EVENT, 404);
  // 憑證帶使用者編號與簽發時間：成員被移除時，房間可以切斷他的連線、擋下他移除前拿到的憑證。
  // 簽發時間用「確認成員資格之前」的時間：就算移除剛好發生在確認之後、簽章之前，這張憑證也算移除前簽發的。
  const issuedAt = c.get('startedAt');
  const token = await roomToken(c.env, { e: id, r: role, u: c.get('user').id, i: issuedAt, x: issuedAt + ROOM_TOKEN_SECONDS, ...(device ? { d: device } : {}) });
  return c.json({ token, expiresIn: ROOM_TOKEN_SECONDS });
});

// 成員與邀請 -------------------------------------------------------------------
orgScoped.get('/members', async (c) => {
  const org = c.get('org');
  const data = await withTx(c.env, dbCtx(c), async (q) => ({
    members: await q<{ user_id: string; email: string | null; role: string; created_at: Date; rights: Rights }>(
      'select user_id, email, role, created_at, r.rights from app.org_member_list() join app.org_member_rights() r using (user_id) order by created_at',
    ),
    // 邀請名單只有擁有者看得到（資料列權限也這樣限制）
    invites: org.role === 'owner'
      ? await q<{ id: string; email: string; expires_at: Date }>(
          `select id, email, expires_at from org_invites
           where accepted_at is null and closed_at is null and expires_at > now() order by created_at`,
        )
      : [],
  }));
  return c.json({
    role: org.role,
    members: data.members.map((m) => ({ userId: m.user_id, email: m.email, role: m.role, rights: m.rights, joinedAt: m.created_at, you: m.user_id === c.get('user').id })),
    invites: data.invites.map((i) => ({ id: i.id, email: i.email, expiresAt: i.expires_at })),
  });
});

orgScoped.post('/invites', async (c) => {
  const body = (await jsonBody(c)) as { email?: unknown };
  const email = typeof body.email === 'string' ? body.email.trim() : '';
  if (!email) return err('請輸入對方的 Email。', 400, 'bad_email');
  const id = await withTx(c.env, dbCtx(c), async (q) => (await q<{ id: string }>('select app.invite_member($1) as id', [email]))[0]!.id);
  return c.json({ invite: { id } }, 201);
});

orgScoped.delete('/invites/:id', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err('這個邀請已經失效。', 404, 'invite_not_found');
  await withTx(c.env, dbCtx(c), (q) => q('select app.revoke_invite($1)', [id]));
  return c.json({ ok: true });
});

/** 通知房間：沒送到就隔一下再試，最多三次 */
async function retry<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await work(); } catch (e) {
      if (attempt >= 2) throw e;
      await new Promise((r) => setTimeout(r, 100 * 2 ** attempt));
    }
  }
}

/**
 * 成員離開或被移除後，馬上通知活動的房間切斷他開著的控台、舞台連線（AC-PLT-01）。
 * 只通知日期最接近今天的幾場（一個請求能呼叫的房間數有上限），失敗會重試。
 * 沒通知到的也不會漏：每個房間每 30 秒會自己向資料庫確認連線的人還是不是成員（room.ts 的 alarm）。
 */
async function closeRoomConnections(env: Env, eventIds: string[], userId: string): Promise<number> {
  const one = async (eventId: string) => {
    const stub = env.EVENT_ROOM.get(env.EVENT_ROOM.idFromName(eventId), { locationHint: 'apac' });
    await retry(() => stub.revokeUser(userId) as Promise<unknown>);
  };
  const results = await Promise.allSettled(eventIds.map(one));
  const failed = results.filter((r) => r.status === 'rejected').length;
  if (failed > 0) console.error(JSON.stringify({ at: 'revoke_failed', failed, total: eventIds.length }));
  return failed;
}

/** 還開著的入口（app.org_open_access）：哪一場、哪些報到站連結、幾台配對的舞台 */
interface OpenAccess { event: string; name: string; links: string[]; stages: number }

const NOTIFY_ROOMS = 30;
const eventIdsSql = `select id from events order by abs(event_date - (now() at time zone 'Asia/Taipei')::date), created_at desc limit ${NOTIFY_ROOMS}`;

orgScoped.delete('/members/:userId', async (c) => {
  const target = c.req.param('userId');
  if (!UUID.test(target)) return err(RULE_ERRORS.member_not_found![0], 404, 'member_not_found');
  const { ids: eventIds, open } = await withTx(c.env, dbCtx(c), async (q) => {
    await q('select app.remove_member($1)', [target]);
    const [open] = await q<{ v: OpenAccess[] }>('select app.org_open_access() as v');
    return { ids: (await q<{ id: string }>(eventIdsSql)).map((r) => r.id), open: open!.v };
  });
  // notClosed > 0：有幾場活動的房間暫時通知不到，他開著的控台最晚 1 分鐘內由房間自己切斷
  const notClosed = await closeRoomConnections(c.env, eventIds, target);
  // 報到站連結與配對的舞台不綁個人：列給擁有者，讓他決定要不要停用
  return c.json({ ok: true, notClosed, open });
});

orgScoped.patch('/members/:userId', async (c) => {
  const target = c.req.param('userId');
  if (!UUID.test(target)) return err(RULE_ERRORS.member_not_found![0], 404, 'member_not_found');
  const body = (await jsonBody(c)) as { role?: unknown };
  if (body.role !== 'owner' && body.role !== 'member') return err(RULE_ERRORS.bad_role![0], 400, 'bad_role');
  await withTx(c.env, dbCtx(c), (q) => q('select app.set_member_role($1, $2)', [target, body.role]));
  return c.json({ ok: true });
});

/**
 * 擁有者改一位成員的三個開關（AC-ONE-14）。關掉「控制現場」時，他正在主控的活動在資料庫裡已經收回，
 * 這裡再告訴房間：他那台馬上不能換畫面，其他控台馬上看得到可以接手。
 */
orgScoped.put('/members/:userId/rights', async (c) => {
  const target = c.req.param('userId');
  if (!UUID.test(target)) return err(RULE_ERRORS.member_not_found![0], 404, 'member_not_found');
  const { edit, live, undo } = (await jsonBody(c, 1024)) as { edit?: unknown; live?: unknown; undo?: unknown };
  if (typeof edit !== 'boolean' || typeof live !== 'boolean' || typeof undo !== 'boolean') return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  const [row] = await withTx(c.env, dbCtx(c), (q) => q<{ v: { freed: { id: string; epoch: number }[]; offline: number } }>('select app.set_member_rights($1, $2, $3, $4) as v', [target, edit, live, undo]));
  const { freed, offline } = row!.v;
  // 沒有人對得上的鑰匙：這一場現在沒有主控
  const told = await Promise.allSettled(freed.map(async (e) => {
    const nobody = await sha256Hex(crypto.randomUUID());
    await retry(() => roomCall(c, e.id, (room) => room.controlSet(e.id, e.epoch, nobody) as Promise<void>));
  }));
  return c.json({ ok: true, freed: freed.length, offline, notTold: told.filter((r) => r.status === 'rejected').length });
});

orgScoped.post('/members/leave', async (c) => {
  const me = c.get('user').id;
  const eventIds = await withTx(c.env, dbCtx(c), async (q) => {
    const ids = (await q<{ id: string }>(eventIdsSql)).map((r) => r.id);
    await q('select app.leave_org()');
    return ids;
  });
  const notClosed = await closeRoomConnections(c.env, eventIds, me);
  return c.json({ ok: true, notClosed });
});

// 操作紀錄（只有擁有者）-------------------------------------------------------
interface AuditRow extends Record<string, unknown> {
  id: string;
  created_at: Date;
  action: string;
  detail: Record<string, unknown>;
  event_id: string | null;
  actor_user_id: string | null;
  actor_email: string | null;
  target_user_id: string | null;
  target_email: string | null;
}

/** 顯示一個人：還在組織裡的顯示 Email；已經離開的只顯示編號前 8 碼（不顯示他現在的信箱）。 */
function who(userId: string | null, email: string | null): string | null {
  if (!userId) return null;
  return email ?? `已離開的成員（${userId.slice(0, 8)}）`;
}
/** 操作紀錄的操作人：支援模式的讀取是平台人員做的（不是組織成員），不顯示成「已離開的成員」 */
const actorOf = (r: { action: string; actor_user_id: string | null; actor_email: string | null }): string =>
  r.action === 'support.access' ? `平台支援人員（${(r.actor_user_id ?? '').slice(0, 8)}）` : who(r.actor_user_id, r.actor_email) ?? '系統';

/** 匯出的「細節」只列這幾個欄位；人是誰一律看「操作人」「對象」兩欄（那裡會遮蔽已離開的人），不輸出完整的使用者編號。 */
const AUDIT_DETAIL_LABELS: Record<string, string> = { edit: '改設定', live: '控制現場', undo: '退回並清除', role: '角色', from: '原本', to: '改為', rows: '筆數', truncated: '有截斷', tier: '級距', total: '金額', discount: '折扣', by: '操作者', kind: '種類', attendees: '參加者', winners: '得獎者', hours: '小時', name: '名稱', source: '報到資料', auto: '自動揭曉' };
/** 離線期間抽獎用的報到資料（AC-OFF-02）：選「全部名單都算已到」是放寬規則，匯出要看得出來 */
const ATTENDANCE_LABELS: Record<string, string> = { synced: '已同步的報到', all: '全部名單都算已到' };
function auditDetailText(detail: Record<string, unknown> | null): string {
  return Object.entries(AUDIT_DETAIL_LABELS)
    .filter(([key]) => detail && detail[key] !== undefined && detail[key] !== false
      // source 這個名字別的動作也用（新增的方式）：只有離線的報到資料才列
      && (key !== 'source' || Object.hasOwn(ATTENDANCE_LABELS, String(detail[key]))))
    .map(([key, label]) => `${label}：${detail![key] === true ? '是' : key === 'source' ? ATTENDANCE_LABELS[String(detail![key])] : String(detail![key])}`)
    .join('；');
}

const AUDIT_EXPORT_BATCH = 5000;
const AUDIT_EXPORT_MAX = 50_000;

/** 驗證查詢條件。活動要屬於目前組織，否則跟不存在一樣回 404。 */
async function auditFilter(
  c: { req: { query(k: string): string | undefined }; get(k: 'org'): OrgRef },
  q: Query,
): Promise<{ event: string | null; before: string | null } | Response> {
  if (c.get('org').role !== 'owner') return err(RULE_ERRORS.not_owner![0], 403, 'not_owner');
  const event = c.req.query('event') ?? null;
  const before = c.req.query('before') ?? null;
  if (event !== null && !UUID.test(event)) return err(NO_EVENT, 404);
  if (before !== null && !/^\d{1,18}$/.test(before)) return err('參數不正確，請重新整理後再試一次。', 400);
  if (event !== null && (await q('select 1 from events where id = $1', [event])).length === 0) return err(NO_EVENT, 404);
  return { event, before };
}

// 中獎清冊與抽獎稽核紀錄（AC-DRW-10）---------------------------------------------
// 兩份都沒有身分證字號（系統裡本來就沒有這個欄位）。
type WinnerRow = {
  winner_id: string; draw_seq: string; round: number; draw_kind: string; prize_kind: string; prize_name: string; prize_type: string | null;
  value: number | null; value_basis: string | null; provider: string | null; name: string | null; employee_no: string | null;
  department: string | null; category: string | null; state: 'won' | 'claimed' | 'void'; void_reason: string | null;
  claimed_at: string | null; claim_station: string | null; source: string; revealed_at: string;
};
/** 抽出方式：抽獎、加碼、指定、競賽（問答頒獎）；重抽另外標明。 */
function drawMethod(drawKind: string, prizeKind: string): string {
  // 問答頒獎的紀錄類型也是「指定」（不是抽獎），所以先看獎項的類型
  if (prizeKind === 'contest') return '競賽';
  if (drawKind === 'assigned' || prizeKind === 'assigned') return '指定';
  const base = prizeKind === 'bonus' ? '加碼' : '抽獎';
  return drawKind === 'redraw' ? `${base}（重抽）` : base;
}
const winnerState = (r: { state: string; void_reason: string | null }) =>
  r.state === 'void' ? `已作廢（${VOID_REASON_LABELS[r.void_reason ?? ''] ?? '未註明'}）` : r.state === 'claimed' ? '已領取' : '未領取';
const sourceLabel = (s: string | null) => (s === 'offline' ? '離線' : '線上');

async function winnerRoster(q: Query, eventId: string): Promise<{ ev: { name: string; event_date: string }; rows: WinnerRow[] } | null> {
  const [ev] = await q<{ name: string; event_date: string }>("select name, to_char(event_date, 'YYYY-MM-DD') as event_date from events where id = $1", [eventId]);
  if (!ev) return null;
  return { ev, rows: await q<WinnerRow>('select * from app.winner_roster($1)', [eventId]) };
}

/** 後台的得獎清冊畫面。 */
orgScoped.get('/events/:id/winners', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const result = await withTx(c.env, dbCtx(c), (q) => winnerRoster(q, id));
  if (!result) return err(NO_EVENT, 404);
  // 欄位不叫 winners：流程測試規定揭曉前任何回應都不能有 winners 欄位（這裡揭曉前是空的，但規則保持單純）
  return noStore(c.json({
    rows: result.rows.map((r) => ({
      id: r.winner_id, prize: r.prize_name, round: r.round, method: drawMethod(r.draw_kind, r.prize_kind),
      name: r.name, employeeNo: r.employee_no, department: r.department,
      state: r.state, status: winnerState(r), claimedAt: r.claimed_at, station: r.claim_station,
    })),
  }));
});

orgScoped.get('/events/:id/winners/export', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const result = await withTx(c.env, dbCtx(c), async (q) => {
    const r = await winnerRoster(q, id);
    if (r) await q("select app.audit_write('winners.export', $1, $2)", [id, JSON.stringify({ rows: r.rows.length })]);
    return r;
  });
  if (!result) return err(NO_EVENT, 404);
  return csvFile(toCsv(
    ['活動', '日期', '輪次', '獎項', '姓名', '員工編號', '部門', '身分類別', '獎品類型', '價值（元）', '價值依據', '提供者', '抽出方式', '狀態', '領取時間（台北）', '領取站別', '來源'],
    result.rows.map((r) => [
      result.ev.name, result.ev.event_date, r.round, r.prize_name, r.name ?? '', r.employee_no ?? '', r.department ?? '',
      r.category ? categoryLabel(r.category) : '', r.prize_type ? PRIZE_TYPES[r.prize_type] ?? r.prize_type : '', r.value ?? '',
      r.value_basis ? VALUE_BASES[r.value_basis] ?? r.value_basis : '', r.provider ?? '', drawMethod(r.draw_kind, r.prize_kind), winnerState(r),
      r.claimed_at ? taipeiDateTime(new Date(r.claimed_at)) : '', r.claim_station ?? '', sourceLabel(r.source),
    ]),
  ), 'winners.csv');
});

const DRAW_RECORDS: Record<string, string> = { draw: '抽獎', reveal: '揭曉', cancel: '整輪取消', void: '作廢', claim: '領取', unclaim: '取消領取' };

/** 稽核匯出的「原因」：作廢的原因、整輪取消的原因（這個欄位上線前的取消沒有記錄）、重抽補的是誰的缺額與當初作廢的原因。 */
function auditReason(r: { record: string; draw_kind: string; reason: string | null; redraw_for: { name: string; employeeNo: string | null; reason: string }[] | null }): string {
  if (r.record === 'void') return r.reason ? VOID_REASON_LABELS[r.reason] ?? r.reason : '';
  if (r.record === 'cancel') return r.reason ? CANCEL_REASON_LABELS[r.reason] ?? r.reason : '未記錄';
  if (r.record === 'draw' && r.draw_kind === 'redraw') {
    return `補缺額：${(r.redraw_for ?? []).map((x) => `${x.name}${x.employeeNo ? `（${x.employeeNo}）` : ''}${VOID_REASON_LABELS[x.reason] ?? x.reason}`).join('、')}`;
  }
  return '';
}

/** 規則快照：原樣的 JSON；離線時放寬成「全部名單都算已到」的，前面用中文寫明 */
const rulesText = (rules: unknown): string =>
  `${(rules as { attendance?: string } | null)?.attendance === 'all' ? `${ATTENDANCE_LABELS.all}；` : ''}${JSON.stringify(rules)}`;

orgScoped.get('/events/:id/draws/export', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  type Row = {
    at: string; record: string; draw_seq: string; prize_name: string; round: number; draw_kind: string; prize_kind: string;
    drawn: number | null; pool_size: number | null; pool_hash: string | null; rules: unknown; rng: string | null;
    name: string | null; employee_no: string | null; reason: string | null; return_to_pool: boolean | null;
    redraw_for: { name: string; employeeNo: string | null; reason: string }[] | null;
    actor_user_id: string | null; actor_email: string | null; station: string | null; source: string | null;
  };
  const rows = await withTx(c.env, dbCtx(c), async (q) => {
    const [ev] = await q('select 1 from events where id = $1', [id]);
    if (!ev) return null;
    const list = await q<Row>('select * from app.draw_audit($1)', [id]);
    await q("select app.audit_write('draw_audit.export', $1, $2)", [id, JSON.stringify({ rows: list.length })]);
    return list;
  });
  if (!rows) return err(NO_EVENT, 404);
  return csvFile(toCsv(
    ['時間（台北）', '紀錄', '抽獎序號', '獎項', '輪次', '抽出方式', '抽出人數', '獎池人數', '獎池指紋', '規則快照', '亂數來源', '得獎者', '員工編號', '原因', '放回獎池', '操作人', '來源'],
    rows.map((r) => [
      taipeiDateTime(new Date(r.at)), DRAW_RECORDS[r.record] ?? r.record, r.draw_seq, r.prize_name, r.round, drawMethod(r.draw_kind, r.prize_kind),
      r.drawn ?? '', r.pool_size ?? '', r.pool_hash ?? '', r.record === 'draw' ? rulesText(r.rules) : '', r.rng ?? '',
      r.name ?? '', r.employee_no ?? '', auditReason(r),
      r.return_to_pool === null ? '' : r.return_to_pool ? '是' : '否',
      who(r.actor_user_id, r.actor_email) ?? (r.station ? `報到站：${r.station}` : ''), sourceLabel(r.source),
    ]),
  ), 'draw-audit.csv');
});

orgScoped.get('/audit', async (c) => {
  const result = await withTx(c.env, dbCtx(c), async (q) => {
    const f = await auditFilter(c, q);
    if (f instanceof Response) return f;
    return q<AuditRow>('select * from app.audit_list($1, $2, 100)', [f.event, f.before]);
  });
  if (result instanceof Response) return result;
  return c.json({
    entries: result.map((r) => ({
      id: String(r.id),
      at: r.created_at,
      action: r.action,
      label: auditActionLabel(r.action),
      eventId: r.event_id,
      actor: actorOf(r),
      target: who(r.target_user_id, r.target_email),
    })),
    more: result.length === 100,
  });
});

orgScoped.get('/audit/export', async (c) => {
  const result = await withTx(c.env, dbCtx(c), async (q) => {
    const f = await auditFilter(c, q);
    if (f instanceof Response) return f;
    // 分批讀到完，最多 5 萬筆；超過時在檔案最後一列寫明，不會無聲截斷。
    const rows: AuditRow[] = [];
    let before: string | null = null;
    let truncated = false;
    for (;;) {
      const batch: AuditRow[] = await q<AuditRow>('select * from app.audit_list($1, $2, $3)', [f.event, before, AUDIT_EXPORT_BATCH]);
      rows.push(...batch);
      if (batch.length < AUDIT_EXPORT_BATCH) break;
      before = String(batch[batch.length - 1]!.id);
      if (rows.length >= AUDIT_EXPORT_MAX) {
        // 剛好到上限不算截斷：再往前看一筆，真的還有才註明
        truncated = (await q('select id from app.audit_list($1, $2, 1)', [f.event, before])).length > 0;
        break;
      }
    }
    await q("select app.audit_write('audit.export', $1, $2)", [f.event, JSON.stringify({ rows: rows.length, truncated })]);
    return { rows, truncated };
  });
  if (result instanceof Response) return result;
  const lines: unknown[][] = result.rows.map((r) => [
    taipeiDateTime(new Date(r.created_at)),
    auditActionLabel(r.action),
    actorOf(r),
    who(r.target_user_id, r.target_email) ?? '',
    r.event_id ?? '',
    auditDetailText(r.detail),
  ]);
  if (result.truncated) lines.push([`只匯出最新 ${AUDIT_EXPORT_MAX} 筆，更早的紀錄沒有包含在這個檔案。`]);
  const csv = toCsv(['時間（台北）', '動作', '操作人', '對象', '活動編號', '細節'], lines);
  return new Response(csv, {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="audit-log.csv"',
      'cache-control': 'no-store',
    },
  });
});

// 下單與匯款開通（AC-PLT-04、AC-PLT-05、AC-PLT-14）------------------------------
// 金額由資料庫依價格表計算（app.order_price，和 core 的 quote 同一套規則）；畫面上的試算只是預覽。
type OrderRow = {
  id: string; tier: string; people: number; addons: string[]; base_price: number; discount: string | null; session_fee: number;
  addon_total: number; total: number; status: string; transfer_last5: string | null; reported_at: string | null;
  created_at: string; confirmed_at: string | null; cancelled_at: string | null;
};
const orderJson = (o: OrderRow) => ({
  id: o.id, tier: o.tier, people: o.people, addons: o.addons, base: o.base_price, discount: o.discount, sessionFee: o.session_fee,
  addonTotal: o.addon_total, total: o.total, status: o.status, last5: o.transfer_last5, reportedAt: o.reported_at,
  createdAt: o.created_at, confirmedAt: o.confirmed_at, cancelledAt: o.cancelled_at,
});
type TierRow = { key: string; max_people: number; price: number; open: boolean };
/** 客製洽談的級距不給價格；member 是已登入的主辦，談好、開放之後才看得到。 */
const tierJson = (t: TierRow, member: boolean) => ({ key: t.key, max: t.max_people, price: isListed({ max: t.max_people }) || (member && t.open) ? t.price : null, open: t.open, label: tierOf(t.key)?.label ?? t.key });

/** 官網與下單頁：價格表與開放的級距（不用登入）。 */
app.get('/api/pricing', async (c) => {
  const tiers = await queryOnce<TierRow>(c.env, 'select * from app.price_tiers_public()', []);
  return noStore(c.json({ tiers: tiers.map((t) => tierJson(t, false)), addons: ADDONS, earlyBirdEnd: new Date(EARLY_BIRD_END).toISOString(), selfOrderMax: SELF_ORDER_MAX }));
});

orgScoped.get('/events/:id/order', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const result = await withTx(c.env, dbCtx(c), async (q) => {
    const [ev] = await q<{ status: string; trial: boolean; event_date: string; rehearsal_of: string | null; attendee_limit: number | null; usable_until: string | null }>(
      `select status, activated_at is null as trial, event_date::text as event_date, rehearsal_of, attendee_limit,
              usable_until
       from events where id = $1`, [id]);
    if (!ev) return null;
    const [usage] = await q<{ roster: number }>('select roster from app.roster_usage($1)', [id]);
    const [org] = await q<{ discount: OrgDiscount }>('select discount from orgs where id = $1', [c.get('org').id]);
    const tiers = await q<TierRow>('select * from app.price_tiers_public()');
    const orders = await q<OrderRow>('select * from orders where event_id = $1 order by created_at desc limit 20', [id]);
    return { ev, roster: usage?.roster ?? 0, discount: org?.discount ?? 'none', tiers, orders };
  });
  if (!result) return err(NO_EVENT, 404);
  return noStore(c.json({
    trial: result.ev.trial, status: result.ev.status, rehearsal: result.ev.rehearsal_of !== null,
    limit: result.ev.attendee_limit, usableUntil: result.ev.usable_until,
    roster: result.roster, orgDiscount: result.discount,
    tiers: result.tiers.map((t) => tierJson(t, true)), addons: ADDONS, earlyBirdEnd: new Date(EARLY_BIRD_END).toISOString(),
    orders: result.orders.map(orderJson), transfer: TRANSFER_INFO,
  }));
});

orgScoped.post('/events/:id/order', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const body = await jsonBody(c, 1024);
  if (!tierOf(body.tier)) return err(RULE_ERRORS.bad_tier![0], 400, 'bad_tier');
  const addons = body.addons ?? [];
  if (!Array.isArray(addons) || addons.length > ADDONS.length || !addons.every(isAddon) || new Set(addons).size !== addons.length) {
    return err(RULE_ERRORS.bad_addon![0], 400, 'bad_addon');
  }
  const order = await withTx(c.env, dbCtx(c), async (q) => {
    const [row] = await q<{ id: string }>('select app.order_create($1, $2, $3) as id', [id, body.tier, addons]);
    const made = (await q<OrderRow>('select * from orders where id = $1', [row!.id]))[0]!;
    // 主辦看到的合計要和這裡算的一樣才成立（調價、剛過早鳥截止、還開著舊的頁面）；不一樣就整筆退回
    if (made.total !== body.expected) throw new Error('fafa:price_changed');
    return made;
  }).catch((e: unknown) => {
    if ((e as { code?: string })?.code === '23505') return err(RULE_ERRORS.order_open![0], 409, 'order_open');
    throw e;
  });
  if (order instanceof Response) return order;
  return c.json({ order: orderJson(order) }, 201);
});

orgScoped.post('/events/:id/order/:order/report', async (c) => {
  const id = c.req.param('id');
  const orderId = c.req.param('order');
  if (!UUID.test(id) || !UUID.test(orderId)) return err(RULE_ERRORS.order_not_found![0], 404, 'order_not_found');
  const body = await jsonBody(c, 1024);
  const last5 = typeof body.last5 === 'string' ? body.last5.normalize('NFKC').trim() : '';
  if (!/^[0-9]{5}$/.test(last5)) return err(RULE_ERRORS.bad_last5![0], 400, 'bad_last5');
  const found = await withTx(c.env, dbCtx(c), async (q) => {
    if ((await q('select 1 from orders where id = $1 and event_id = $2', [orderId, id])).length === 0) return false;
    await q('select app.order_report($1, $2)', [orderId, last5]);
    return true;
  });
  if (!found) return err(RULE_ERRORS.order_not_found![0], 404, 'order_not_found');
  return c.json({ ok: true });
});

orgScoped.post('/events/:id/order/:order/cancel', async (c) => {
  const id = c.req.param('id');
  const orderId = c.req.param('order');
  if (!UUID.test(id) || !UUID.test(orderId)) return err(RULE_ERRORS.order_not_found![0], 404, 'order_not_found');
  const found = await withTx(c.env, dbCtx(c), async (q) => {
    if ((await q('select 1 from orders where id = $1 and event_id = $2', [orderId, id])).length === 0) return false;
    await q('select app.order_cancel($1)', [orderId]);
    return true;
  });
  if (!found) return err(RULE_ERRORS.order_not_found![0], 404, 'order_not_found');
  return c.json({ ok: true });
});

// 資料保存與刪除、支援模式（AC-PLT-06、AC-PLT-07）-------------------------------------------
/**
 * 清掉活動的房間物件暫存（名單、抽獎畫面上的姓名、問答進度）。資料庫刪除時已經把要清的房間記在 room_wipes；
 * 清成功的在這裡標記完成，沒清成功的（逾時、沒回應）留著讓每小時的排程再試。一次最多同時清 10 間。
 * 回傳是不是全部都清到了。
 */
async function wipeRooms(env: Env, list: { id: string; shards: number }[]): Promise<boolean> {
  const done: string[] = [];
  for (let i = 0; i < list.length; i += 10) {
    const batch = list.slice(i, i + 10);
    const results = await Promise.allSettled(batch.map((r) => {
      const stub = env.EVENT_ROOM.get(env.EVENT_ROOM.idFromName(r.id), { locationHint: 'apac' });
      return Promise.race([stub.wipe(r.id, r.shards) as Promise<boolean>,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('房間沒有回應')), 8000))]);
    }));
    batch.forEach((r, k) => { const x = results[k]!; if (x.status === 'fulfilled' && x.value === true) done.push(r.id); });
  }
  for (const r of list) assetCache.purge(`${r.id}/`);
  if (done.length > 0) await queryOnce(env, 'select app.room_wipes_done($1::uuid[])', [done]).catch(() => undefined);
  return done.length === list.length;
}
export { wipeRooms };

// 資料庫剛還原時，有的活動會延後刪除（purge_hold_until，平常是空的）：畫面上的日期跟著延後
orgScoped.get('/events/:id/data', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const row = await withTx(c.env, dbCtx(c), async (q) => {
    const [ev] = await q<{ name: string; trial: boolean; purge_at: string; winners_at: string; trial_at: string | null; purged_at: string | null; winners_purged_at: string | null; rehearsal_of: string | null; locked: boolean }>(
      `select name, activated_at is null as trial, greatest(app.purge_due(event_date), purge_hold_until) as purge_at,
              greatest(app.winners_due(event_date), purge_hold_until) as winners_at,
              app.trial_delete_at(id) as trial_at, purged_at, winners_purged_at, rehearsal_of,
              exists (select 1 from orders o where o.event_id = events.id and o.status in ('reported', 'paid')) as locked
       from events where id = $1`, [id]);
    if (!ev) return null;
    const [g] = await q<{ until: string }>('select expires_at as until from support_grants where event_id = $1 and closed_at is null and expires_at > now() order by opened_at desc limit 1', [id]);
    return { ev, support: g?.until ?? null };
  });
  if (!row || row.ev.rehearsal_of) return err(NO_EVENT, 404);
  const { ev } = row;
  return c.json({
    purgeAt: ev.purge_at, winnersPurgeAt: ev.winners_at, trialDeleteAt: ev.trial_at,
    purgedAt: ev.purged_at, winnersPurgedAt: ev.winners_purged_at,
    // 刪掉會怎樣：試用、沒有回報匯款的整場刪；其餘只清個資
    deleteWhole: ev.trial && !ev.locked,
    canDelete: c.get('org').role === 'owner',
    // 開啟支援模式只限擁有者；關閉任何成員都可以
    canSupport: c.get('org').role === 'owner',
    supportUntil: row.support,
  });
});

orgScoped.post('/events/:id/delete', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  if (c.get('org').role !== 'owner') return err(RULE_ERRORS.not_owner![0], 403, 'not_owner');
  const body = await jsonBody(c, 4096);
  const name = typeof body.confirmName === 'string' ? body.confirmName : null;
  // 主辦在畫面上看到、同意的範圍（整場刪除或只清個資）；和伺服器現在的判斷不同就不刪
  if (typeof body.whole !== 'boolean') return err('請重新看一次會刪什麼再確認。', 400, 'scope_changed');
  const [row] = await withTx(c.env, dbCtx(c), (q) =>
    q<{ v: { deleted: boolean; wipe: { id: string; shards: number }[] } }>('select app.event_delete($1, $2, $3) as v', [id, name, body.whole]));
  const cleared = await wipeRooms(c.env, row!.v.wipe ?? []).catch(() => false);
  return c.json({ ok: true, deleted: row!.v.deleted, cleared });
});

orgScoped.post('/events/:id/support', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const body = await jsonBody(c, 1024);
  const hours = body.hours === undefined ? 24 : body.hours;
  if (typeof hours !== 'number' || !Number.isInteger(hours) || hours < 1 || hours > 72) return err('支援模式的時間要是 1 到 72 小時，請重新選擇。', 400, 'bad_option');
  const [row] = await withTx(c.env, dbCtx(c), (q) => q<{ until: string }>('select app.support_open($1, $2) as until', [id, hours]));
  return c.json({ ok: true, until: row!.until });
});

orgScoped.delete('/events/:id/support', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  await withTx(c.env, dbCtx(c), (q) => q('select app.support_close($1)', [id]));
  return c.json({ ok: true });
});

const DELETION_KINDS: Record<string, string> = {
  event_data: '活動日後 90 天，自動刪除名單等個資',
  winners: '中獎清冊保存期滿，自動刪除得獎者姓名',
  trial: '試用 30 天沒有開通，自動刪除整場活動',
  host_purge: '主辦提早刪除個資與中獎清冊',
  host_delete: '主辦刪除整場活動',
};
const DELETION_COUNT_LABELS: Record<string, string> = {
  attendees: '參加者', checkins: '報到紀錄', answers: '問答作答', imports: '匯入快照', offline_records: '離線紀錄內容',
  rehearsals: '彩排分身', winners: '得獎者姓名',
};

const DELETION_EXPORT_MAX = 50_000;
orgScoped.get('/deletions/export', async (c) => {
  if (c.get('org').role !== 'owner') return err(RULE_ERRORS.not_owner![0], 403, 'not_owner');
  const rows = await withTx(c.env, dbCtx(c), async (q) => {
    const list = await q<{ created_at: string; kind: string; event_id: string | null; event_name: string | null; counts: Record<string, number>; actor_user_id: string | null; actor_email: string | null }>(
      'select * from app.deletion_list($1)', [DELETION_EXPORT_MAX + 1]);
    await q("select app.audit_write('deletions.export', null, $1)", [JSON.stringify({ rows: Math.min(list.length, DELETION_EXPORT_MAX), truncated: list.length > DELETION_EXPORT_MAX })]);
    return list;
  });
  const lines: unknown[][] = rows.slice(0, DELETION_EXPORT_MAX).map((r) => [
    taipeiDateTime(new Date(r.created_at)),
    DELETION_KINDS[r.kind] ?? r.kind,
    r.event_name ?? '',
    r.event_id ?? '',
    Object.entries(r.counts).map(([k, v]) => `${DELETION_COUNT_LABELS[k] ?? k} ${v}`).join('、'),
    who(r.actor_user_id, r.actor_email) ?? '排程',
  ]);
  if (rows.length > DELETION_EXPORT_MAX) lines.push([`只匯出最新 ${DELETION_EXPORT_MAX} 筆，更早的紀錄請聯絡平台。`]);
  const csv = toCsv(['時間（台北）', '種類', '活動名稱', '活動編號', '刪除的筆數', '由誰'], lines);
  return new Response(csv, {
    headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="deletion-log.csv"', 'cache-control': 'no-store' },
  });
});

// 平台後台（AC-PLT-12、AC-PLT-14）：只有 platform_admins 裡的人。清單不含參加者個資，只有人數。----------
// 先確認是平台管理員再看內容：不是的人不論送什麼都是 403，不會因為格式錯誤先回 400
auth.use('/platform/*', async (c, next) => {
  const [row] = await withTx(c.env, { userId: c.get('user').id }, (q) => q<{ v: boolean }>('select app.is_platform_admin() as v'));
  if (row?.v !== true) return err(RULE_ERRORS.not_platform_admin![0], 403, 'not_platform_admin');
  await next();
});

const platformTx = <T>(c: Context<{ Bindings: Env; Variables: Vars }>, fn: (q: Query) => Promise<T>) =>
  withTx(c.env, { userId: c.get('user').id }, async (q) => {
    await q('select app.platform_check()');
    return fn(q);
  });

auth.get('/platform/overview', async (c) => {
  const data = await platformTx(c, async (q) => ({
    orgs: await q('select * from app.platform_orgs()'),
    events: await q('select id, org_id, org_name, name, event_date::text as event_date, status, trial, attendee_limit, roster, walk_ins, activated_at, usable_until, support_until, purged from app.platform_events()'),
    orders: await q('select *, event_date::text as event_date from app.platform_orders()'),
    tiers: await q('select key, max_people, price, open, report, rehearsal_date::text as rehearsal_date, changed_at from app.platform_tiers()'),
    site: (await q('select style, changed_at from app.platform_site()'))[0],
  }));
  return noStore(c.json(data));
});

auth.post('/platform/orgs/:id/discount', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(RULE_ERRORS.org_not_found![0], 404, 'org_not_found');
  const body = await jsonBody(c, 1024);
  if (typeof body.discount !== 'string' || !Object.hasOwn(ORG_DISCOUNTS, body.discount)) return err(RULE_ERRORS.bad_discount![0], 400, 'bad_discount');
  await platformTx(c, (q) => q('select app.platform_set_discount($1, $2)', [id, body.discount]));
  return c.json({ ok: true });
});

auth.post('/platform/orders/:id/confirm', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(RULE_ERRORS.order_not_found![0], 404, 'order_not_found');
  // 對帳時畫面上看到的末五碼：伺服器核對，主辦剛好更正過就擋下（不能只憑訂單編號開通）
  const body = await c.req.json<{ last5?: unknown }>().catch(() => ({} as { last5?: unknown }));
  const last5 = typeof body.last5 === 'string' ? body.last5 : null;
  await platformTx(c, (q) => q('select app.platform_confirm($1, $2)', [id, last5]));
  return c.json({ ok: true });
});

auth.post('/platform/orders/:id/cancel', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(RULE_ERRORS.order_not_found![0], 404, 'order_not_found');
  await platformTx(c, (q) => q('select app.platform_cancel($1)', [id]));
  return c.json({ ok: true });
});

auth.post('/platform/tiers/:key', async (c) => {
  const key = c.req.param('key');
  if (!tierOf(key)) return err(RULE_ERRORS.bad_tier![0], 400, 'bad_tier');
  const body = await jsonBody(c, 2048);
  if (typeof body.open !== 'boolean') return err('請選擇這個級距要開放還是停售。', 400, 'bad_option');
  const open = body.open;
  const report = typeof body.report === 'string' ? body.report.trim() : '';
  const rehearsal = typeof body.rehearsalDate === 'string' ? body.rehearsalDate : '';
  if (open && (!report || report.length > 300 || !isRealDate(rehearsal))) return err(RULE_ERRORS.tier_evidence![0], 400, 'tier_evidence');
  await platformTx(c, (q) => q('select app.platform_tier_set($1, $2, $3, $4)', [key, open, open ? report : null, open ? rehearsal : null]));
  return c.json({ ok: true });
});

// 官網的風格：內容一樣，換外觀。官網最多晚 10 秒跟上（site/cache.ts）
auth.post('/platform/site-style', async (c) => {
  const { style } = await jsonBody(c, 1024);
  if (!isSiteStyle(style)) return err(RULE_ERRORS.bad_site_style![0], 400, 'bad_site_style');
  await platformTx(c, (q) => q('select app.platform_site_style_set($1)', [style]));
  return c.json({ ok: true });
});

// 今日活動（AC-OPS-04）：今天的、開放報到的、進行中的活動，連線人數（問房間物件）與近 24 小時的錯誤數；最近的錯誤
// 線上洽詢：結案和刪除都馬上清掉個資（資料庫函式做），每次處理都記在平台紀錄
auth.get('/platform/inquiries', async (c) => {
  const rows = await platformTx(c, (q) => q<{ fresh: number }>('select id, created_at, status, name, company, email, phone, people, event_date::text as event_date, message, notified, fresh from app.platform_inquiries()'));
  return noStore(c.json({ inquiries: rows.map(({ fresh: _, ...r }) => r), fresh: rows[0]?.fresh ?? 0 }));
});

auth.post('/platform/inquiries/:id', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(RULE_ERRORS.inquiry_not_found![0], 404, 'inquiry_not_found');
  const { status } = await jsonBody(c, 1024);
  if (typeof status !== 'string' || !['new', 'contacted', 'closed', 'deleted'].includes(status)) return err(RULE_ERRORS.bad_option![0], 400, 'bad_option');
  await platformTx(c, (q) => q('select app.platform_inquiry_set($1, $2)', [id, status]));
  return c.json({ ok: true });
});

auth.get('/platform/today', async (c) => {
  const data = await platformTx(c, async (q) => ({
    events: await q<{ id: string; org_name: string; name: string; event_date: string; starts_at: string | null; status: string; trial: boolean; shard_count: number; errors_24h: number; last_error_at: string | null; total: number }>(
      'select *, event_date::text as event_date from app.platform_today()'),
    errors: await q<{ at: string; source: string; path: string; name: string; code: string | null; message: string; count: number; event_id: string | null; event_name: string | null }>(
      'select * from app.platform_errors(50)'),
  }));
  // 全部一起問，整個請求共用 5 秒的期限：時間到還沒回的房間顯示「沒回應」，不讓一間卡住整頁
  const live: Record<string, { hosts: number; attendees: number; missing: number } | null> = {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => { timer = setTimeout(resolve, 5000); });
  await Promise.race([
    Promise.allSettled(data.events.map(async (e) => {
      const stub = c.env.EVENT_ROOM.get(c.env.EVENT_ROOM.idFromName(e.id), { locationHint: 'apac' });
      live[e.id] = await (stub.stats(e.id, e.shard_count) as Promise<{ hosts: number; attendees: number; missing: number }>);
    })),
    deadline,
  ]);
  clearTimeout(timer);
  const total = data.events[0]?.total ?? 0;
  return c.json({ events: data.events.map(({ total: _t, ...e }) => ({ ...e, connections: live[e.id] ?? null })), total, errors: data.errors }, 200, { 'cache-control': 'no-store' });
});

// 系統通知：有沒有設定、最近一次送出的結果。網址只能由部署設定，這裡不收也不回
/** 新洽詢的通知信有沒有設定（設定只存在前台，所以放在 /platform/alerts 底下）。只說有沒有，不說寄到哪裡 */
auth.get('/platform/alerts/inquiry-mail', (c) => {
  const setup = mailSetup(c.env.INQUIRY_MAIL);
  return noStore(c.json({ setup: typeof setup === 'string' ? setup : 'ready' }));
});

auth.get('/platform/alerts', async (c) => c.json(await alertsView(c.env), 200, { 'cache-control': 'no-store' }));

auth.post('/platform/alerts/test', async (c) => {
  const r = await sendTest(c.env);
  if (r.sent) return c.json({ result: r.result });
  if (r.why === 'limited') return Response.json({ error: '測試通知送得太頻繁了，請過 10 分鐘再試。', code: 'rate_limited' }, { status: 429 });
  if (r.why === 'busy') return Response.json({ error: '測試通知等太久沒有結果，不確定有沒有送出。請過一分鐘重新整理，看「最近一次送出」。', code: 'alerts_busy' }, { status: 503 });
  return r.why === 'bad' ? err('通知的網址格式不對，測試送不出去。請檢查部署設定裡的網址。', 409, 'alerts_bad') : err('還沒設定通知，沒有地方可以送。請先在部署設定加上通知的網址。', 409, 'alerts_off');
});

// 支援模式期間讀名單與中獎資料（AC-PLT-07）：每次都記在組織的操作紀錄
auth.get('/platform/events/:id/support', async (c) => {
  const id = c.req.param('id');
  if (!UUID.test(id)) return err(NO_EVENT, 404);
  const [row] = await platformTx(c, (q) => q<{ v: unknown }>('select app.support_view($1) as v', [id]));
  return c.json(row!.v as object, 200, { 'cache-control': 'no-store' });
});

auth.route('/', orgScoped);
app.route('/api', auth);

// ---------------------------------------------------------------- 即時連線
app.get('/ws/r/:eventId', async (c) => {
  const eventId = c.req.param('eventId');
  if (!UUID.test(eventId)) return err(NO_EVENT, 404);
  if (c.req.header('upgrade') !== 'websocket') return new Response('需要 WebSocket', { status: 426 });
  const stub = c.env.EVENT_ROOM.get(c.env.EVENT_ROOM.idFromName(eventId), { locationHint: 'apac' });
  const headers = new Headers(c.req.raw.headers);
  headers.set('x-event-id', eventId);
  return stub.fetch(new Request(c.req.raw, { headers }));
});

/** 參加者手機連到自己的分片房間。分片編號由換憑證的回應告知；身分在 hello 驗證。 */
app.get('/ws/a/:eventId/:shard', async (c) => {
  const eventId = c.req.param('eventId');
  const shard = Number(c.req.param('shard'));
  if (!UUID.test(eventId) || !Number.isInteger(shard) || shard < 0 || shard >= MAX_SHARDS) return err(NO_EVENT, 404);
  if (c.req.header('upgrade') !== 'websocket') return new Response('需要 WebSocket', { status: 426 });
  const stub = c.env.ROOM_SHARD.get(c.env.ROOM_SHARD.idFromName(`${eventId}:${shard}`), { locationHint: 'apac' });
  const headers = new Headers(c.req.raw.headers);
  headers.set('x-event-id', eventId);
  headers.set('x-shard', String(shard));
  return stub.fetch(new Request(c.req.raw, { headers }));
});

// ---------------------------------------------------------------- 官網（T20）
const siteStates = siteCache();
const siteState = (env: Env) => siteStates(async () => {
  const rows = await queryOnce<{ key: string; open: boolean; style: string }>(env, 'select t.key, t.open, app.site_style() as style from app.price_tiers_public() t', []);
  const style = rows[0]?.style;
  return { open: new Set(rows.filter((r) => r.open).flatMap((r) => tierOf(r.key)?.key ?? [])), style: isSiteStyle(style) ? style : DEFAULT_SITE_STYLE };
});
const SITE_CACHE = { 'cache-control': 'no-cache' };
type Ctx = Context<{ Bindings: Env; Variables: Vars }>;
const NO_INDEX = { 'x-robots-tag': 'noindex' };
const siteOf = (c: Ctx) => siteAt(c.req.url, c.env.SITE_ORIGIN);
/** 平台後台的「預覽」：網址帶 ?style= 只換這一次看到的外觀，內容一樣，不影響其他人 */
const sitePage = async (c: Ctx, make: (site: Site, open: ReadonlySet<TierKey>) => Html | Promise<Html>) => {
  const asked = c.req.query('style');
  const state = await siteState(c.env);
  const site = { ...siteOf(c), style: isSiteStyle(asked) ? asked : state.style };
  return c.html(await make(site, state.open), 200, { ...SITE_CACHE, ...(indexable(site, asked) ? {} : NO_INDEX) });
};
app.get('/', (c) => sitePage(c, (site, open) => homePage({ open, now: Date.now(), site })));
app.get('/guide', (c) => sitePage(c, guidePage));
for (const a of ARTICLES) app.get(a.path, (c) => sitePage(c, (site) => articlePage(a, site)));
app.get(CONTACT.href, async (c) => {
  // 每次打開都是一張新的表單，不能留在瀏覽器或中間的快取
  const people = /^[1-9]\d{0,4}$/.exec(c.req.query('people') ?? '')?.[0];
  const ticket = await newTicket(c.env.ROOM_SECRET, Date.now());
  return noStore(await sitePage(c, (site) => contactPage(site, c.req.query('sent') === '1' ? { sent: true } : { ticket, today: taipeiDay(0), ...(people ? { draft: { people } } : {}) })));
});
app.post(CONTACT.href, async (c) => {
  const now = Date.now();
  const form = new URLSearchParams(new TextDecoder().decode(await readCapped(c, 32 * 1024, '送出的資料太大了。')));
  const draft: Draft = Object.fromEntries(['name', 'company', 'email', 'phone', 'people', 'date', 'message', 'agree'].map((k) => [k, (form.get(k) ?? '').slice(0, 4000)]));
  const ticket = await readTicket(c.env.ROOM_SECRET, form.get('ticket') ?? '', now);
  const { value, errors } = readInquiry(draft, taipeiDay(0));
  // 沒送成的都回同一張表單，填過的照樣在。票還能用就用同一張：按第二次時還是同一筆
  const again = async (status: 400 | 409 | 429 | 503, state: ContactState) => {
    const { style } = await siteState(c.env);
    const next = status !== 409 && (ticket.state === 'ok' || ticket.state === 'wait') ? form.get('ticket')! : await (ticket.state === 'bad' ? newTicket(c.env.ROOM_SECRET, now)
        // 請他再按一次的：本來那張已經等夠久了，馬上按也要送得出去
        : newTicket(c.env.ROOM_SECRET, now - FASTEST_MS, status === 409 ? undefined : ticket.id));
    return noStore(await c.html(contactPage({ ...siteOf(c), index: false, style }, { ticket: next, draft, today: taipeiDay(0), ...state }), status, NO_INDEX));
  };
  if (!value) return again(400, { errors });
  // 看不見的那一格有填，多半是機器人。真人的瀏覽器自動填到時，那一格會清空，再按一次就好
  if (ticket.state !== 'ok' || form.get('more')) return again(400, { notice: '還沒送出，請再按一次「送出」。' });
  const ip = sourceOf(c.req.header('cf-connecting-ip') ?? 'unknown');
  if (c.env.PAIR_LIMITER && !(await c.env.PAIR_LIMITER.limit({ key: `inquiry:${ip}` }).then((r) => r.success, () => true))) return again(429, { notice: '按得太快了，還沒送出。請等一分鐘再按一次。' });
  try {
    const [saved] = await queryOnce<{ ok: boolean }>(c.env, 'select app.inquiry_add($1, $2, $3, $4, $5, $6, $7::date, $8, $9) as ok',
      [ticket.id, value.name, value.company, value.email, value.phone, value.people, value.date, value.message, await sourceKey(c.env.ROOM_SECRET, ip)]);
    // 送過之後按上一頁改內容再送：不能說「收到了」卻丟掉改過的。換一張新的，再按一次就是另一筆
    if (!saved?.ok) return again(409, { notice: '這張表單之前已經送出，我們有收到。要補送現在這份內容，請再按一次「送出」。' });
  } catch (e) {
    if (/^fafa:inquiry_busy$/.test((e as Error).message)) return again(429, { notice: RULE_ERRORS.inquiry_busy![0] });
    await recordError(c.env, 'api', CONTACT.href, e);
    return again(503, { notice: '系統忙碌，還沒送出。填的內容都還在，請過幾分鐘再按一次「送出」。' });
  }
  return noStore(c.redirect(`${CONTACT.href}?sent=1`, 303));
});
app.get('/terms', (c) => sitePage(c, termsPage));
app.get('/privacy', (c) => sitePage(c, privacyPage));
app.get('/data-processing', (c) => sitePage(c, dataProcessingPage));
// 結尾多一個斜線的是同一頁
for (const p of SITE_PATHS) if (p !== '/') app.get(`${p}/`, (c) => c.redirect(p, 301));
app.get('/robots.txt', (c) => c.text(robotsTxt(siteOf(c)), 200, SITE_CACHE));
app.get('/sitemap.xml', (c, next) => {
  const site = siteOf(c);
  return site.index ? c.body(sitemapXml(site), 200, { ...SITE_CACHE, 'content-type': 'application/xml; charset=utf-8' }) : next();
});

// ---------------------------------------------------------------- 靜態檔
// 檔案在的（程式檔、字型、圖片，還有三個前端的網頁）不會走到這裡：直接由離使用者最近的主機給（page-files.ts）。這裡處理剩下的
const SPA_ROOTS = ['/app', '/live', '/a'];
const unlisted = (res: Response) => { const out = new Response(res.body, res); out.headers.set('x-robots-tag', 'noindex'); return out; };

app.all('*', async (c) => {
  // 沒有這個 API：在這裡就回答，不去找靜態檔（靠近資料庫的那一份沒有靜態檔）
  if (c.req.path.startsWith('/api/')) return noStore(err('找不到這個功能。請重新整理頁面再試一次。', 404));
  let res = await c.env.ASSETS.fetch(c.req.raw);
  // 「找不到」不准留著：剛換版的幾秒內問到還沒換好的主機，留著的話之後一直都是找不到
  if (res.status === 404) { res = new Response(res.body, res); res.headers.set('cache-control', 'no-store'); }
  const path = new URL(c.req.url).pathname;
  const root = SPA_ROOTS.find((r) => path === r || path.startsWith(`${r}/`));
  // 後台、控台、賓客的頁面都不給搜尋引擎收錄
  if (res.status !== 404) return root ? unlisted(res) : res;
  if (!root) {
    // 人打開的給看得懂的頁面；程式要的（圖片、API）維持原本的 404
    if (!c.req.header('accept')?.includes('text/html') || path.startsWith('/api/')) return res;
    return c.html(notFoundPage((await siteState(c.env)).style), 404, { ...SITE_CACHE, ...NO_INDEX });
  }
  // 剛換版的幾秒內，新網頁可能問到還沒換好的主機：程式檔少了就老實回 404，不要拿網頁頂替（會被當成程式的內容留著）
  if (/\/assets\//.test(path)) return res;
  // 要資料夾本身（/live/）而不是 /live/index.html：後者會被靜態檔服務轉址，網址就變了。
  const res2 = await c.env.ASSETS.fetch(new Request(new URL(`${root}/`, c.req.url), { headers: c.req.raw.headers }));
  return unlisted(res2);
});

