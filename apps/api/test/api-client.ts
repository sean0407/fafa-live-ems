import { clock } from '../src/clock.js';
import { app } from '../src/app.js';
import type { Env } from '../src/env.js';
import { queryOnce } from '../src/db.js';
import { AlertDesk } from '../src/alert-desk.js';
import type { AlertState } from '../src/alert-rules.js';
import { decideStart, type DbGame, type StartRequest } from '../src/quiz-room.js';
import type { RoomDevice } from '../src/watch.js';
import { local, type TestUser, asAdmin } from './local-db';

// 測試用：直接載入 Worker 的 API 程式，接本機的 Supabase Auth 與資料庫；房間物件與次數限制器用假的。

/** 房間物件的假替身收到的「切斷這個人」通知。 */
/** 通知房間「開放報到了」的紀錄 */
export const openedRooms: string[] = [];
/** 通知房間「遮名改了」的紀錄 */
export const masks: { eventId: string; mask: boolean }[] = [];
export const revoked: { eventId: string; userId: string }[] = [];
/** 房間物件的假替身收到的「報到人數變了」通知。 */
export const notified: { eventId: string; who?: string }[] = [];
/** 房間物件的假替身收到的「舞台上的抽獎換成這一份」；fails 設成 true 可以模擬房間沒有回應。 */
export const staged: { eventId: string; view: unknown; base?: number; only?: string; showing?: string }[] = [];
/** 房間物件的假替身收到的「這幾位的得獎狀態變了」。 */
export const prized: { eventId: string; who: string[] }[] = [];
/** showing：每場活動的舞台停在哪一輪抽獎（沒設就是沒有停在抽獎） */
/** 分片房間的替身：記下誰收到「個人碼重新產生了」 */
export const shards: { down: boolean; resets: { shard: string; floor: number }[] } = { down: false, resets: [] };
export const stage = { fails: false, refuses: false, showing: {} as Record<string, string> };
/** 房間物件的假替身收到的問答：開始的場次、控台的指令。quizRoom 可以設定房間的回應。 */
export const quizzes: {
  started: { eventId: string; request: string; game: { id: string; name: string; questions: unknown[]; mode: string; teams: string[] | null; top: number } }[];
  commands: { eventId: string; game: string; cmd: string; step: number }[];
  teamCommands: { eventId: string; game: string; command: unknown; step: number }[];
  shows: { eventId: string; game: string; by: string | null }[];
  edits: { eventId: string; game: string; fixed?: number; rest?: unknown; user?: string; epoch?: number; rev?: string }[];
} = { started: [], commands: [], teamCommands: [], shows: [], edits: [] };
/** active：假房間裡有一場別的問答在跑。 */
export const quizRoom = { active: false, down: false, reply: { ok: true, view: { step: 2 } } as unknown };
/** 次數限制器的假替身：測試可以切換放行與否，並看它收到哪些 key。 */
export const limiter = { allows: true, keys: [] as string[] };
/** 測試用的控台裝置編號：憑證帶著它，活動用 holdControl 設成由它主控。 */
export const TEST_DEVICE = 'test-device-0000000001';
/**
 * 讓這場活動由測試裝置主控，世代編號不動（既有的測試都帶 epoch 0）。
 * 真正的開場與接手流程（世代編號加一）在 control.test.ts 測。
 */
export const holdControl = (eventId: string, device = TEST_DEVICE) =>
  asAdmin((c) => c.query("update events set control_device_hash = encode(extensions.digest($2, 'sha256'), 'hex') where id = $1", [eventId, device]));
/** 房間物件的假替身收到的主控通知。room.down 設成 true 時房間沒有回應。 */
export const controls: { eventId: string; epoch: number; key: string }[] = [];
/** wipeOk：房間清除時是不是每個分片都清到了 */
export const room = { down: false, wipeOk: true, hang: false };
/** 房間說現在連著哪些控台與舞台（活動編號 → 清單） */
export const roomDevices = new Map<string, RoomDevice[]>();
/** 房間收到的「整場清掉」通知（結束彩排） */
export const wiped: { eventId: string; shards: number }[] = [];
/** 房間收到的「換了一輪，清空」通知（退回並清除、復原） */
/** 結束、重新打開時通知過房間的活動 */
export const phases: string[] = [];
export const resets: { eventId: string; shards: number; round: number }[] = [];
/** 房間收到的「切換離線／回到線上」通知 */
export const offlineSets: { eventId: string; offline: unknown }[] = [];
/** 房間收到的「全螢幕圖片的清單變了」通知；gone 是剛刪掉的那一張 */
export const imaged: { eventId: string; gone?: string }[] = [];
/** 房間收到的「照片牆變了」通知 */
export const photoed: string[] = [];
/** 房間收到的「解除舞台配對」通知 */
export const unpaired: { eventId: string; pairing: string }[] = [];

/** 系統通知：webhook 沒填就是沒設定；down 模擬 AlertBox 連不上；state 是它記著的狀態。真的用 AlertDesk 的規則跑。 */
export const alerts = { webhook: undefined as string | undefined, down: false, state: undefined as AlertState | undefined, now: () => Date.now() };
const desk = () => new AlertDesk(
  { get: async () => structuredClone(alerts.state), put: async (s) => { alerts.state = structuredClone(s); } },
  { webhook: alerts.webhook, deployEnv: 'staging' }, () => alerts.now());

// 測試的活動日期寫死在 2027-01-22、2028-01-20 等：API 的「今天」最晚停在 2026-12-31，日子過了測試也不會壞
clock.now = () => Math.min(Date.now(), Date.parse('2026-12-31T12:00:00+08:00'));

export function env(): Env {
  const db = new URL(local.dbUrl);
  db.username = 'fafa_app';
  db.password = 'fafa_app_local_only';
  return {
    ASSETS: { fetch: async () => new Response('not found', { status: 404 }) } as unknown as Fetcher,
    EVENT_ROOM: {
      idFromName: (name: string) => name,
      get: (id: string) => ({
        revokeUser: async (userId: string) => { revoked.push({ eventId: id, userId }); return 0; },
        stats: async () => {
          if (room.down) throw new Error('房間沒有回應');
          if (room.hang) return new Promise(() => {});
          return { hosts: 1, attendees: 3, missing: 0 };
        },
        reset: async (eventId: string, shards: number, round: number) => {
          if (room.down) throw new Error('房間沒有回應');
          resets.push({ eventId, shards, round });
          return true;
        },
        wipe: async (eventId: string, shards: number) => {
          if (room.down) throw new Error('房間沒有回應');
          wiped.push({ eventId, shards });
          return room.wipeOk;
        },
        unpairStage: async (pairing: string) => {
          if (room.down) throw new Error('房間沒有回應');
          unpaired.push({ eventId: id, pairing });
          return 1;
        },
        offlineSet: async (eventId: string, offline: unknown) => {
          if (room.down) throw new Error('房間沒有回應');
          offlineSets.push({ eventId, offline });
        },
        devices: async () => {
          if (room.down) throw new Error('房間沒有回應');
          return roomDevices.get(id) ?? [];
        },
        phones: async () => {
          if (room.down) throw new Error('房間沒有回應');
          return { attendees: 12, missing: 0 };
        },
        controlSet: async (eventId: string, epoch: number, key: string) => {
          if (room.down) throw new Error('房間沒有回應');
          controls.push({ eventId, epoch, key });
        },
        phaseChanged: async (eventId: string) => { phases.push(eventId); },
        checkinOpened: async (eventId: string) => {
          if (room.down) throw new Error('房間沒有回應');
          openedRooms.push(eventId);
        },
        maskChanged: async (eventId: string, mask: boolean) => { masks.push({ eventId, mask }); },
        imagesChanged: async (eventId: string, gone?: string) => {
          if (room.down) throw new Error('房間沒有回應');
          imaged.push({ eventId, ...(gone ? { gone } : {}) });
        },
        photosChanged: async (eventId: string) => { photoed.push(eventId); },
        checkinChanged: async (eventId: string, who?: string) => { notified.push({ eventId, ...(who ? { who } : {}) }); },
        checkinChangedMany: async (eventId: string, who: string[]) => { for (const w of who) notified.push({ eventId, who: w }); },
        prizeChanged: async (eventId: string, who: string[]) => { prized.push({ eventId, who: [...who] }); },
        // 和真的房間用同一個 decideStart：有一場在跑就不動資料庫；同一個請求重送回同一場
        quizStart: async (eventId: string, req: StartRequest) => {
          if (quizRoom.down) throw new Error('房間沒有回應');
          const mine = [...quizzes.started].reverse().find((s) => s.eventId === eventId && s.request === req.request);
          const current = quizRoom.active
            ? { game: 'other', request: 'other', ended: false }
            : mine ? { game: mine.game.id, request: req.request, ended: false } : null;
          const out = await decideStart(current, req, async () => {
            const [row] = await queryOnce<{ v: DbGame }>(env(), 'select app.quiz_game_start($1, $2, $3, $4, $5, $6, $7::jsonb, $8) as v',
              [eventId, req.user, req.quiz, req.epoch, req.request, req.mode, req.teams ? JSON.stringify(req.teams) : null, req.top]);
            return row!.v;
          });
          if (out.ok && out.begin) {
            const b = out.begin;
            quizzes.started.push({ eventId, request: req.request, game: { id: b.game, name: b.name, questions: structuredClone(b.questions), mode: b.mode, teams: b.teams, top: b.top } });
          }
          return out.ok ? { ok: true, game: out.game } : out;
        },
        quizCommand: async (eventId: string, game: string, cmd: string, step: number) => {
          if (quizRoom.down) throw new Error('房間沒有回應');
          quizzes.commands.push({ eventId, game, cmd, step });
          return quizRoom.reply;
        },
        quizQuestions: async (eventId: string, game: string) => { quizzes.edits.push({ eventId, game }); return quizRoom.reply; },
        quizEdit: async (eventId: string, game: string, fixed: number, rest: unknown, user: string, epoch: number, rev: string) => { quizzes.edits.push({ eventId, game, fixed, rest: structuredClone(rest), user, epoch, rev }); return quizRoom.reply; },
        quizShow: async (eventId: string, game: string, by: string | null) => {
          if (quizRoom.down) throw new Error('房間沒有回應');
          quizzes.shows.push({ eventId, game, by });
          return quizRoom.reply;
        },
        teamCommand: async (eventId: string, game: string, command: unknown, step: number) => {
          if (quizRoom.down) throw new Error('房間沒有回應');
          quizzes.teamCommands.push({ eventId, game, command: structuredClone(command), step });
          return quizRoom.reply;
        },
        drawShowing: async (eventId: string) => stage.showing[eventId] ?? null,
        drawSet: async (eventId: string, view: unknown, base?: number, only?: string, _epoch?: number, showing?: string) => {
          if (stage.fails) throw new Error('房間沒有回應');
          if (stage.refuses) return false;
          staged.push({ eventId, view: structuredClone(view), base, ...(only === undefined ? {} : { only }), ...(showing === undefined ? {} : { showing }) });
          return true;
        },
      }),
    } as unknown as Env['EVENT_ROOM'],
    ROOM_SHARD: {
      idFromName: (name: string) => name,
      get: (name: string) => ({
        codesReset: async (floor: number) => {
          if (shards.down) throw new Error('分片沒有回應');
          shards.resets.push({ shard: name, floor });
          return 0;
        },
      }),
    } as unknown as Env['ROOM_SHARD'],
    ALERT_BOX: {
      idFromName: (name: string) => name,
      get: () => {
        if (alerts.down) throw new Error('AlertBox 沒有回應');
        return desk();
      },
    } as unknown as Env['ALERT_BOX'],
    ALERT_WEBHOOK_URL: alerts.webhook,
    HYPERDRIVE: { connectionString: db.toString() } as Hyperdrive,
    SESSION_LIMITER: { limit: async ({ key }: { key: string }) => { limiter.keys.push(key); return { success: limiter.allows }; } } as RateLimit,
    ROOM_SECRET: 'test-room-secret-test-room-secret',
    SUPABASE_URL: local.apiUrl,
    SUPABASE_PUBLISHABLE_KEY: local.publishableKey,
  };
}

export interface CallOpts { user?: TestUser; org?: string; body?: unknown; /** 直接送這些位元組（上傳圖片），不包成 JSON */ raw?: Uint8Array; /** 表單（背景圖一次送兩張） */ form?: FormData; headers?: Record<string, string> }
export async function call(method: string, path: string, opts: CallOpts = {}) {
  const headers: Record<string, string> = {};
  if (opts.user) headers.authorization = `Bearer ${opts.user.token}`;
  if (opts.org) headers['x-org-id'] = opts.org;
  const init: RequestInit = { method, headers };
  if (opts.form) {
    init.body = opts.form;
  } else if (opts.raw) {
    headers['content-type'] = 'application/octet-stream';
    headers['content-length'] = String(opts.raw.byteLength);
    init.body = opts.raw as BodyInit;
  } else if (method !== 'GET' && method !== 'HEAD') {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(opts.body ?? {});
  }
  Object.assign(headers, opts.headers);
  const res = await app.request(path, init, env());
  // 不用 res.text()：它會把開頭的 BOM 吃掉，就驗不到 CSV 開頭了
  const bytes = new Uint8Array(await res.arrayBuffer());
  const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
  let json: Record<string, unknown> = {};
  try { json = JSON.parse(text) as Record<string, unknown>; } catch { /* CSV 等 */ }
  return { status: res.status, text, json, headers: res.headers, bytes };
}

/** 直接把名單是空的活動設成已開放（正式的路不准，AC-ONE-04）：只給不需要名單的測試用 */
export const openEmpty = (id: string) => asAdmin((c) => c.query("update events set status = 'checkin_open', shard_count = app.checkin_shards(id), checkin_opened_at = now() where id = $1", [id]));
