import { DurableObject } from 'cloudflare:workers';
import { quizTakesStage } from '@fafa/core/quiz-look';
import { teamGameOf, MUSIC_START, OPEN_DELAY_MS, secureRandom, uniformInt, toOwnSongs, applyCommand, applyTeamCommand, closeFlow, flowDueAt, groupBoard, welcomeName, newFlow, newTeamFlow, podiumTiers, secretFromString, tickFlow, verifyRoomToken, TEAM_POINTS, type GroupBoard, type GroupPlayer, type QuizCommand, type RankView, type MusicState, type OwnSong, type Question, type RoomRole, type TeamCommand } from '@fafa/core';
import { PROTOCOL_VERSION, drawSeq, parseClientMessage, type CheckinFeed, type DrawView, type IntroLast, type StageIntro, type PartyView, type PhotoWall, type QuizResult, type QuizView, type Scene, type ServerMessage, type StageShown, type TeamView } from '@fafa/protocol';
import type { Env } from './env.js';
import {
  canReceive, helloOverdue, HELLO_TIMEOUT_MS, HOST_RECHECK_MS, hostsToClose, hostTokenComplete, isExpired, isRevokedToken, revokeKey,
  DRAW_KEEP_MS, DRAW_ROLES, drawExpired, drawFor, drawNeedsScene, isHolder, nextControl, nextDraw, stuckSpinning, drawOnStage, nextSweepAt, pruneRevoked, sceneOf, introOf, type IntroRow, stampDraw, seesDraw, sweepFirstPass, SWEEP_INTERVAL_MS,
  type Attachment, type RevokedUsers, type RoomControl,
} from './room-rules.js';
import { deviceOs, HOST_QUIET_MS, keepLeft, mergeDevices, roomDevice, type RoomDevice } from './watch.js';
import { withTimeout, type AnswerRow, type QuizWindow } from './shard-core.js';
import { queryOnce } from './db.js';
import { recordError } from './errors.js';
import { boardOf, clearRank, currentGame, editRest, fixedCount, questionsRev, resizeTeam, type GameQuestion, isTeamFlow, podiumOf, decideStart, quizView, RANK_PHASES, quizWindow, resultsOf, scoreAnswers, sendsResults, teamView, noteWaiting, phonesTotal, waitingFrom, type DbGame, type RoomQuiz, type RoomTeam, type Standings, type StartRequest, type QuizWaiting } from './quiz-room.js';

import { bingoJudge, bingoRest } from '@fafa/core/bingo';
import { mergeBuzz, rankSongs, type Buzz } from '@fafa/core/song';
import { applyParty, applySong, byTable, callNumber, choicesOf, closeParty, newPartyFlow, partyDone, settleRound, tickParty, type PartyCommand } from '@fafa/core/party';
import { partyDueAt, partyNextAt, partyLive, partyView, partyWindow, shakeRows, takePicks, type PartySeat, type PartyStart, type RoomParty } from './party-room.js';
import { rankTables, type ShakeRow } from '@fafa/core/shake';

const FANOUT_TIMEOUT_MS = 3_000;
/** 報到人數有變時等這麼久再向資料庫問一次：尖峰時每秒幾十筆報到，合起來只問幾次（歡迎牆 2 秒內更新，AC-CHK-06）。 */
const FEED_DELAY_MS = 250;
const FEED_TIMEOUT_MS = 3_000;
const FEED_RETRIES = 3;
const FEED_RETRY_MS = 1_000;
const PHOTO_RETRY_MS = 15_000;
/** 還沒送出的「你已報到」通知最多留這麼多則，超過就丟掉最舊的（手機重新整理也看得到）。 */
/** 一次通知最多幾位得獎者（一輪抽獎最多 300 位）。 */
const MAX_PRIZE_NOTICE = 400;
const MAX_PENDING_YOU = 5_000;
/** 收答案、寫資料庫失敗時多久再試一次；收答案最多試幾次（之後用收得到的那幾片先計分）。 */
const QUIZ_RETRY_MS = 1_000;
const COLLECT_TRIES = 5;
const QUIZ_DB_TIMEOUT_MS = 8_000;
/** 已作答人數最多多久更新一次給控台與舞台。 */
const COUNT_EVERY_MS = 500;
const QUIZ_ROLES: RoomRole[] = ['console', 'stage'];
/** 現在顯示的全螢幕圖片還在不在：多久內共用同一個結果（很多人同時重連時不必一直問） */
const IMAGE_CHECK_MS = 10_000;

const sha256Hex = async (text: string): Promise<string> =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))), (b) => b.toString(16).padStart(2, '0')).join('');

interface FeedRow { n: number; total: number; mode: string; recent: string[]; nicks?: (string | null)[] | null; guests?: { k: number; n: string | null; q: string | null; t: string | null; at: number }[]; here: string[] }

/** 房間現在是第幾輪；left 是還沒清到的分片 */
interface RoundMark { n: number; left: number[] }
/** 整場活動已刪除的標記：left 是還沒清到的分片 */
interface WipeMark { eventId: string; left: number[]; tries: number }
const WIPE_TRIES = 20;

interface RoomState {
  eventId: string;
  seq: number;
  scene: Scene;
  /** 場景是自訂圖片時是哪一張（全螢幕圖片的代號：編號-指紋） */
  image?: string;
  /** 正在播的那一頁出場，播出當時的內容（AC-ONE-09）：後來改的要再按一次才換。救場時留著，收起來回到同一版；換到別的畫面就丟掉 */
  aired?: StageIntro;
  /** 最後放過的那一頁出場（控台的「下一位」接在它後面） */
  introLast?: IntroLast;
  /** 主控按過幾次「更新大螢幕」（AC-ONE-09）：斷線的舞台連回來才知道漏了 */
  looks?: number;
  /** 背景音樂（AC-BGM-04）：控台調過才有 */
  music?: MusicState;
  /** 每一台舞台上自己的音樂（AC-BGM-08）：只有代號和名稱 */
  songs?: { by: string; v: OwnSong[] }[];
  /** 已經開放報到；openTold：每一個分片都送到了 */
  open?: true;
  openTold?: true;
  /** 已登記的分片編號；廣播時一併送到這些分片 */
  shards?: number[];
  /** 舞台上的抽獎。揭曉之前這裡沒有得獎者（資料庫還沒交出來）。 */
  draw?: DrawView | null;
  /** 看過的最大抽獎序號：畫面收起來之後，晚到的舊通知也蓋不回來 */
  drawLast?: number;
  /** 抽獎畫面是什麼時候存的（放太久就丟掉） */
  drawAt?: number;
  /** 進行中（或剛結束）的問答 */
  quiz?: RoomQuiz | null;
  /** 這個房間到目前為止出過幾次題（新的一場接著往下數，答案不會對到上一場的題目） */
  quizRound?: number;
  /** 問答結束的時間：放太久就把排行榜（可能有全名）從儲存裡丟掉 */
  quizEndedAt?: number;
  /** 各分片這一題已經收到幾個答案：分片編號 → [第幾次出題, 人數]（存起來，房間重啟後控台不會看到 0） */
  quizCounts?: Record<string, [number, number]>;
  /** 這一題各分片連著、還沒作答的人數（作答進度條用）；不知道就沒有 */
  quizWaiting?: QuizWaiting | null;
  /** 進行中（或剛結束）的舞台模式問答 */
  team?: RoomTeam | null;
  /** 舞台模式問答結束的時間（放太久就收起來） */
  teamEndedAt?: number;
  /** 進行中（或剛結束）的團康遊戲 */
  party?: RoomParty | null;
  /** 照片牆：每人可以傳幾張，0 是現在沒在收；沒用過就沒有 */
  photo?: number;
  /** 照片牆有變但一直讀不到：再試，拿掉的照片不能留在大螢幕上 */
  photoStale?: true;
  /** 現在的主控（API 在資料庫寫好之後通知；只有主控的控台能切換場景） */
  control?: RoomControl | null;
  /** 現場現在是離線進行（API 在資料庫記好之後通知）：source 是離線期間抽獎用的報到資料 */
  offline?: { since: string; source: 'synced' | 'all' } | null;
}

/** 分片轉發廣播時用的目前狀態：場景、正在作答的時段（檢查答案用）、手機看到的問答。 */
export interface RoomSnapshot {
  seq: number;
  scene: Scene;
  quiz?: QuizWindow | null;
  view?: QuizView | null;
  /** 手機看到的團康遊戲，與還沒淘汰的人 */
  party?: PartyView | null;
  alive?: string[] | null;
  /** 現場是離線進行：手機顯示「請看大螢幕」 */
  offline?: boolean;
  /** 已經開放報到 */
  open?: true;
  /** 照片牆：每人可以傳幾張，0 是現在沒在收；沒用過就沒有 */
  photo?: number;
}

export type QuizCommandResult = { ok: true; view: QuizView } | { ok: false; error: 'stale' | 'bad_state' | 'no_game' | 'control_lost' | 'event_offline'; view?: QuizView };
export type QuizShowResult = { ok: true; view: QuizView } | { ok: false; error: 'bad_state' | 'no_game' | 'control_lost' | 'event_offline' | 'table_clash' | 'draw_pending' };
export type QuizQuestions = { questions: GameQuestion[]; fixed: number | null; /** 這一版的記號：改題時要帶回來 */ rev: string };
export type QuizEditResult = ({ ok: true } & QuizQuestions) | { ok: false; error: 'stale' | 'changed' | /** 資料庫的進度和房間對不上 */ 'behind' | 'bad_state' | 'bad_question' | 'no_game' | 'control_lost' | 'event_offline' };
export type PartyCommandResult = { ok: true; view: PartyView } | { ok: false; error: 'stale' | 'bad_state' | 'no_game' | 'control_lost' | 'event_offline'; view?: PartyView };
export type QuizStartResult = { ok: true; game: string } | { ok: false; code: string };
export type TeamCommandResult =
  | { ok: true; view: TeamView }
  | { ok: false; error: 'stale' | 'bad_state' | 'bad_option' | 'no_game' | 'control_lost' | 'event_closed' | 'event_offline'; view?: TeamView };

/** 控台問連線人數時，多久內共用同一個結果 */
const PHONES_CACHE_MS = 10_000;

/**
 * 每場活動一個的房間物件：活動當下的唯一真相。
 * T01 只有舞台場景；抽獎、問答、主控權在後續任務加入（design.md 第 5、6 節）。
 * 使用可休眠的 WebSocket：保持連線的 ping 由平台自動回應，不喚醒物件。
 * 房間狀態只在第一個通過驗證的 hello 之後才寫入，沒驗證的連線不會留下任何資料。
 */
export class EventRoom extends DurableObject<Env> {
  private state: RoomState | null = null;
  private revoked: RevokedUsers | null = null;
  /** 報到人數與剛報到的人：只放記憶體，物件醒來後第一次用到再向資料庫問。 */
  private feed: CheckinFeed | null = null;
  private feedRun: Promise<void> | null = null;
  private feedBusy: Promise<void> = Promise.resolve();
  private feedFailures = 0;
  private pendingYou = new Set<string>();
  /** 問答的指令、計時、收答案一律排隊一個一個做（中間有等資料庫或分片，不能交錯） */
  private quizChain: Promise<unknown> = Promise.resolve();
  private countTimer: ReturnType<typeof setTimeout> | null = null;
  /** 這一題已經收到的分片：重試時只向還沒回的分片要 */
  private collected: { round: number; rows: Map<number, AnswerRow[]>; tries: number; since: number; slowest: number; all?: number } | null = null;
  /** 截止時算好的累計（公布答案時直接用，不必再讀一次資料庫） */
  private lastStandings: { game: string; idx: number; st: Standings } | null = null;
  /** 排行榜每重算一次（計分、作廢）加一：比它早開始讀的資料庫結果不能蓋掉新的 */
  private standingsVer = 0;
  private standingsLoad: { game: string; idx: number; ver: number; p: Promise<Standings> } | null = null;
  /** 每個人的結果（一份排名算一次，很多人同時重連時只是查表） */
  private resultsCache: { st: Standings; game: string; idx: number; by: Map<string, QuizResult & { a: string }> } | null = null;

  /** 控台第幾次換舞台的排行：連按時先按的那次讀得比較慢，也不會蓋掉後按的 */
  private showTurn = 0;
  /** 正在確認、準備切過去的全螢幕圖片。確認的同時被刪掉會標成 gone，就不切過去；切完就拿掉 */
  private checking = new Set<{ id: string; gone: boolean }>();
  /** 最近一次確認「現在顯示的這張圖還在不在」 */
  private imageCheck: { ref: string; at: number; there: Promise<boolean> } | null = null;
  /** 每條控台連線最後一次按的場景是第幾次：連按時先按的那次查得比較慢，也不會蓋掉後按的 */
  private picks = new WeakMap<WebSocket, number>();
  /** 每台控台調了幾次音樂（同一個道理） */
  private musicTurn = new WeakMap<WebSocket, number>();
  /** 遙控舞台：等資料庫的時候又調了一次，以後到的為準（聲音與立體場景分開算） */
  private gearTurn = { sound: new WeakMap<WebSocket, number>(), solid: new WeakMap<WebSocket, number>() };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  private async loadRevoked(): Promise<RevokedUsers> {
    if (!this.revoked) this.revoked = (await this.ctx.storage.get<RevokedUsers>('revoked')) ?? {};
    return this.revoked;
  }

  private async load(): Promise<RoomState | null> {
    if (!this.state) this.state = (await this.ctx.storage.get<RoomState>('state')) ?? null;
    return this.state;
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get('upgrade') !== 'websocket') return new Response('需要 WebSocket', { status: 426 });
    const eventId = request.headers.get('x-event-id');
    if (!eventId) return new Response('缺少活動', { status: 400 });
    const state = await this.load();
    if (state && state.eventId !== eventId) return new Response('活動不符', { status: 400 });

    const pair = new WebSocketPair();
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    const os = deviceOs(request.headers.get('user-agent'));
    server.serializeAttachment({ role: null, eventId, openedAt: Date.now(), ...(os ? { os } : {}) } satisfies Attachment);
    // 沒驗證的連線不寫儲存空間（包括 alarm）；逾時用計時器處理。
    setTimeout(() => {
      const att = server.deserializeAttachment() as Attachment | null;
      if (att && att.role === null) this.fail(server, 'hello_timeout');
    }, HELLO_TIMEOUT_MS);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  override async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const msg = typeof raw === 'string' ? parseClientMessage(raw) : null;
    if (!msg) {
      this.fail(ws, 'bad_message');
      return;
    }
    const att = ws.deserializeAttachment() as Attachment;

    if (msg.t === 'hello') {
      if (msg.v < PROTOCOL_VERSION - 1) {
        this.fail(ws, 'old_version');
        return;
      }
      const now = Math.floor(Date.now() / 1000);
      const token = await verifyRoomToken(secretFromString(this.env.ROOM_SECRET), msg.tk, now);
      if (!token || token.e !== att.eventId) {
        this.fail(ws, 'unauthorized');
        return;
      }
      // 參加者手機一律連分片房間（/ws/a），不直接連這裡。
      if (token.r === 'attendee') {
        this.fail(ws, 'forbidden');
        return;
      }
      // 舊版憑證（沒有使用者編號或簽發時間）沒辦法撤銷，要重新換。
      if (!hostTokenComplete(token)) {
        this.fail(ws, 'expired');
        return;
      }
      // 成員被移除前拿到的憑證還沒過期，也不能再用。
      // 配對的舞台也一樣：解除配對前拿到的憑證不能再用。
      const paired = token.u ? undefined : token.p;
      if (isRevokedToken(await this.loadRevoked(), revokeKey(token), token.i!)) {
        this.fail(ws, 'revoked');
        return;
      }
      // 再向資料庫確認一次他現在還是成員（移除的通知可能沒送到這個房間）；配對的舞台確認配對還有效。
      // 成員：資料庫暫時連不上時放行（憑證本身是剛簽的，下一次定期確認會再查）。
      // 配對的舞台：沒登入的電腦，一定要確認得到配對還有效才放行；查不到就請它稍後再連（不是撤銷，它會自己重試）。
      const valid = paired ? await this.pairingsAmong(att.eventId, [paired]) : await this.membersAmong(att.eventId, [token.u!]);
      if (paired && valid === null) {
        try { ws.close(1013, 'try later'); } catch { /* 已經關閉 */ }
        return;
      }
      if (valid !== null && !valid.has(paired ?? token.u!)) {
        this.fail(ws, 'revoked');
        return;
      }
      // 整場活動已經刪掉（結束彩排）：還沒過期的憑證也進不來，房間不會被重新建起來
      if (await this.isWiped()) {
        this.fail(ws, 'revoked');
        return;
      }
      const state = await this.ensureState(token.e);
      // 向資料庫對一次現在的主控與離線狀態（通知沒送到、房間重啟之後靠這個對回來；對不上會順便廣播給已經連著的人）
      if ((await this.liveNow(state)) === null) {
        this.fail(ws, 'revoked');
        return;
      }
      // 已連線的客戶端在憑證到期前也會再送 hello，用新憑證延長同一條連線。
      const next: Attachment = {
        role: token.r,
        eventId: att.eventId,
        exp: token.x,
        openedAt: att.openedAt,
        ...(token.a ? { attendeeId: token.a } : {}),
        ...(token.u ? { userId: token.u } : {}),
        ...(paired ? { pairing: paired, pairOkAt: Date.now() } : {}),
        ...(token.r === 'console' && token.d ? { holderKey: await sha256Hex(token.d) } : {}),
        ...(token.d ? { dev: (await sha256Hex(token.d)).slice(0, 8) } : {}),
        ...(att.os ? { os: att.os } : {}),
      };
      // 舞台連上時正顯示抽獎：遮名的設定可能在抽完之後改過（通知沒送到），重新問一次；問不到就當作要遮
      const maskTurn = this.maskTurn;
      const asked = next.role === 'stage' && state.draw && state.draw.phase !== 'ready' ? await this.wantsMask(state.eventId) : undefined;
      const round = (await this.ctx.storage.get<RoundMark>('round'))?.n;
      // 上面等過資料庫與儲存空間，這段時間可能剛好收到移除通知、憑證到期或連線關了：寫入身分之前再確認一次。
      // 從這裡到寫入身分之間不能再有任何等待。
      if (isRevokedToken(this.revoked ?? {}, revokeKey(token), token.i!)) {
        this.fail(ws, 'revoked');
        return;
      }
      if (token.x <= Math.floor(Date.now() / 1000)) {
        this.fail(ws, 'expired');
        return;
      }
      if (ws.readyState !== WebSocket.OPEN) return;
      // 換憑證時再打一次招呼：這台回報過的畫面還是它的（上面等資料庫時可能又回報過，拿最新的）
      const was = ws.deserializeAttachment() as Attachment;
      if (was.shown && next.role === 'stage') next.shown = was.shown;
      if (was.songsBy && next.role === 'stage') next.songsBy = was.songsBy;
      if (next.role === 'stage') next.saidAt = Date.now();
      ws.serializeAttachment(next);
      const { s: scene, ...which } = sceneOf(state, next.role);
      // 問的這段時間裡主辦又改過（maskTurn 變了）：以通知帶來的為準，不用問到的舊答案。問不到（null）只有這條連線先遮
      const fresh = asked !== undefined && this.maskTurn === maskTurn;
      const welcomeDraw = (d: DrawView | null): DrawView | null => (fresh && d && d.phase !== 'ready' ? { ...d, mask: asked ?? true } : d);
      this.send(ws, { t: 'welcome', now: Date.now(), seq: state.seq, scene, ...which, ...(round !== undefined && seesDraw(next.role) ? { round } : {}), ...(next.role === 'stage' ? { report: true as const, songs: [], ...(state.control ? {} : { idle: true as const }) } : next.role === 'console' ? { stages: this.stagesNow(), songs: this.songsNow(state), ...(state.introLast ? { intro: state.introLast } : {}) } : {}), ...(next.role === 'console' || next.role === 'stage' ? { music: state.music ?? MUSIC_START, look: state.looks ?? 0 } : {}), ...(state.offline ? { offline: { source: state.offline.source } } : {}), ...(seesDraw(next.role) ? { draw: drawFor(next.role, welcomeDraw(state.draw ?? null)), drawLast: Math.max(state.drawLast ?? 0, drawSeq(state.draw)) } : {}), ...(this.feed ? { checkin: { n: this.feed.n, total: this.feed.total, recent: [] } } : {}), ...(next.role === 'console' || next.role === 'stage' ? { quiz: state.quiz ? quizView(state.quiz, state.eventId, next.role, this.answeredCount(state.quiz), this.phonesNowOf(state.quiz)) : null, team: state.team ? teamView(state.team, state.eventId, next.role) : null, party: state.party ? this.partyViewOf(state, state.party, next.role) : null } : {}) });
      if (next.role === 'stage') this.tellStages();
      await this.ensureAlarm(Date.now() + Math.min(SWEEP_INTERVAL_MS, HOST_RECHECK_MS));
      await this.recheckImage(state);
      // 通知沒送到而房間記的是舊設定：改過來，其他已經連著的舞台也一起重送
      if (fresh && typeof asked === 'boolean' && this.maskTurn === maskTurn) await this.applyMask(state.eventId, asked);
      // 上面只先給人數：記憶體裡的姓名可能是主辦改成「不顯示」之前的。每次有控台或舞台連上就重新問一次，問到了再廣播（含姓名）。
      await this.checkinChanged(att.eventId!).catch(() => undefined);
      if (next.role !== 'station') await this.photosChanged(att.eventId!).catch(() => undefined);
      return;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (!canReceive(att, nowSec)) {
      this.fail(ws, isExpired(att, nowSec) ? 'expired' : 'unauthorized');
      return;
    }
    const state = await this.load();
    if (!state) {
      ws.close(1011, 'no state');
      return;
    }

    if (msg.t === 'shown') {
      if (att.role !== 'stage') { this.fail(ws, 'forbidden'); return; }
      // 上面等過儲存空間：身分可能剛換過新的，只改這一欄
      ws.serializeAttachment({ ...(ws.deserializeAttachment() as Attachment), shown: msg.on, saidAt: Date.now() });
      this.tellStages();
      return;
    }

    if (msg.t === 'songs') {
      if (att.role !== 'stage') { this.fail(ws, 'forbidden'); return; }
      const now = ws.deserializeAttachment() as Attachment;
      const by = now.songsBy ?? crypto.randomUUID().slice(0, 8);
      ws.serializeAttachment({ ...now, songsBy: by, saidAt: Date.now() });
      // 不在了的舞台那一份順便丟掉
      const here = this.liveStages(ws).map((a) => a.songsBy);
      const next = [...(state.songs ?? []).filter((s) => s.by !== by && here.includes(s.by)), { by, v: toOwnSongs(msg.v) ?? [] }];
      if (JSON.stringify(next) !== JSON.stringify(state.songs)) { state.songs = next; await this.ctx.storage.put('state', state); }
      this.tellSongs();
      return;
    }

    // 外觀改過了：任何一台控台存了都可以叫大家重讀；換上大螢幕只有主控可以
    if (msg.t === 'look') {
      if (att.role !== 'console') { this.fail(ws, 'forbidden'); return; }
      if (msg.put) {
        const live = await this.liveNow(state, att.userId);
        if (live?.may === false || !isHolder(live === undefined ? state.control : live?.control ?? null, att) || !isHolder(state.control, att)) {
          this.send(ws, { t: 'control', epoch: state.control?.epoch ?? 0 });
          return;
        }
      }
      if (msg.put) { state.looks = (state.looks ?? 0) + 1; await this.ctx.storage.put('state', state); }
      this.broadcastLocal({ t: 'look', put: msg.put, n: state.looks ?? 0 }, ['console', 'stage']);
      return;
    }

    // 背景音樂與氣氛音效：和換場景一樣，只有主控的那台可以（每次都問現在的主控，問不到才用房間記的）
    if (msg.t === 'music' || msg.t === 'sfx' || msg.t === 'gear') {
      if (att.role !== 'console') { this.fail(ws, 'forbidden'); return; }
      const turn = (this.musicTurn.get(ws) ?? 0) + 1;
      if (msg.t === 'music') this.musicTurn.set(ws, turn);
      const gears = msg.t === 'gear' ? this.gearTurn['solid' in msg.v ? 'solid' : 'sound'] : null;
      const gearTurn = (gears?.get(ws) ?? 0) + 1;
      gears?.set(ws, gearTurn);
      const live = await this.liveNow(state, att.userId);
      // 等資料庫的時候可能已經換人接手，問到的是舊的：房間現在記的也要是這台
      if (live?.may === false || !isHolder(live === undefined ? state.control : live?.control ?? null, att) || !isHolder(state.control, att)) {
        this.send(ws, { t: 'control', epoch: state.control?.epoch ?? 0 });
        if (msg.t === 'music') this.send(ws, { t: 'music', v: state.music ?? MUSIC_START });
        return;
      }
      // 不記在房間：每台舞台自己記，現在是多少由舞台回報
      if (msg.t === 'gear') { if (gears!.get(ws) === gearTurn) this.broadcastLocal({ t: 'gear', v: msg.v }, ['stage']); return; }
      if (msg.t === 'sfx') { this.broadcastLocal({ t: 'sfx', k: msg.k }, ['stage']); return; }
      // 等資料庫的時候同一台又調了一次：以後到的為準
      if (this.musicTurn.get(ws) !== turn) return;
      state.music = msg.v;
      await this.ctx.storage.put('state', state);
      this.broadcastLocal({ t: 'music', v: msg.v }, ['console', 'stage']);
      return;
    }

    if (msg.t === 'scene') {
      if (att.role !== 'console') {
        this.fail(ws, 'forbidden');
        return;
      }
      // 只有主控的那台能切換場景（AC-OFF-07）。每次都向資料庫問現在的主控：接手的通知可能沒送到這個房間，
      // 只看房間自己記的會一直放行已經被接手的舊主控。資料庫暫時問不到時才用房間記的（現場不能因此完全切不了場景）。
      // 不是主控就不切：把現在的場景送回去，控台的畫面會跟著改回來，連線不切斷（它還可以看）。
      const turn = (this.picks.get(ws) ?? 0) + 1;
      this.picks.set(ws, turn);
      const live = await this.liveNow(state, att.userId);
      const refuse = () => this.send(ws, { t: 'scene', seq: state.seq, ...sceneOf(state, att.role), no: true });
      if (live?.may === false || !isHolder(live === undefined ? state.control : live?.control ?? null, att)) {
        this.send(ws, { t: 'control', epoch: state.control?.epoch ?? 0 });
        refuse();
        return;
      }
      const epoch = state.control?.epoch;
      // 自訂圖片、出場頁：確認還在（控台的清單可能是舊的，或離線時選的那張後來被刪了）。確認的同時被刪掉的也算不在。
      let page: StageIntro | null | undefined;
      const check = msg.i ? { id: msg.i.slice(0, 36), gone: false } : null;
      let there = true;
      if (check) {
        this.checking.add(check);
        try {
          if (msg.s === 'intro') page = await this.introPage(state.eventId, msg.i!);
          there = (msg.s === 'intro' ? page !== null : await this.pickThere(state.eventId, msg.i!)) && !check.gone;
        } finally { this.checking.delete(check); }
      }
      // 從這裡到寫入場景之間不能再有任何等待。
      // 等資料庫的時候同一台又按了別的場景：以後按的為準
      if (this.picks.get(ws) !== turn) return;
      // 等資料庫的時候主控換過人（就算又換回這台）：這一次作廢，不蓋掉新主控的畫面
      if (state.control?.epoch !== epoch || !isHolder(state.control, att)) {
        this.send(ws, { t: 'control', epoch: state.control?.epoch ?? 0 });
        refuse();
        return;
      }
      // 圖片已經不在了：不切，請控台重讀清單
      if (!there) {
        this.send(ws, { t: 'images' });
        refuse();
        return;
      }
      // 收起救場、回到同一頁：還是剛剛那一版，不趁機換成改過的
      await this.toScene(state, msg.s, msg.i, state.scene === 'hold' && state.aired?.id === msg.i ? state.aired : page ?? undefined);
    }
  }

  /** 換場景並廣播。是哪一張圖、哪一頁只告訴控台與舞台：手機不顯示。 */
  private async toScene(state: RoomState, scene: Scene, image?: string, page?: StageIntro): Promise<void> {
    // 歌只在遊戲畫面放：換走了就先停下來，不會沒聲音還在倒數。排在佇列裡做，不和正在處理的指令打架
    if (scene !== 'party' && state.party?.song && state.party.flow.phase === 'open') this.ctx.waitUntil(this.pauseSong().catch((e) => this.logQuiz('party_pause_failed', e)));
    state.scene = scene;
    if (image) state.image = image;
    else delete state.image;
    if (scene === 'intro' && page) state.aired = page;
    else if (scene !== 'hold') delete state.aired;
    if (scene === 'intro' && image) state.introLast = { id: image, at: Date.now() };
    state.seq += 1;
    await this.ctx.storage.put('state', state);
    for (const role of ['console', 'stage', 'station'] as const) this.broadcastLocal({ t: 'scene', seq: state.seq, ...sceneOf(state, role) }, [role]);
    await this.broadcast(state, { t: 'scene', seq: state.seq, s: state.scene }, false);
  }

  /** 要播的那一頁現在的內容；null 是已經刪掉。資料庫暫時問不到是 undefined：照樣切，內容由舞台用手上的清單 */
  private async introPage(eventId: string, id: string): Promise<StageIntro | null | undefined> {
    try {
      const row = await this.db<IntroRow | null>('select app.intro_page($1, $2) as v', [eventId, id]);
      return row ? introOf(eventId, row) : null;
    } catch (e) {
      this.report('stage_image', e);
      return undefined;
    }
  }

  /** 這張全螢幕圖片（編號-指紋）或這一頁出場（只有編號）還在不在。資料庫暫時問不到時當作還在（現場不能因此切不了；真的載不到時舞台自己會回待機）。 */
  private async pickThere(eventId: string, ref: string): Promise<boolean> {
    try {
      if (ref.length === 36) return (await this.db<boolean>('select app.intro_exists($1, $2) as v', [eventId, ref])) === true;
      return (await this.db<boolean>('select app.stage_image_exists($1, $2, $3) as v', [eventId, ref.slice(0, 36), ref.slice(37)])) === true;
    } catch (e) {
      this.report('stage_image', e);
      return true;
    }
  }

  /**
   * 現在顯示的全螢幕圖片（或出場頁）還在不在：刪除的通知可能沒送到，有人連上與定期檢查時確認。確定已經刪掉就回到待機。
   * 資料庫暫時問不到就不動；IMAGE_CHECK_MS 內共用同一個結果。
   */
  private async recheckImage(state: RoomState): Promise<void> {
    const ref = state.scene === 'image' || state.scene === 'intro' ? state.image : undefined;
    if (!ref) return;
    const now = Date.now();
    if (this.imageCheck?.ref !== ref || now - this.imageCheck.at >= IMAGE_CHECK_MS) this.imageCheck = { ref, at: now, there: this.pickThere(state.eventId, ref) };
    if (await this.imageCheck.there) return;
    // 等資料庫的時候已經換了場景、或整場活動被清掉：不動
    if (this.state !== state || (state.scene !== 'image' && state.scene !== 'intro') || state.image !== ref) return;
    this.broadcastLocal({ t: 'images' }, ['console', 'stage']);
    await this.toScene(state, 'standby');
  }

  /**
   * 全螢幕圖片或出場頁的清單變了（API 在資料庫寫好之後呼叫）：請控台與舞台重讀。
   * gone 是剛刪掉的那一張（那一頁）：舞台正在顯示它就回到待機。
   */
  async imagesChanged(eventId: string, gone?: string): Promise<void> {
    for (const c of this.checking) if (c.id === gone) c.gone = true;
    const state = await this.load();
    if (!state || state.eventId !== eventId) return;
    // 救場中刪掉了救場前那一頁：不留著它的內容
    if (gone && state.scene === 'hold' && state.aired?.id === gone) { delete state.aired; await this.ctx.storage.put('state', state); }
    this.broadcastLocal({ t: 'images' }, ['console', 'stage']);
    if (gone && (state.scene === 'image' || state.scene === 'intro') && state.image?.slice(0, 36) === gone) await this.toScene(state, 'standby');
  }

  /**
   * 主控權換了（API 在資料庫寫好之後呼叫）：記下新的主控，通知所有控台重新問自己是不是主控。
   * 同一份再送一次也照樣通知（控台重按「開場」時用它確認房間有收到）。
   */
  async controlSet(eventId: string, epoch: number, key: string): Promise<void> {
    const state = await this.ensureState(eventId);
    if (state.eventId !== eventId) return;
    const next = nextControl(state.control, { epoch, key });
    if (next !== 'keep') {
      state.control = next;
      await this.ctx.storage.put('state', state);
    }
    this.broadcastLocal({ t: 'control', epoch: state.control!.epoch }, ['console', 'stage']);
  }

  /**
   * 現場切到離線進行或回到線上（API 在資料庫記好之後呼叫）。控台與舞台標示離線，手機顯示「請看大螢幕」。
   * 同一個狀態再送一次也照樣廣播（控台重按時用它確認大家都收到）。
   */
  async offlineSet(eventId: string, offline: { since: string; source: 'synced' | 'all' } | null): Promise<void> {
    const state = await this.ensureState(eventId);
    if (state.eventId !== eventId) return;
    await this.applyOffline(state, offline);
  }

  /** 把離線狀態換成這一份並廣播（控台與舞台標示離線，手機顯示「請看大螢幕」；手機不給資料來源）。 */
  private async applyOffline(state: RoomState, offline: { since: string; source: 'synced' | 'all' } | null): Promise<void> {
    state.offline = offline;
    state.seq += 1;
    await this.ctx.storage.put('state', state);
    this.broadcastLocal({ t: 'offline', seq: state.seq, on: !!offline, ...(offline ? { source: offline.source } : {}) });
    await this.broadcast(state, { t: 'offline', seq: state.seq, on: !!offline }, false);
  }

  /**
   * 向資料庫問現在的實際狀態，並把房間記的對回來：主控（接手的通知可能沒送到）、是不是離線進行（切換的通知可能沒送到）。
   * 回傳資料庫的答案；活動已經不存在回傳 null；問不到（逾時、連不上）回傳 undefined，房間記的不動。
   */
  private async liveNow(state: RoomState, /** 要操作的人：一起問他能不能控制現場（may，AC-ONE-14） */ user?: string): Promise<{ control: RoomControl | null; offline: { since: string; source: 'synced' | 'all' } | null; may?: boolean } | null | undefined> {
    let v: { control: RoomControl | null; offline: { since: string; source: 'synced' | 'all' } | null; may?: boolean } | null;
    try {
      v = user ? await this.db<typeof v>('select app.room_live($1, $2) as v', [state.eventId, user]) : await this.db<typeof v>('select app.room_live($1) as v', [state.eventId]);
    } catch (e) {
      this.report('room_live', e);
      return undefined;
    }
    if (!v) return null;
    if (v.control && nextControl(state.control, v.control) !== 'keep' && (v.control.epoch !== state.control?.epoch || v.control.key !== state.control?.key)) {
      state.control = v.control;
      await this.ctx.storage.put('state', state);
      this.broadcastLocal({ t: 'control', epoch: v.control.epoch }, ['console', 'stage']);
    }
    if ((v.offline?.source ?? null) !== (state.offline?.source ?? null) || (v.offline?.since ?? null) !== (state.offline?.since ?? null)) {
      await this.applyOffline(state, v.offline);
    }
    return v;
  }

  /**
   * 房間在佇列裡真的要執行問答指令之前：向資料庫確認世代編號沒變（沒有被接手）、也沒有切到離線。
   * 通過回傳 null；被擋下回傳原因；資料庫沒回應就丟出去（控台看到「請再按一次」）。
   */
  private async roomGate(eventId: string, epoch: number, sql = 'select app.room_gate($1, $2) as v', more: unknown[] = []): Promise<'control_lost' | 'event_offline' | null> {
    try {
      await this.db(sql, [eventId, epoch, ...more]);
      return null;
    } catch (e) {
      const code = /fafa:(control_lost|event_offline)/.exec(String((e as Error)?.message ?? e))?.[1];
      if (code === 'control_lost' || code === 'event_offline') return code;
      throw e;
    }
  }

  /** 這場活動是不是已經整場刪掉（結束彩排）。刪掉之後房間不再接受連線、通知，也不會被重新建起來。 */
  private wiped: boolean | null = null;
  private async isWiped(): Promise<boolean> {
    if (this.wiped === null) this.wiped = (await this.ctx.storage.get<WipeMark>('wiped')) !== undefined;
    return this.wiped;
  }

  /**
   * 整場活動被刪掉了（結束彩排，AC-LIV-03）：切斷所有連線，把這個房間與各分片存的東西清乾淨
   * （場景、抽獎畫面上的姓名、問答進度、暫存的作答），並留下「已刪除」的標記：
   * 之後拿還沒過期的憑證來連、或晚到的揭曉通知，都不會把房間重新建起來。
   * 回傳是不是全部清好了；有分片沒清到會記下來，每 15 秒再試一次（最多試 20 次）。
   */
  private wiping = false;
  async wipe(eventId: string, shards: number): Promise<boolean> {
    // 下面關連線會引來「離開了」的紀錄：清除期間不寫，等正在寫的寫完再清
    this.wiping = true;
    await this.leaving;
    for (const ws of this.ctx.getWebSockets()) this.fail(ws, 'expired');
    if (this.countTimer) { clearTimeout(this.countTimer); this.countTimer = null; }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.state = null; this.revoked = null; this.feed = null; this.collected = null;
    this.lastStandings = null; this.standingsLoad = null; this.resultsCache = null; this.pendingYou.clear();
    const all = Array.from({ length: Math.min(Math.max(shards, 0), 32) }, (_, i) => i);
    this.wiped = true;
    await this.ctx.storage.put('wiped', { eventId, left: all, tries: 0 } satisfies WipeMark);
    return (await this.wipeShards()) === 0;
  }

  /**
   * 退回並清除，或把清掉的放回去（AC-ONE-11、12）：活動還在，只是換了一輪。切斷所有連線、清空這個房間與各分片，
   * 大家重新連上時照資料庫現在的樣子重新開始。被移除的人、解除的舞台配對照樣連不上。
   * round 已經清過的不再清：排程、開放報到再通知一次也不會打斷已經開始的現場。回傳是不是全部清好了。
   */
  async reset(eventId: string, shards: number, round: number): Promise<boolean> {
    if (await this.isWiped()) return true;
    const was = (await this.ctx.storage.get<RoundMark>('round')) ?? { n: 0, left: [] };
    let left = was.left;
    if (was.n !== round) {
      this.wiping = true;
      await this.leaving;
      const revoked = await this.loadRevoked();
      for (const ws of this.ctx.getWebSockets()) this.fail(ws, 'expired');
      if (this.countTimer) { clearTimeout(this.countTimer); this.countTimer = null; }
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      this.state = null; this.feed = null; this.collected = null;
      this.lastStandings = null; this.standingsLoad = null; this.resultsCache = null; this.pendingYou.clear();
      left = Array.from({ length: Math.min(Math.max(shards, 0), 32) }, (_, i) => i);
      await this.ctx.storage.put({ revoked, round: { n: round, left } satisfies RoundMark });
      this.wiping = false;
    }
    if (left.length === 0) return true;
    const done = await Promise.allSettled(left.map((i) =>
      withTimeout(this.env.ROOM_SHARD.get(this.env.ROOM_SHARD.idFromName(`${eventId}:${i}`), { locationHint: 'apac' }).reset(), 3000, '清除分片逾時')));
    left = left.filter((_, k) => done[k]!.status === 'rejected');
    await this.ctx.storage.put('round', { n: round, left } satisfies RoundMark);
    return left.length === 0;
  }

  /** 清掉還沒清到的分片，回傳還剩幾個。還有剩就排下一次再試。 */
  private async wipeShards(): Promise<number> {
    const mark = await this.ctx.storage.get<WipeMark>('wiped');
    if (!mark || mark.left.length === 0) return 0;
    const done = await Promise.allSettled(mark.left.map((i) =>
      withTimeout(this.env.ROOM_SHARD.get(this.env.ROOM_SHARD.idFromName(`${mark.eventId}:${i}`), { locationHint: 'apac' }).wipe(), 3000, '清除分片逾時')));
    const left = mark.left.filter((_, k) => done[k]!.status === 'rejected');
    const tries = mark.tries + 1;
    await this.ctx.storage.put('wiped', { eventId: mark.eventId, left: tries >= WIPE_TRIES ? [] : left, tries } satisfies WipeMark);
    if (left.length > 0) {
      console.error(JSON.stringify({ at: 'wipe_shards_left', left: left.length, tries }));
      if (tries < WIPE_TRIES) await this.ctx.storage.setAlarm(Date.now() + 15_000);
    }
    return left.length;
  }

  /** 解除舞台配對（AC-LIV-02）：切斷那台電腦的連線，它手上還沒過期的憑證也不能再用。回傳切斷了幾條。 */
  async unpairStage(pairing: string): Promise<number> {
    const nowSec = Math.floor(Date.now() / 1000);
    const revoked = pruneRevoked({ ...(await this.loadRevoked()), [`p:${pairing}`]: nowSec }, nowSec);
    await this.ctx.storage.put('revoked', revoked);
    this.revoked = revoked;
    let closed = 0;
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (att?.pairing === pairing) {
        this.fail(ws, 'revoked');
        closed += 1;
      }
    }
    return closed;
  }

  /** 成員離開或被移除：切斷他開著的控台、舞台連線。回傳切斷了幾條。 */
  async revokeUser(userId: string): Promise<number> {
    // 先記下來再關連線：他手上還沒過期的憑證從這一刻起就不能用來重連。
    const nowSec = Math.floor(Date.now() / 1000);
    const revoked = pruneRevoked({ ...(await this.loadRevoked()), [userId]: nowSec }, nowSec);
    await this.ctx.storage.put('revoked', revoked);
    this.revoked = revoked;
    let closed = 0;
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (att?.userId === userId) {
        this.fail(ws, 'revoked');
        closed += 1;
      }
    }
    return closed;
  }

  /**
   * 有人報到或取消報到（API 呼叫）：更新控台與舞台的人數；who 是當事人，他的手機會收到自己現在報到了沒。
   * 短時間內的多次呼叫合成一次查詢，一次只跑一個查詢（照順序，舊的結果不會蓋掉新的）；
   * 當事人的狀態由那次查詢向資料庫問，不靠呼叫端說的先後。回傳的 Promise 等到那次查詢與通知做完。
   */
  /** 一次有好幾個人的報到變了（報到站補傳離線紀錄）：一個請求講完，不必一人問一次。 */
  async checkinChangedMany(eventId: string, who: string[]): Promise<void> {
    const state = await this.load();
    if (state && state.eventId !== eventId) return;
    for (const id of who.slice(0, MAX_PENDING_YOU)) {
      if (this.pendingYou.size >= MAX_PENDING_YOU) this.pendingYou.delete(this.pendingYou.values().next().value!);
      this.pendingYou.add(id);
    }
    await this.checkinChanged(eventId);
  }

  async checkinChanged(eventId: string, who?: string): Promise<void> {
    const state = await this.load();
    if (state && state.eventId !== eventId) return;
    if (who) {
      if (this.pendingYou.size >= MAX_PENDING_YOU) this.pendingYou.delete(this.pendingYou.values().next().value!);
      this.pendingYou.add(who);
    }
    this.feedRun ??= (async () => {
      const before = this.feedBusy;
      await new Promise((r) => setTimeout(r, FEED_DELAY_MS));
      await before.catch(() => undefined);
      // 從這裡開始才進來的變動要排下一輪：這一輪的查詢不一定看得到它
      this.feedRun = null;
      this.feedBusy = this.refreshFeed(eventId);
      await this.feedBusy;
    })();
    return this.feedRun;
  }

  /**
   * 這幾位參加者的得獎狀態有變（API 在資料庫寫入成功之後呼叫）：轉給每一片，由分片找出當事人的手機。
   * 不等報到人數那一輪的延遲：揭曉後幾秒內手機就要看到。
   */
  async prizeChanged(eventId: string, who: string[]): Promise<void> {
    const state = await this.load();
    if (!state || state.eventId !== eventId || who.length === 0) return;
    const list = who.slice(0, MAX_PRIZE_NOTICE);
    await Promise.allSettled((state.shards ?? []).map((i) => {
      const stub = this.env.ROOM_SHARD.get(this.env.ROOM_SHARD.idFromName(`${eventId}:${i}`), { locationHint: 'apac' });
      return withTimeout(stub.notifyPrizes(list), FANOUT_TIMEOUT_MS, '分片沒有回應');
    }));
  }

  private photoRun: Promise<void> | null = null;
  private photoBusy: Promise<void> = Promise.resolve();
  /** 照片牆有變（API 在資料庫寫好之後呼叫）：等一下下，把同時來的併成一次讀。 */
  async photosChanged(eventId: string): Promise<void> {
    const state = await this.load();
    if (!state || state.eventId !== eventId) return;
    this.photoRun ??= (async () => {
      const before = this.photoBusy;
      await new Promise((r) => setTimeout(r, FEED_DELAY_MS));
      await before.catch(() => undefined);
      // 從這裡開始才進來的變動要排下一輪
      this.photoRun = null;
      this.photoBusy = this.refreshPhotos(eventId);
      await this.photoBusy;
    })();
    return this.photoRun;
  }
  private async refreshPhotos(eventId: string, tries = 0): Promise<void> {
    let v: PhotoWall | null;
    try { v = (await this.db<PhotoWall | null>('select app.photo_wall($1) as v', [eventId])) ?? null; } catch (e) {
      this.report('photos', e);
      // 拿掉的照片不能因為一次讀不到就留在大螢幕上
      if (tries < FEED_RETRIES) { await new Promise((r) => setTimeout(r, FEED_RETRY_MS * (tries + 1))); return this.refreshPhotos(eventId, tries + 1); }
      const s = await this.load();
      if (s?.eventId === eventId) { s.photoStale = true; await this.ctx.storage.put('state', s); await this.ensureAlarm(Date.now() + PHOTO_RETRY_MS); }
      return;
    }
    this.broadcastLocal({ t: 'photos', v }, ['console', 'stage']);
    const state = await this.load();
    const n = v ? (v.open ? v.per : 0) : undefined;
    if (!state || state.eventId !== eventId || (state.photo === n && !state.photoStale)) return;
    delete state.photoStale;
    if (state.photo === n) { await this.ctx.storage.put('state', state); return; }
    if (n === undefined) delete state.photo; else state.photo = n;
    state.seq += 1;
    await this.ctx.storage.put('state', state);
    await this.broadcast(state, { t: 'photo', seq: state.seq, n: n ?? 0 }, false);
  }

  private async refreshFeed(eventId: string): Promise<void> {
    const you = [...this.pendingYou];
    this.pendingYou.clear();
    const hasHosts = this.ctx.getWebSockets().some((ws) => (ws.deserializeAttachment() as Attachment | null)?.role);
    // 沒有控台或舞台在看、也沒有人要通知：不必問資料庫
    if (!hasHosts && you.length === 0) return;
    let v: FeedRow | null | undefined;
    try {
      const [row] = await withTimeout(
        queryOnce<{ v: FeedRow | null }>(this.env, 'select app.welcome_feed($1, $2::uuid[]) as v', [eventId, you]),
        FEED_TIMEOUT_MS,
        '讀取報到人數逾時',
      );
      v = row?.v;
    } catch (e) {
      this.report('feed', e);
      // 這一批還沒通知到：放回去，過一下再問一次（連續失敗幾次就不再自己重試，等下一筆報到帶動）
      for (const a of you) this.pendingYou.add(a);
      this.feedFailures += 1;
      if (this.feedFailures <= FEED_RETRIES) {
        setTimeout(() => void this.checkinChanged(eventId).catch(() => undefined), FEED_RETRY_MS * this.feedFailures);
      }
      return;
    }
    this.feedFailures = 0;
    if (!v) return;
    this.feed = { n: v.n, total: v.total, recent: v.recent.map((n, i) => welcomeName(v.mode, n, v.nicks?.[i])).filter(Boolean),
      ...(v.guests?.length ? { guests: v.guests.map((g) => ({ k: g.k, n: welcomeName(v.mode, g.n, g.q), t: g.t, at: g.at })) } : {}) };
    this.broadcastLocal({ t: 'checkin.count', ...this.feed }, ['console', 'stage']);
    // 報到站只要人數與名單，用不到剛到的人坐哪
    const { guests: _, ...plain } = this.feed;
    this.broadcastLocal({ t: 'checkin.count', ...plain }, ['station']);
    if (you.length === 0) return;
    // 同一批送給每一片有人連著的分片，由分片找出當事人：開放報到前後分片數不同，不猜他連在哪一片
    const here = new Set(v.here);
    const list = you.map((a) => ({ a, on: here.has(a) }));
    const shards = (await this.load())?.shards ?? [];
    await Promise.allSettled(shards.map((i) => {
      const stub = this.env.ROOM_SHARD.get(this.env.ROOM_SHARD.idFromName(`${eventId}:${i}`), { locationHint: 'apac' });
      return withTimeout(stub.notifyCheckins(list), FANOUT_TIMEOUT_MS, '分片沒有回應');
    }));
  }

  /**
   * 舞台上的抽獎換成這一份（API 在資料庫寫入成功之後呼叫）：選好獎項、開始、揭曉、收起來。
   * 只送給控台與舞台，不送到參加者的分片。選好獎項或開始時，舞台自動切到抽獎畫面。
   * 回傳有沒有換上去（晚到的舊通知不會蓋掉新的）。
   */
  async drawSet(eventId: string, view: DrawView | null, base?: number, onlyIfSpinning?: string, epoch?: number, onlyIfShowing?: string): Promise<boolean> {
    const state = await this.ensureState(eventId);
    if (state.eventId !== eventId) return false;
    // 選獎項、收起來（還沒有寫進資料庫的結果）會帶世代編號：這段時間主控已經換人就不換畫面，晚到的舊請求蓋不掉新主控的畫面
    if (epoch !== undefined) {
      const live = await this.liveNow(state);
      if (live === null || (live && live.control?.epoch !== epoch)) return false;
    }
    // 重送的取消：舞台已經不在那一輪的轉動畫面，就什麼都不動（算送到了）
    if (onlyIfSpinning !== undefined && !stuckSpinning(state.draw, onlyIfSpinning)) return true;
    // 對帳作廢後的更新：舞台已經不在那一輪，就什麼都不動
    if (onlyIfShowing !== undefined && drawOnStage(state.draw) !== onlyIfShowing) return true;
    const next = nextDraw(state.draw ?? null, view, state.drawLast ?? 0, base);
    // 手上的已經一樣新或更新：算送到了（舞台顯示的不會比這一份舊）
    if (next === 'keep') return true;
    // 自動揭曉從這一刻起算（和控台校時用的是同一個時鐘）：等資料庫鎖、送到這裡的時間都不算進去
    state.draw = stampDraw(next, Date.now());
    state.drawLast = Math.max(state.drawLast ?? 0, drawSeq(next));
    // 有抽獎要顯示（含揭曉）而舞台停在別的場景：切過去，不然得獎者公布了舞台卻沒畫面
    const toDraw = drawNeedsScene(next, state.scene);
    state.drawAt = Date.now();
    if (next !== null) await this.ensureAlarm(state.drawAt + DRAW_KEEP_MS + 1000);
    if (toDraw) {
      state.scene = 'draw';
      state.seq += 1;
    }
    await this.ctx.storage.put('state', state);
    // 抽獎的內容只給控台與舞台；遮名時舞台拿到遮好的
    for (const role of DRAW_ROLES) this.broadcastLocal({ t: 'draw', d: drawFor(role, state.draw), last: state.drawLast }, [role]);
    if (toDraw) await this.broadcast(state, { t: 'scene', seq: state.seq, s: state.scene });
    return true;
  }

  /** 舞台現在停在哪一輪抽獎（轉動中或已揭曉）；選好還沒抽、沒有抽獎時是 null。 */
  async drawShowing(eventId: string): Promise<string | null> {
    const state = await this.ensureState(eventId);
    return state.eventId === eventId ? drawOnStage(state.draw) : null;
  }

  /** 遮名的設定改過幾次：查資料庫的期間又改了，就不用查到的舊答案 */
  private maskTurn = 0;

  /** 這場活動的得獎者要不要遮名（沒設定過是不遮）。問不到（逾時、連不上）回 null，呼叫的地方要當作要遮。 */
  private async wantsMask(eventId: string): Promise<boolean | null> {
    try {
      return (await this.db<boolean>("select coalesce(look->'winner'->>'mask', '') = 'true' as v from app.event_look($1)", [eventId])) !== false;
    } catch (e) {
      this.report('winner_mask', e);
      return null;
    }
  }

  /** 主辦改了遮名（API 在資料庫寫好之後呼叫）：正在顯示的抽獎馬上照新的設定重送給舞台。 */
  async maskChanged(eventId: string, mask: boolean): Promise<void> {
    const turn = ++this.maskTurn;
    // 要遮：馬上遮。要露出全名：先向資料庫確認現在真的不遮；連改兩次、通知晚到時，舊的那一則不會把姓名露出來。問不到就維持原樣
    if (!mask && ((await this.wantsMask(eventId)) !== false || turn !== this.maskTurn)) return;
    await this.applyMask(eventId, mask);
  }
  private async applyMask(eventId: string, mask: boolean): Promise<void> {
    const state = await this.load();
    if (!state || state.eventId !== eventId || !state.draw || state.draw.phase === 'ready' || state.draw.mask === mask) return;
    state.draw = { ...state.draw, mask };
    await this.ctx.storage.put('state', state);
    this.broadcastLocal({ t: 'draw', d: drawFor('stage', state.draw), last: state.drawLast }, ['stage']);
  }

  /** 分片房間第一次有參加者連上時登記，回傳目前狀態。 */
  async joinShard(eventId: string, shard: number): Promise<RoomSnapshot> {
    const state = await this.ensureState(eventId);
    if (state.eventId !== eventId) throw new Error('活動不符');
    const shards = state.shards ?? [];
    if (!shards.includes(shard)) {
      state.shards = [...shards, shard].sort((a, b) => a - b);
      await this.ctx.storage.put('state', state);
    }
    return this.snapOf(state);
  }

  private snapOf(state: RoomState): RoomSnapshot {
    return { seq: state.seq, scene: state.scene, quiz: quizWindow(state.quiz) ?? partyWindow(state.party), view: state.quiz ? quizView(state.quiz, state.eventId, 'attendee') : null, ...(state.party ? { party: partyView(state.party, 'attendee'), /* 結束的那一場不能影響之後的問答：可作答人數會只算到贏家 */ alive: partyLive(state.party) ? state.party.alive : null } : {}), ...(state.offline ? { offline: true } : {}), ...(state.open ? { open: true as const } : {}), ...(state.photo !== undefined ? { photo: state.photo } : {}) };
  }

  /** 結束了、又重新打開：控台重讀一次，最上面的階段和中間的畫面跟著換。 */
  async phaseChanged(eventId: string): Promise<void> {
    const state = await this.ensureState(eventId).catch(() => null);
    if (!state || state.eventId !== eventId) return;
    this.broadcastLocal({ t: 'control', epoch: state.control?.epoch ?? 0 }, ['console']);
  }

  /**
   * 開放報到了（API 或每分鐘的排程在資料庫寫好之後呼叫）：告訴等在頁面上的手機。
   * 記在房間裡：剛好在這時候才連上（或重連）的手機，連上時也拿得到，所以還沒有人連過的房間也要先記下來。
   * 有分片沒送到就不算完成，下一分鐘排程再通知時重送；都送到了之後的重複通知略過。
   */
  async checkinOpened(eventId: string): Promise<void> {
    // 活動已經整場刪除：房間不能因為晚到的通知又建起來
    const state = await this.ensureState(eventId).catch(() => null);
    if (!state || state.eventId !== eventId || state.openTold) return;
    state.open = true;
    // 控台重讀一次：最上面的階段換成正式、抽獎解鎖
    this.broadcastLocal({ t: 'control', epoch: state.control?.epoch ?? 0 }, ['console']);
    state.seq += 1;
    await this.ctx.storage.put('state', state);
    const got = await this.broadcast(state, { t: 'checkin.open' }, false);
    if ([...got.values()].includes(null)) return;
    state.openTold = true;
    await this.ctx.storage.put('state', state);
  }

  // 問答 ----------------------------------------------------------------------------

  /** 排進問答的佇列：一次只做一件事。 */
  private queueQuiz<T>(work: () => Promise<T>): Promise<T> {
    const run = this.quizChain.then(work, work);
    this.quizChain = run.catch(() => undefined);
    return run;
  }

  /**
   * 開始一場問答（API 已經確認過控台的身分）：在問答佇列裡決定，同一時間只會開一場。
   * 沒有在跑才請資料庫建場次（抄下題目），然後進大廳、舞台切到問答。同一個請求重送回同一場。
   */
  quizStart(eventId: string, req: StartRequest): Promise<QuizStartResult> {
    return this.queueQuiz(async () => {
      const state = await this.ensureState(eventId);
      if (state.eventId !== eventId) return { ok: false, code: 'quiz_state' };
      if (partyLive(state.party)) return { ok: false, code: 'party_live' };
      const out = await decideStart(currentGame(state.quiz, state.team), req, () =>
        // room_gate 和建場次同一筆交易：這一瞬間被接手或切到離線就不建
        this.db<DbGame>('with g as materialized (select app.room_gate($1, $4) as e) select app.quiz_game_start($1, $2, $3, $4, $5, $6, $7::jsonb, $8) as v from g',
          [eventId, req.user, req.quiz, req.epoch, req.request, req.mode, req.teams ? JSON.stringify(req.teams) : null, req.top]));
      if (!out.ok || !out.begin) return out.ok ? { ok: true, game: out.game } : out;
      const g = out.begin;
      // 上一場（不管哪種模式）已經結束：收起來，舞台只顯示新的這一場
      if (g.mode === 'stage') {
        state.team = { game: g.game, request: req.request, name: g.name, questions: g.questions, flow: newTeamFlow(g.questions.length, g.teams ?? [], teamGameOf(g.questions[0]?.kind) !== undefined) };
        state.quiz = null;
        delete state.teamEndedAt;
      } else {
        state.quiz = { game: g.game, request: req.request, name: g.name, questions: g.questions, flow: newFlow(g.questions.length, state.quizRound ?? 0), top: g.top };
        state.team = null;
      }
      state.quizCounts = {};
      state.quizWaiting = null;
      delete state.quizEndedAt;
      this.collected = null;
      this.lastStandings = null;
      this.standingsVer += 1;
      // 開場就是要給人看，會掀開全黑；救場要操作的人自己收起，轉動中的抽獎也不蓋掉（和 quizOnStage 同一套規則）
      if (state.scene === 'quiz' || quizTakesStage(state.scene, state.draw?.phase === 'spinning', true)) {
        state.scene = 'quiz';
        state.seq += 1;
        await this.ctx.storage.put('state', state);
        await this.broadcast(state, { t: 'scene', seq: state.seq, s: state.scene });
      }
      // 分片只收序號比手上新的廣播：問答的內容要用下一個序號，不然會被當成同一則丟掉
      state.seq += 1;
      await this.ctx.storage.put('state', state);
      await this.broadcastQuiz(state);
      this.sendTeamLocal(state);
      return { ok: true, game: g.game };
    });
  }

  /**
   * 控台的指令（API 已經確認過成員資格與主控權）。step 是控台看到的編號，對不上就不做（連點兩下只算一次）。
   * 回傳控台該看到的最新狀態。
   */
  quizCommand(eventId: string, game: string, cmd: QuizCommand, step: number, epoch: number, total?: number): Promise<QuizCommandResult> {
    return this.queueQuiz(async () => {
      const state = await this.load();
      const rq = state?.eventId === eventId ? state.quiz : null;
      if (!state || !rq || rq.game !== game) return { ok: false, error: 'no_game' } as const;
      const view = () => quizView(state.quiz!, eventId, 'console', this.answeredCount(state.quiz!), this.phonesNowOf(state.quiz!));
      await this.settleEdit(state, rq);
      // 剛加了題或刪了題：「頒獎台」會變成「出第 N 題」，照舊畫面按的不算
      if (total !== undefined && total !== rq.flow.total) return { ok: false, error: 'stale', view: view() } as const;
      // 進頒獎台時決定要揭曉哪幾個名次（完整排名裡有人的第 1 到 3 名）
      const next = applyCommand(rq.flow, cmd, step, Date.now(), podiumTiers((rq.podium ?? rq.board ?? []).map((r) => r.r)));
      if (typeof next === 'string') return { ok: false, error: next, view: view() } as const;
      // API 確認主控之後，這個指令可能在佇列裡排到接手或切換離線的後面：真的要執行前再向資料庫確認一次。
      // 作廢會寫資料庫，確認和作廢放在同一筆交易（見下面 quiz_void_held）。
      const blocked = cmd === 'void'
        ? await this.roomGate(eventId, epoch, 'select app.quiz_void_held($1, $3, $4, $2)', [rq.game, rq.flow.idx])
        : await this.roomGate(eventId, epoch);
      if (blocked) return { ok: false, error: blocked, view: view() } as const;
      // 作廢要先寫進資料庫（分數由資料庫加總），再重算排行榜；兩樣都成功才改房間的狀態。
      // 任一樣失敗就丟出去（控台看到「請再按一次」）：再按一次時資料庫的作廢不會重複，排行榜會重算。
      let st: Standings | null = null;
      if (cmd === 'void') {
        st = await this.db<Standings>('select app.quiz_standings($1, $2, $3) as v', [eventId, rq.game, rq.flow.idx]);
        rq.board = boardOf(st, rq.top);
        ({ rows: rq.podium, more: rq.podiumMore } = podiumOf(st));
        this.lastStandings = { game: rq.game, idx: rq.flow.idx, st };
        this.standingsVer += 1;
      }
      const results = sendsResults(cmd, rq.flow.phase, next.phase);
      rq.flow = next;
      // 舞台的排行回到原本的畫面：往下走了，或作廢之後剛才的平均分已經不準
      clearRank(rq);
      state.seq += 1;
      if (next.phase === 'ended') state.quizEndedAt = Date.now();
      await this.ctx.storage.put('state', state);
      await this.broadcastQuiz(state);
      if (cmd === 'next' && next.phase !== 'ended') await this.quizOnStage(state, false);
      await this.armQuiz(state);
      if (results) await this.sendResults(state).catch((e) => this.logQuiz('results_failed', e));
      if (next.phase === 'ended') await this.endQuiz(state);
      return { ok: true, view: view() } as const;
    });
  }

  /** 這一場現在的題目（含正解，只給主控的控台）與已經出過幾題。 */
  quizQuestions(eventId: string, game: string, epoch: number): Promise<QuizQuestions | 'control_lost' | 'event_offline' | null> {
    return this.queueQuiz(async () => {
      const s = await this.load();
      const g = s?.eventId === eventId ? [s.quiz, s.team].find((x) => x?.game === game) : null;
      if (!s || !g) return null;
      await this.settleEdit(s, g);
      // 排隊的時候主控可能換了人：正解要交出去之前再確認一次
      const refused = await this.roomGate(eventId, epoch);
      if (refused) return refused;
      return { questions: g.questions, fixed: fixedCount(g.flow), rev: questionsRev(g.questions) };
    });
  }

  /**
   * 問答進行中改還沒出的題目（API 已經確認過成員資格與主控權，題目也檢查過）。
   * 在問答佇列裡做，不會和「下一題」同時發生；資料庫成功了才換房間的。大螢幕與手機的畫面不動，只有總題數會變。
   * rev 是控台手上那一版的記號：對不上（剛存過別的、另一個視窗改過）就不收，免得拿舊的清單蓋掉新的。
   */
  quizEdit(eventId: string, game: string, fixed: number, rest: Question[], user: string, epoch: number, rev: string): Promise<QuizEditResult> {
    return this.queueQuiz(async () => {
      const state = await this.load();
      const g = state?.eventId === eventId ? [state.quiz, state.team].find((x) => x?.game === game) : null;
      if (!state || !g) return { ok: false, error: 'no_game' } as const;
      await this.settleEdit(state, g);
      const next = editRest(g.questions, g.flow, fixed, rest, () => crypto.randomUUID());
      if (next !== 'stale' && next !== 'bad_state' && questionsRev(g.questions) !== rev) return { ok: false, error: 'changed' } as const;
      if (typeof next === 'string') return { ok: false, error: next } as const;
      // 先記下要改成什麼再寫資料庫：沒等到回應、或房間剛好重啟，下一個動作之前會先把這一次做完（settleEdit）
      g.edit = { questions: next, fixed, user, epoch };
      await this.ctx.storage.put('state', state);
      const refused = await this.saveEdit(state, g, false);
      return refused ? { ok: false, error: refused } as const : { ok: true, questions: next, fixed, rev: questionsRev(next) } as const;
    });
  }

  /** 上一次改題沒有等到資料庫的回應：先問清楚存了沒（還沒存、主控也沒換人就存），房間和資料庫的題目才會一樣。資料庫還是連不上就丟出去，不往下走。 */
  private async settleEdit(state: RoomState, g: RoomQuiz | RoomTeam): Promise<void> {
    if (g.edit) await this.saveEdit(state, g, true);
  }

  /**
   * 把 g.edit 寫進資料庫，成功了換掉房間的題目。回傳資料庫明白拒絕的原因；不知道成功沒有就丟出去，g.edit 留著。
   * settle：補做上一次的。資料庫早就存了的話，主控換了人也算數；還沒存的照樣要通過當時那個主控的檢查，換人了就作廢。
   */
  private async saveEdit(state: RoomState, g: RoomQuiz | RoomTeam, settle: boolean): Promise<Exclude<QuizEditResult, { ok: true }>['error'] | null> {
    const e = g.edit!;
    const team = state.team === g ? state.team : null;
    const flow = team ? resizeTeam(team.flow, e.questions.length) : null;
    let refused: Exclude<QuizEditResult, { ok: true }>['error'] | null;
    try {
      refused = await this.roomGate(state.eventId, e.epoch, 'select app.quiz_game_edit($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9) as v',
        [e.user, g.game, e.fixed, JSON.stringify(g.questions), JSON.stringify(e.questions), flow ? JSON.stringify(flow) : null, settle]);
    } catch (err) {
      const code = /fafa:(quiz_state|quiz_not_found|bad_question)/.exec(String((err as Error)?.message ?? err))?.[1];
      if (!code) throw err;
      refused = code === 'quiz_state' ? 'behind' : code === 'quiz_not_found' ? 'no_game' : 'bad_question';
    }
    // 從這裡到寫入之間不能再有任何等待：計時的那一邊會換掉 flow
    delete g.edit;
    if (!refused) {
      g.questions = e.questions;
      if (team) team.flow = flow!;
      else (g as RoomQuiz).flow = { ...(g as RoomQuiz).flow, total: e.questions.length };
      state.seq += 1;
    }
    await this.ctx.storage.put('state', state);
    if (refused) return refused;
    if (team) this.sendTeamLocal(state);
    else this.sendQuizLocal(state);
    return null;
  }

  /**
   * 舞台換一種排行：個人、各桌平均、各部門平均；null 是原本的畫面（API 已經確認過成員資格與主控權）。
   * 只換控台與舞台看到的，不動流程、步驟編號與分數，手機也不會收到。
   * 平均分要用的資料按了才讀，而且在問答佇列外面讀：出題、計分、下一步都不必等它。
   * 讀的期間又按了別的排行：以最後按的為準，慢回來的丟掉。問答往下走了或有題目作廢（步驟編號變了）也不換，
   * 不會把舊的平均分放上舞台。換上去之前再向資料庫確認一次主控沒有換人、沒有切到離線。
   * 有抽獎還沒揭曉時不換：換了會把轉動中的抽獎切走。
   */
  async quizShow(eventId: string, game: string, by: RankView | null, epoch: number): Promise<QuizShowResult> {
    const turn = ++this.showTurn;
    const step = (await this.load())?.quiz?.flow.step;
    /** 現在能不能換：可以就回傳房間的狀態，不行就是原因 */
    const check = async (): Promise<RoomState | Extract<QuizShowResult, { ok: false }>['error']> => {
      const s = await this.load();
      if (!s?.quiz || s.eventId !== eventId || s.quiz.game !== game) return 'no_game';
      if (!RANK_PHASES.includes(s.quiz.flow.phase) || s.quiz.flow.step !== step) return 'bad_state';
      return s.draw?.phase === 'spinning' ? 'draw_pending' : s;
    };
    const before = await check();
    if (typeof before === 'string') return { ok: false, error: before };
    let board: GroupBoard | null = null;
    if (by === 'table' || by === 'dept') {
      try {
        board = groupBoard(await this.db<GroupPlayer[]>('select app.quiz_groups($1, $2, $3) as v', [eventId, game, by]));
      } catch (e) {
        if (/fafa:table_clash/.test(String((e as Error)?.message ?? e))) return { ok: false, error: 'table_clash' };
        throw e;
      }
    }
    return this.queueQuiz(async () => {
      if (turn === this.showTurn) {
        const blocked = await this.roomGate(eventId, epoch);
        if (blocked) return { ok: false, error: blocked } as const;
      }
      const state = await check();
      if (typeof state === 'string') return { ok: false, error: state } as const;
      // 從這裡到寫入之間不能再有任何等待
      const rq = state.quiz!;
      const view = () => quizView(rq, eventId, 'console', this.answeredCount(rq));
      if (turn !== this.showTurn) return { ok: true, view: view() } as const;
      clearRank(rq);
      if (by) rq.by = by;
      if (board) { rq.groups = board.rows; rq.groupsMore = board.more; }
      await this.ctx.storage.put('state', state);
      this.sendQuizLocal(state);
      await this.quizOnStage(state, true);
      return { ok: true, view: view() } as const;
    });
  }

  /**
   * 舞台停在別的場景（例如剛頒完獎）：切回問答，按了才看得到。有抽獎還沒揭曉時不切，免得把轉動中的抽獎蓋掉。
   * 救場是操作的人蓋上的，要他自己收起；全黑只有換排行（show）才掀開，出題、公布、計分不會。
   */
  private async quizOnStage(state: RoomState, show: boolean): Promise<void> {
    if (quizTakesStage(state.scene, state.draw?.phase === 'spinning', show)) await this.toScene(state, 'quiz');
  }

  /**
   * 舞台模式的指令（API 已經確認過成員資格與主控權）。step 是控台看到的編號，對不上就不做。
   * 計分、加減分、結束先寫進資料庫（整份進度），成功了才改房間的狀態；失敗就丟出去，控台看到「請再按一次」。
   */
  teamCommand(eventId: string, game: string, command: TeamCommand, step: number, user: string, epoch: number, total?: number): Promise<TeamCommandResult> {
    return this.queueQuiz(async () => {
      const state = await this.load();
      const rt = state?.eventId === eventId ? state.team : null;
      if (!state || !rt || rt.game !== game) return { ok: false, error: 'no_game' } as const;
      await this.settleEdit(state, rt);
      if (total !== undefined && total !== rt.flow.total) return { ok: false, error: 'stale', view: teamView(rt, eventId, 'console') } as const;
      const next = applyTeamCommand(rt.flow, command, step, (i) => TEAM_POINTS[rt.questions[i]!.points], Date.now());
      if (typeof next === 'string') return { ok: false, error: next, view: teamView(rt, eventId, 'console') } as const;
      const ended = next.phase === 'ended';
      // 不寫資料庫的「下一步」：執行前向資料庫確認沒有被接手、沒有切到離線（要寫的在下面和寫入同一筆交易確認）
      if (!(command.cmd !== 'next' || ended)) {
        const blocked = await this.roomGate(eventId, epoch);
        if (blocked) return { ok: false, error: blocked } as const;
      }
      if (command.cmd !== 'next' || ended) {
        let saved: { state: unknown } | null;
        try {
          // 整份進度（含步驟編號）寫進資料庫；資料庫同時再確認一次成員、主控權、活動狀態
          saved = await this.db<{ state: unknown } | null>('with g as materialized (select app.room_gate($1, $4) as e) select app.quiz_team_save($1, $2, $3, $4, $5::jsonb, $6) as v from g',
            [eventId, game, user, epoch, JSON.stringify(next), ended]);
        } catch (e) {
          const code = /fafa:(control_lost|event_closed|event_offline|not_member|quiz_not_found|quiz_state)/.exec(String((e as Error)?.message ?? e))?.[1];
          if (code === 'control_lost' || code === 'event_closed' || code === 'event_offline') return { ok: false, error: code } as const;
          if (code === 'not_member') return { ok: false, error: 'control_lost' } as const;
          if (code === 'quiz_not_found') return { ok: false, error: 'no_game' } as const;
          if (code === 'quiz_state') return { ok: false, error: 'bad_state', view: teamView(rt, eventId, 'console') } as const;
          throw e;
        }
        if (saved) {
          // 資料庫的進度比房間新（房間重啟時丟了最後一次狀態，或上一次寫成功但沒收到回應）：接上資料庫的，請操作者看過再按
          if (isTeamFlow(saved.state, rt.flow.teams.length, rt.flow.total)) {
            rt.flow = saved.state;
            state.seq += 1;
            await this.ctx.storage.put('state', state);
            this.sendTeamLocal(state);
          }
          return { ok: false, error: 'stale', view: teamView(rt, eventId, 'console') } as const;
        }
      }
      rt.flow = next;
      if (ended) state.teamEndedAt = Date.now();
      state.seq += 1;
      await this.ctx.storage.put('state', state);
      this.sendTeamLocal(state);
      // 加減分只是改數字，不換畫面
      if (command.cmd !== 'adjust' && !ended) await this.quizOnStage(state, false);
      if (ended) await this.ensureAlarm(state.teamEndedAt! + DRAW_KEEP_MS + 1000);
      return { ok: true, view: teamView(rt, eventId, 'console') } as const;
    });
  }

  private sendTeamLocal(state: RoomState): void {
    const rt = state.team;
    for (const role of QUIZ_ROLES) {
      this.broadcastLocal({ t: 'team', v: rt ? teamView(rt, state.eventId, role as 'console' | 'stage') : null }, [role]);
    }
  }

  /** 分片回報這一題已經收到幾個答案（每寫一批、作答中有人連上或離線時回報），順便帶那一片連著、還沒作答的人數與回報的時間。 */
  async quizCount(eventId: string, shard: number, round: number, n: number, waiting?: number, at = 0): Promise<void> {
    const state = await this.load();
    if (!state || state.eventId !== eventId || (state.quiz?.flow.round !== round && state.party?.flow.round !== round)) return;
    const counts = (state.quizCounts ??= {});
    const old = counts[shard];
    const more = noteWaiting(state.quizWaiting, round, shard, waiting, at);
    if (old && old[0] === round && old[1] >= n) { if (!more) return; } else counts[shard] = [round, n];
    this.sendCountsSoon();
  }

  /** 人數合併起來，最多每 COUNT_EVERY_MS 送一次給控台與舞台。 */
  private sendCountsSoon(): void {
    this.countTimer ??= setTimeout(() => {
      this.countTimer = null;
      const s = this.state;
      if (!s || (!s.quiz && !s.party)) return;
      if (partyLive(s.party)) this.sendPartyLocal(s); else this.sendQuizLocal(s);
      // 合併成每半秒存一次
      this.ctx.storage.put('state', s).catch((e) => this.logQuiz('count_save_failed', e));
    }, COUNT_EVERY_MS);
  }

  /** 這一題現在可以作答的人數（已作答＋連著還沒作答）；不知道是 undefined。 */
  private phonesNowOf(rq: RoomQuiz): number | undefined {
    return phonesTotal(this.state?.quizWaiting, rq.flow.round, this.answeredCount(rq));
  }

  private answeredCount(rq: RoomQuiz): number { return this.countOf(rq.flow.round); }
  /** 這一次出題已經收到幾個答案 */
  private countOf(round: number): number {
    let n = 0;
    for (const [r, c] of Object.values(this.state?.quizCounts ?? {})) if (r === round) n += c;
    return n;
  }

  /** 計時到了自己前進：預備 → 作答中 → 時間到 → 收答案計分 → 截止。由 alarm 呼叫。 */
  private advanceQuiz(): Promise<void> {
    return this.queueQuiz(async () => {
      const state = await this.load();
      const rq = state?.quiz;
      if (!state || !rq) return;
      const now = Date.now();
      const ticked = tickFlow(rq.flow, now, (i) => rq.questions[i]!.limit);
      if (ticked) {
        // 新的一題開始作答：上一題的統計到這時才清掉（取消倒數時還看得到）
        if (ticked.phase === 'open' && rq.flow.phase !== 'open') {
          rq.dist = undefined;
          rq.missing = undefined;
          rq.took = undefined;
          this.collected = null;
          for (const [k, [r]] of Object.entries(state.quizCounts ?? {})) if (r < ticked.round) delete state.quizCounts![k];
        }
        rq.flow = ticked;
        if (ticked.round !== (state.quizRound ?? 0)) state.quizRound = Math.max(state.quizRound ?? 0, ticked.round);
        state.seq += 1;
        await this.ctx.storage.put('state', state);
        await this.broadcastQuiz(state);
        return;
      }
      const due = flowDueAt(rq.flow);
      if (rq.flow.phase === 'closing' && due !== null && now >= due) await this.collectAndScore(state, rq, due);
      else if (rq.flow.phase === 'ended' && !rq.endSynced) await this.endQuiz(state);
    });
  }

  /**
   * 向每一片收這一次出題的答案（問答與團康遊戲共用）。有分片沒回應就排好下一次再試，這次回 null；
   * 試了幾次還是沒有，就用收到的，missing 是少了幾片。
   */
  private async gather(state: RoomState, round: number, end?: number): Promise<{ c: NonNullable<EventRoom['collected']>; missing: number } | null> {
    if (this.collected?.round !== round) this.collected = { round, rows: new Map(), tries: 0, since: Date.now(), slowest: 0 };
    const c = this.collected;
    const got = c.rows;
    const asked = Date.now();
    const ask = (state.shards ?? []).filter((i) => !got.has(i));
    const results = await Promise.allSettled(ask.map((i) => {
      const stub = this.env.ROOM_SHARD.get(this.env.ROOM_SHARD.idFromName(`${state.eventId}:${i}`), { locationHint: 'apac' });
      return withTimeout(stub.collect(state.eventId, i, round, end), FANOUT_TIMEOUT_MS, '分片沒有回應').finally(() => { c.slowest = Math.max(c.slowest, Date.now() - asked); });
    }));
    results.forEach((r, k) => { if (r.status === 'fulfilled') got.set(ask[k]!, r.value); });
    const missing = (state.shards ?? []).filter((i) => !got.has(i)).length;
    if (ask.length > 0) c.tries += 1;
    if (missing > 0 && c.tries < COLLECT_TRIES) {
      await this.ctx.storage.setAlarm(Date.now() + QUIZ_RETRY_MS);
      return null;
    }
    if (missing > 0) this.logQuiz('collect_partial', new Error(`${missing} 片沒有回應`));
    return { c, missing };
  }

  /**
   * 截止：向每一片收這一題的答案，算分寫進資料庫，排行榜算好之後才進「截止」。
   * 有分片沒回應就等一下再向那幾片要（已經收到的留著）；試了幾次還是沒有，就用收到的先算，控台會看到少了幾片。
   */
  private async collectAndScore(state: RoomState, rq: RoomQuiz, due: number): Promise<void> {
    const f = rq.flow;
    const q = rq.questions[f.idx]!;
    const gathered = await this.gather(state, f.round);
    if (!gathered) return;
    const { c, missing } = gathered;
    const got = c.rows;
    // 寫資料庫失敗會整段再來一次：收齊的時間記第一次的，重試算在寫資料庫那一段
    const collectedAt = c.all ??= Date.now();
    let recordedAt = collectedAt;
    try {
      const scored = scoreAnswers([...got.values()].flat(), q, f.at!, f.end!);
      rq.dist = await this.db<number[]>('select app.quiz_record($1, $2, $3, $4::jsonb) as v', [state.eventId, rq.game, f.idx, JSON.stringify(scored)]);
      recordedAt = Date.now();
      const st = await this.db<Standings>('select app.quiz_standings($1, $2, $3) as v', [state.eventId, rq.game, f.idx]);
      rq.board = boardOf(st, rq.top);
      ({ rows: rq.podium, more: rq.podiumMore } = podiumOf(st));
      this.lastStandings = { game: rq.game, idx: f.idx, st };
      this.standingsVer += 1;
    } catch (e) {
      this.logQuiz('record_failed', e);
      await this.ctx.storage.setAlarm(Date.now() + QUIZ_RETRY_MS);
      return;
    }
    const done = Date.now();
    rq.took = { late: c.since - due, collect: collectedAt - c.since, slowest: c.slowest, tries: c.tries, record: recordedAt - collectedAt, standings: done - recordedAt, total: done - due };
    // 正式活動也留一筆：只有數字，沒有姓名
    console.log(JSON.stringify({ at: 'quiz_closed', event: state.eventId, idx: f.idx, shards: (state.shards ?? []).length, answers: got.size > 0 ? [...got.values()].reduce((n, r) => n + r.length, 0) : 0, ...rq.took }));
    this.collected = null;
    rq.missing = missing > 0 ? missing : undefined;
    rq.flow = closeFlow(rq.flow);
    state.seq += 1;
    await this.ctx.storage.put('state', state);
    await this.broadcastQuiz(state);
  }

  /**
   * 每個人這一題的結果送到自己的手機（作廢之後再送一次）。沒有任何作答紀錄的人也收到「沒有作答、+0」。
   * 有分片送不到就再送一次。
   */
  private async sendResults(state: RoomState): Promise<void> {
    const rq = state.quiz;
    if (!rq || rq.flow.idx < 0) return;
    const idx = rq.flow.idx;
    const st = await this.standingsOf(state.eventId, rq.game, idx);
    const list = resultsOf(st, rq.game, idx);
    const none = { game: rq.game, idx, ok: null, p: 0, s: 0, r: null, voided: st.voided.includes(idx) };
    let todo = state.shards ?? [];
    for (let attempt = 0; attempt < 2 && todo.length > 0; attempt++) {
      const res = await Promise.allSettled(todo.map((i) => {
        const stub = this.env.ROOM_SHARD.get(this.env.ROOM_SHARD.idFromName(`${state.eventId}:${i}`), { locationHint: 'apac' });
        return withTimeout(stub.notifyResults(list, none), FANOUT_TIMEOUT_MS, '分片沒有回應');
      }));
      todo = todo.filter((_, k) => res[k]!.status === 'rejected');
    }
    if (todo.length > 0) this.logQuiz('results_partial', new Error(`${todo.length} 片沒送到`));
  }

  /** 這一題之後的累計：記憶體裡有就用，沒有才問資料庫（同時好幾個人要也只問一次）。 */
  private standingsOf(eventId: string, game: string, idx: number): Promise<Standings> {
    const cached = this.lastStandings;
    if (cached && cached.game === game && cached.idx === idx) return Promise.resolve(cached.st);
    const ver = this.standingsVer;
    const loading = this.standingsLoad;
    if (loading && loading.game === game && loading.idx === idx && loading.ver === ver) return loading.p;
    const p = this.db<Standings>('select app.quiz_standings($1, $2, $3) as v', [eventId, game, idx]).then((st) => {
      if (this.standingsVer === ver) this.lastStandings = { game, idx, st };
      return st;
    }).finally(() => { if (this.standingsLoad?.p === p) this.standingsLoad = null; });
    this.standingsLoad = { game, idx, ver, p };
    return p;
  }

  /**
   * 分片呼叫：參加者重新連上時，他最後一題的結果（對錯、得分、總分、名次）。
   * 只在公布答案之後到結束之間有；沒有作答紀錄的人是「沒有作答、+0」。
   */
  async quizResultFor(eventId: string, attendeeId: string): Promise<QuizResult | null> {
    const state = await this.load();
    const rq = state?.eventId === eventId ? state.quiz : null;
    if (!rq || !['reveal', 'board', 'podium', 'ended'].includes(rq.flow.phase) || rq.flow.done.length === 0) return null;
    const f = rq.flow;
    // 提前結束時目前這一題可能還沒出（停在預備倒數）：用最後計過分的那一題
    const idx = f.done.includes(f.idx) ? f.idx : Math.max(...f.done);
    const st = await this.standingsOf(eventId, rq.game, idx);
    let cache = this.resultsCache;
    if (!cache || cache.st !== st || cache.game !== rq.game || cache.idx !== idx) {
      cache = { st, game: rq.game, idx, by: new Map(resultsOf(st, rq.game, idx).map((r) => [r.a, r])) };
      this.resultsCache = cache;
    }
    const mine = cache.by.get(attendeeId);
    if (!mine) return { game: rq.game, idx, ok: null, p: 0, s: 0, r: null, voided: st.voided.includes(idx) };
    const { a: _a, ...result } = mine;
    return result;
  }

  private async endQuiz(state: RoomState): Promise<void> {
    const rq = state.quiz;
    if (!rq || rq.endSynced) return;
    try {
      await this.db('select app.quiz_game_end($1, $2)', [state.eventId, rq.game]);
      rq.endSynced = true;
      state.quizEndedAt ??= Date.now();
      await this.ctx.storage.put('state', state);
      // 答案都已經寫進資料庫：分片暫存的作答紀錄清掉（個資不留副本；清不掉的下一場收答案時也會清）
      await Promise.allSettled((state.shards ?? []).map((i) => {
        const stub = this.env.ROOM_SHARD.get(this.env.ROOM_SHARD.idFromName(`${state.eventId}:${i}`), { locationHint: 'apac' });
        return withTimeout(stub.purgeAnswers(state.eventId, i, rq.flow.round), FANOUT_TIMEOUT_MS, '分片沒有回應');
      }));
    } catch (e) {
      this.logQuiz('end_failed', e);
      await this.ensureAlarm(Date.now() + 5_000);
    }
  }

  // 團康遊戲 --------------------------------------------------------------------------
  // 和問答同一個佇列、同一套作答與收答案；出題的編號也接著數，答案不會對到別的遊戲。

  private partyViewOf(state: RoomState, rp: RoomParty, role: RoomRole): PartyView {
    const n = this.countOf(rp.flow.round);
    return partyView(rp, role === 'console' ? 'console' : 'stage', n, phonesTotal(state.quizWaiting, rp.flow.round, n), this.shakeLive(rp));
  }

  /** 抖抖樂進行中：每個人搖了幾下、坐哪一桌。只放記憶體，房間重啟後下一秒分片會再送來。 */
  private shaking: { game: string; round: number; n: Map<string, number>; people: PartySeat[] | null; loading?: true } | null = null;
  private shakeLive(rp: RoomParty): ShakeRow[] | undefined {
    const s = this.shaking;
    if (!byTable(rp.kind) || rp.flow.phase === 'lobby' || rp.flow.phase === 'ready' || !s?.people || s.game !== rp.game || s.round !== rp.flow.round) return undefined;
    return rankTables(s.n, s.people, rp.opts.avg);
  }
  private shakingOf(state: RoomState, rp: RoomParty): NonNullable<EventRoom['shaking']> {
    let s = this.shaking;
    if (!s || s.game !== rp.game || s.round !== rp.flow.round) s = this.shaking = { game: rp.game, round: rp.flow.round, n: new Map(), people: null };
    if (!s.people && !s.loading) {
      const mine = s;
      mine.loading = true;
      this.db<PartySeat[]>('select app.party_tables($1) as v', [state.eventId])
        .then((v) => { mine.people = v; this.sendCountsSoon(); }, (e: unknown) => this.logQuiz('party_tables_failed', e)).finally(() => { delete mine.loading; });
    }
    return s;
  }
  /** 分片每秒送來：這一片每個人到現在搖了幾下。 */
  async partyShakes(eventId: string, shard: number, round: number, list: [string, number][], waiting?: number, at = 0): Promise<void> {
    const state = await this.load();
    const rp = state?.eventId === eventId ? state.party : null;
    if (!state || !rp || !byTable(rp.kind) || rp.flow.round !== round || !['open', 'closing'].includes(rp.flow.phase)) return;
    const s = this.shakingOf(state, rp);
    for (const [a, n] of list) s.n.set(a, Math.max(s.n.get(a) ?? 0, n));
    (state.quizCounts ??= {})[shard] = [round, Math.max(list.length, state.quizCounts[shard]?.[0] === round ? state.quizCounts[shard]![1] : 0)];
    noteWaiting(state.quizWaiting, round, shard, waiting, at);
    this.sendCountsSoon();
  }

  /** 開始一場遊戲（API 已經確認過控台的身分）。問答或別的遊戲還在進行就不開。同一個請求重送回同一場。 */
  partyStart(eventId: string, req: PartyStart): Promise<QuizStartResult> {
    return this.queueQuiz(async () => {
      const state = await this.ensureState(eventId);
      if (state.eventId !== eventId) return { ok: false, code: 'party_state' };
      const old = state.party;
      if (old && partyLive(old)) return old.request === req.request ? { ok: true, game: old.game } : { ok: false, code: 'party_live' };
      const other = currentGame(state.quiz, state.team);
      if (other && !other.ended) return { ok: false, code: 'quiz_running' };
      // 上一場的贏家還沒寫進資料庫：先寫好才能開，不然就蓋掉了，再也不能頒獎
      if (old && !old.endSynced) { await this.endParty(state, old); if (!old.endSynced) return { ok: false, code: 'party_saving' }; }
      let g: { game: string; status: string; here: number };
      // 分桌比賽：已經報到的人一個桌次都沒有就比不了，先說清楚
      if (byTable(req.kind) && (await this.db<PartySeat[]>('select app.party_tables($1) as v', [eventId])).length === 0) return { ok: false, code: 'party_no_tables' };
      // 更新前就開著的舞台頁不認得新的遊戲，畫面會壞掉：先請人重新整理。剛連上還沒回報的不擋
      if (req.kind === 'song' && this.stagesNow().some((s) => s && (s.p ?? 0) < 1)) return { ok: false, code: 'party_old_stage' };
      // 前奏搶答：歌在舞台那台電腦上，缺一首現場就會沒聲音
      const songs = req.kind === 'song' ? this.songsNow(state) : [];
      const list = req.kind === 'song' ? req.opts.songs.flatMap((id) => songs.find((s) => s.id === id) ?? []) : [];
      if (req.kind === 'song' && (list.length === 0 || list.length < req.opts.songs.length)) return { ok: false, code: 'party_songs' };
      // 賓果的卡在開第一個號碼時就定下來：一個人都還沒報到就不開
      if (req.kind === 'bingo' && (await this.db<string[]>('select app.party_here($1, null) as v', [eventId])).length === 0) return { ok: false, code: 'party_nobody' };
      try {
        g = await this.db('with g as materialized (select app.room_gate($1, $4) as e) select app.party_start($1, $2, $3, $4, $5, $6::jsonb) as v from g',
          [eventId, req.user, req.kind, req.epoch, req.request, JSON.stringify(req.opts)]);
      } catch (e) {
        const code = /fafa:([a-z_]+)/.exec(String((e as Error)?.message ?? e))?.[1];
        if (code) return { ok: false, code };
        throw e;
      }
      if (g.status !== 'running' || old?.game === g.game) return { ok: false, code: 'party_state' };
      state.party = { game: g.game, request: req.request, kind: req.kind, opts: req.opts, here: g.here, alive: null, flow: newPartyFlow(state.quizRound ?? 0, choicesOf(req.kind, req.opts, g.here)), ...(req.kind === 'song' ? { song: { list, queue: [], tried: [], got: [] } } : {}) };
      state.quizCounts = {};
      state.quizWaiting = null;
      this.collected = null;
      if (state.scene === 'party' || quizTakesStage(state.scene, state.draw?.phase === 'spinning', true, 'party')) await this.toScene(state, 'party');
      state.seq += 1;
      await this.ctx.storage.put('state', state);
      await this.broadcastParty(state);
      return { ok: true, game: g.game };
    });
  }

  /** 控台的指令。step 是控台看到的編號，對不上就不做。指令裡沒有任何地方可以帶結果進來。 */
  partyCommand(eventId: string, game: string, cmd: PartyCommand, step: number, epoch: number): Promise<PartyCommandResult> {
    return this.queueQuiz(async () => {
      const state = await this.load();
      const rp = state?.eventId === eventId ? state.party : null;
      if (!state || !rp || rp.game !== game) return { ok: false, error: 'no_game' } as const;
      const view = () => this.partyViewOf(state, rp, 'console');
      const f = rp.flow;
      if (step !== f.step) return { ok: false, error: 'stale', view: view() } as const;
      let next: ReturnType<typeof applyParty>;
      if (rp.song) {
        const s = rp.song, ready = f.phase === 'closed' && !!s.who;
        const follow = cmd === 'wrong' && ready ? await this.nextBuzz(eventId, { ...rp, song: { ...s, queue: s.queue.slice(1) } }) : null;
        // 剛有人按、還在等誰最快的時候主持人按了停：照樣算搶到
        const hit = cmd === 'close' && f.phase === 'open' && s.queue.length > 0 ? await this.nextBuzz(eventId, rp) : null;
        const got = cmd === 'right' && ready ? [...s.got.filter((p) => p.a !== s.who!.a), { a: s.who!.a, n: s.who!.n, k: s.who!.k, t: s.who!.t, c: (s.got.find((p) => p.a === s.who!.a)?.c ?? 0) + 1 }] : s.got;
        next = applySong(f, cmd, step, Date.now(), rp.opts, { total: s.list.length, who: ready, next: !!follow?.who, won: got.length, delay: OPEN_DELAY_MS });
        if (typeof next === 'string') return { ok: false, error: next, view: view() } as const;
        const refused = cmd === 'right'
          ? await this.roomGate(eventId, epoch, 'with g as materialized (select app.room_gate($1, $2) as e) select app.party_round($1, $3, $4, $5::jsonb, $6::uuid[]) as v from g',
            [game, f.round, JSON.stringify({ song: s.list[f.no - 1]?.name ?? '', by: s.who!.a }), rankSongs(got).filter((p) => p.r === 1).map((p) => p.a)])
          : await this.roomGate(eventId, epoch);
        if (refused) return { ok: false, error: refused, view: view() } as const;
        s.got = got;
        if (cmd === 'wrong') {
          if (s.who) s.tried.push(s.who.a);
          s.queue = follow?.queue ?? [];
          if (follow?.who) s.who = follow.who; else delete s.who;
          if (follow?.mode) rp.mode = follow.mode;
        }
        if (hit) { s.queue = hit.queue; if (hit.who) { s.who = hit.who; rp.mode = hit.mode!; } }
        if (next.phase === 'ready' || next.phase === 'final' || next.phase === 'ended') { s.queue = []; s.tried = []; delete s.who; }
        if (next.phase !== 'closed') delete s.first;
        if (next.phase === 'open') s.queue = [];
        state.quizRound = Math.max(state.quizRound ?? 0, next.round);
      } else if (rp.kind === 'bingo' && cmd === 'next' && (f.phase === 'lobby' || (f.phase === 'reveal' && !partyDone(f, rp.opts)))) {
        // 按下去才抽號碼，抽完先記下來：資料庫沒回應、再按一次時還是同一個號碼
        if (rp.drawn?.round !== f.round + 1) {
          const refused = await this.roomGate(eventId, epoch);
          if (refused) return { ok: false, error: refused, view: view() } as const;
          const rest = bingoRest(f.called ?? []);
          rp.drawn = { round: f.round + 1, sys: rest[uniformInt(rest.length, secureRandom)]! };
          await this.ctx.storage.put('state', state);
        }
        const n = rp.drawn.sys;
        // 有卡的是開第一個號碼時已經報到的人；之後才來的等下一場，不會一來就因為前面的號碼直接賓果
        const here = [...await this.db<string[]>('select app.party_here($1, $2::uuid[]) as v', [eventId, rp.alive])].sort();
        const { won, near } = bingoJudge(rp.game, here, [...(f.called ?? []), n], rp.opts.lines, rp.won ?? []);
        next = callNumber(f, n, won.length, rp.opts);
        if (typeof next === 'string') return { ok: false, error: next, view: view() } as const;
        const names = won.length > 0 ? await this.db<{ mode: string; rows: NonNullable<RoomParty['winners']> }>('select app.party_names($1, $2::uuid[]) as v', [eventId, won]) : null;
        const refused = await this.roomGate(eventId, epoch, 'with g as materialized (select app.room_gate($1, $2) as e) select app.party_round($1, $3, $4, $5::jsonb, $6::uuid[]) as v from g',
          [game, f.round + 1, JSON.stringify({ n }), won]);
        if (refused) return { ok: false, error: refused, view: view() } as const;
        rp.alive ??= here;
        rp.won = won;
        rp.near = near;
        if (names) { rp.winners = names.rows; rp.mode = names.mode; } else delete rp.winners;
        state.quizRound = Math.max(state.quizRound ?? 0, next.round);
      } else if (rp.kind === 'bingo' && f.phase === 'reveal') {
        // 公布贏家：開號之後被取消報到的人不上榜
        next = applyParty(f, cmd, step, Date.now(), rp.opts);
        if (typeof next === 'string') return { ok: false, error: next, view: view() } as const;
        const was = rp.won ?? [];
        const here = next.phase === 'final' ? new Set(await this.db<string[]>('select app.party_here($1, $2::uuid[]) as v', [eventId, was])) : null;
        const won = here ? was.filter((a) => here.has(a)) : was;
        const fewer = won.length < was.length;
        const refused = fewer && won.length > 0
          ? await this.roomGate(eventId, epoch, 'with g as materialized (select app.room_gate($1, $2) as e) select app.party_round($1, $3, $4, $5::jsonb, $6::uuid[]) as v from g',
            [game, f.round + 1, JSON.stringify({ won: won.length }), won])
          : await this.roomGate(eventId, epoch);
        if (refused) return { ok: false, error: refused, view: view() } as const;
        if (fewer) {
          rp.won = won;
          rp.winners = (await this.db<{ rows: NonNullable<RoomParty['winners']> }>('select app.party_names($1, $2::uuid[]) as v', [eventId, won])).rows;
          // 一個都不剩：不公布，回去繼續開號
          next = won.length > 0 ? { ...next, won: won.length } : { ...f, step: f.step + 1, won: 0 };
        }
      } else if (cmd === 'next' && f.phase === 'closed' && byTable(rp.kind)) {
        next = applyParty(f, cmd, step, Date.now(), rp.opts, 'final');
        if (typeof next === 'string') return { ok: false, error: next, view: view() } as const;
        const refused = await this.roomGate(eventId, epoch, 'with g as materialized (select app.room_gate($1, $2) as e) select app.party_round($1, $3, $4, $5::jsonb, $6::uuid[]) as v from g',
          [game, f.round, JSON.stringify({ rows: rp.rows ?? [] }), []]);
        if (refused) return { ok: false, error: refused, view: view() } as const;
      } else if (cmd === 'next' && f.phase === 'closed') {
        // 答案都收完了，這時才產生系統的拳（號碼）。先記下來：等一下資料庫沒回應、再按一次時還是同一個
        if (rp.drawn?.round !== f.round) {
          const refused = await this.roomGate(eventId, epoch);
          if (refused) return { ok: false, error: refused, view: view() } as const;
          rp.drawn = { round: f.round, sys: uniformInt(f.n, secureRandom) };
          await this.ctx.storage.put('state', state);
        }
        const { round, kept } = settleRound(rp.kind, rp.opts, f.n, rp.picks ?? [], rp.drawn.sys);
        next = applyParty(f, cmd, step, Date.now(), rp.opts, round);
        if (typeof next === 'string') return { ok: false, error: next, view: view() } as const;
        const done = partyDone(next, rp.opts);
        const refused = await this.roomGate(eventId, epoch, 'with g as materialized (select app.room_gate($1, $2) as e) select app.party_round($1, $3, $4, $5::jsonb, $6::uuid[]) as v from g',
          [game, f.round, JSON.stringify({ no: f.no, n: f.n, sys: round.sys, dist: round.dist, left: kept }), done ? kept : []]);
        if (refused) return { ok: false, error: refused, view: view() } as const;
        if (done) {
          const names = await this.db<{ mode: string; rows: NonNullable<RoomParty['winners']> }>('select app.party_names($1, $2::uuid[]) as v', [eventId, kept]);
          rp.winners = names.rows;
          rp.mode = names.mode;
        }
        // 全部淘汰的那一輪不算：留下來的還是原本那些人
        if (!round.void) rp.alive = kept;
        else rp.alive ??= rp.pool ?? null;
        delete rp.pool;
        delete rp.picks;
      } else {
        next = applyParty(f, cmd, step, Date.now(), rp.opts);
        if (typeof next === 'string') return { ok: false, error: next, view: view() } as const;
        const refused = await this.roomGate(eventId, epoch);
        if (refused) return { ok: false, error: refused, view: view() } as const;
      }
      if (f.phase === 'final' && next.phase === 'ended') rp.champs = byTable(rp.kind) ? [] : rp.song ? rankSongs(rp.song.got).filter((p) => p.r === 1).map((p) => p.a) : rp.kind === 'bingo' ? rp.won ?? [] : rp.alive ?? [];
      rp.flow = next;
      state.seq += 1;
      if (next.phase === 'ended') rp.endedAt = Date.now();
      await this.ctx.storage.put('state', state);
      await this.broadcastParty(state);
      if ((cmd === 'next' || next.phase === 'final' || (rp.song && next.phase === 'open')) && next.phase !== 'ended' && quizTakesStage(state.scene, state.draw?.phase === 'spinning', false, 'party')) await this.toScene(state, 'party');
      if (next.phase === 'ended') await this.endParty(state, rp);
      return { ok: true, view: view() } as const;
    });
  }

  /** 前奏搶答：大螢幕換到別的畫面（或倒數完發現不在遊戲畫面）就停。已經有人按的照樣算；換回來按「繼續放」。 */
  private pauseSong(): Promise<void> {
    return this.queueQuiz(async () => {
      const state = await this.load();
      const rp = state?.party, s = rp?.song;
      if (!state || !rp || !s || state.scene === 'party' || rp.flow.phase !== 'open') return;
      const hit = s.queue.length > 0 ? await this.nextBuzz(state.eventId, rp) : null;
      s.queue = hit?.queue ?? [];
      delete s.first;
      if (hit?.who) { s.who = hit.who; rp.mode = hit.mode!; }
      rp.flow = closeParty(rp.flow);
      state.seq += 1;
      await this.ctx.storage.put('state', state);
      await this.broadcastParty(state);
    });
  }

  /** 搶答的下一位：還是已報到的人裡反應最快的，連名字一起讀好。 */
  private async nextBuzz(eventId: string, rp: RoomParty): Promise<{ queue: Buzz[]; who?: NonNullable<NonNullable<RoomParty['song']>['who']>; mode?: string }> {
    const all = rp.song!.queue;
    if (all.length === 0) return { queue: [] };
    const here = new Set(await this.db<string[]>('select app.party_here($1, $2::uuid[]) as v', [eventId, all.map(([a]) => a)]));
    const queue = all.filter(([a]) => here.has(a)), top = queue[0];
    if (!top) return { queue };
    const names = await this.db<{ mode: string; rows: NonNullable<RoomParty['winners']> }>('select app.party_names($1, $2::uuid[]) as v', [eventId, [top[0]]]);
    const p = names.rows[0];
    return p ? { queue, who: { a: top[0], n: p.n, k: p.k, t: p.t, ms: top[1] }, mode: names.mode } : { queue: queue.slice(1) };
  }
  /** 分片送來搶答的人。第一個送到之後再等一下（BUZZ_WAIT_MS）才看誰最快：比反應時間，不比網路。 */
  partyBuzz(eventId: string, round: number, list: Buzz[]): Promise<void> {
    return this.queueQuiz(async () => {
      const state = await this.load();
      const rp = state?.eventId === eventId ? state.party : null, s = rp?.song;
      if (!state || !rp || !s || !rp.opts.buzz || rp.flow.round !== round || !['open', 'closing'].includes(rp.flow.phase)) return;
      const queue = mergeBuzz(s.queue, list, s.tried);
      if (queue.length === s.queue.length) return;
      s.queue = queue;
      s.first ??= Date.now();
      await this.ctx.storage.put('state', state);
      await this.ensureAlarm(partyNextAt(rp) ?? Date.now());
    });
  }

  /** 計時到了自己前進；由 alarm 呼叫。 */
  private advanceParty(): Promise<void> {
    return this.queueQuiz(async () => {
      const state = await this.load();
      const rp = state?.party;
      if (!state || !rp) return;
      if (rp.flow.phase === 'ended') { if (!rp.endSynced) await this.endParty(state, rp); return; }
      const now = Date.now();
      const s = rp.song;
      if (s && ((rp.flow.phase === 'open' && s.first !== undefined && now >= partyNextAt(rp)!) || (rp.flow.phase === 'closing' && now >= (partyDueAt(rp.flow) ?? 0)))) {
        let hit: Awaited<ReturnType<EventRoom['nextBuzz']>>;
        try { hit = await this.nextBuzz(state.eventId, rp); } catch (e) {
          this.logQuiz('party_buzz_failed', e);
          await this.ctx.storage.setAlarm(Date.now() + QUIZ_RETRY_MS);
          return;
        }
        s.queue = hit.queue;
        delete s.first;
        if (hit.who) { s.who = hit.who; rp.mode = hit.mode!; }
        // 按的人都還沒報到：當作沒有人按，繼續放
        else if (rp.flow.phase === 'open' && now < rp.flow.end!) { await this.ctx.storage.put('state', state); await this.ensureAlarm(rp.flow.end!); return; }
        rp.flow = closeParty(rp.flow);
        state.seq += 1;
        await this.ctx.storage.put('state', state);
        await this.broadcastParty(state);
        return;
      }
      const ticked = tickParty(rp.flow, now, rp.kind, rp.opts, rp.here, OPEN_DELAY_MS);
      if (ticked) {
        if (ticked.phase === 'open') {
          delete rp.missing;
          delete rp.picks;
          this.collected = null;
          for (const [k, [r]] of Object.entries(state.quizCounts ?? {})) if (r < ticked.round) delete state.quizCounts![k];
        }
        rp.flow = ticked;
        state.quizRound = Math.max(state.quizRound ?? 0, ticked.round);
        state.seq += 1;
        await this.ctx.storage.put('state', state);
        if (ticked.phase === 'open' && byTable(rp.kind)) this.shakingOf(state, rp);
        await this.broadcastParty(state);
        if (ticked.phase === 'open' && rp.song && state.scene !== 'party') this.ctx.waitUntil(this.pauseSong().catch((e) => this.logQuiz('party_pause_failed', e)));
        return;
      }
      const due = partyDueAt(rp.flow);
      if (rp.flow.phase !== 'closing' || due === null || now < due) return;
      const got = await this.gather(state, rp.flow.round, rp.flow.end);
      if (!got) return;
      const sent = [...got.c.rows.values()].flat();
      const picks = byTable(rp.kind) ? [] : takePicks(sent, rp, rp.flow.n, rp.flow.at!, rp.flow.end!);
      try {
        if (byTable(rp.kind)) rp.rows = shakeRows(sent, await this.db<PartySeat[]>('select app.party_tables($1) as v', [state.eventId]), rp.flow, rp.opts.avg);
        else {
        // 還沒報到的人（用連結進來、或中途被取消報到）不算
        const list = rp.alive && picks.length === 0 ? [] : await this.db<string[]>('select app.party_here($1, $2::uuid[]) as v', [state.eventId, rp.alive ? picks.map(([a]) => a) : null]);
        const here = new Set(list);
        if (!rp.alive) rp.pool = list;
        rp.picks = picks.filter(([a]) => here.has(a));
        }
      } catch (e) {
        this.logQuiz('party_here_failed', e);
        await this.ctx.storage.setAlarm(Date.now() + QUIZ_RETRY_MS);
        return;
      }
      this.collected = null;
      rp.missing = got.missing > 0 ? got.missing : undefined;
      rp.flow = closeParty(rp.flow);
      state.seq += 1;
      await this.ctx.storage.put('state', state);
      await this.broadcastParty(state);
    });
  }

  private async endParty(state: RoomState, rp: RoomParty): Promise<void> {
    try {
      await this.db('select app.party_finish($1, $2, $3::uuid[])', [state.eventId, rp.game, rp.champs ?? []]);
      rp.endSynced = true;
      rp.endedAt ??= Date.now();
      await this.ctx.storage.put('state', state);
      await this.ensureAlarm(rp.endedAt + DRAW_KEEP_MS + 1000);
      // 分片暫存的作答清掉（個資不留副本）
      await Promise.allSettled((state.shards ?? []).map((i) => {
        const stub = this.env.ROOM_SHARD.get(this.env.ROOM_SHARD.idFromName(`${state.eventId}:${i}`), { locationHint: 'apac' });
        return withTimeout(stub.purgeAnswers(state.eventId, i, rp.flow.round), FANOUT_TIMEOUT_MS, '分片沒有回應');
      }));
    } catch (e) {
      this.logQuiz('party_end_failed', e);
      await this.ensureAlarm(Date.now() + 5_000);
    }
  }

  private sendPartyLocal(state: RoomState): void {
    for (const role of QUIZ_ROLES) this.broadcastLocal({ t: 'party', v: state.party ? this.partyViewOf(state, state.party, role) : null }, [role]);
  }

  private async broadcastParty(state: RoomState): Promise<void> {
    this.sendPartyLocal(state);
    const rp = state.party;
    const got = await this.broadcast(state, { t: 'party', seq: state.seq, v: rp ? partyView(rp, 'attendee') : null }, false);
    if (rp?.flow.phase === 'open' && state.party === rp && state.quizWaiting?.round !== rp.flow.round) {
      state.quizWaiting = waitingFrom(rp.flow.round, got);
      if (state.quizWaiting) this.sendCountsSoon();
    }
    const due = rp ? partyNextAt(rp) : null;
    if (due !== null) await this.ensureAlarm(due);
  }

  /** 下一次問答要醒來的時間排進 alarm。 */
  private async armQuiz(state: RoomState): Promise<void> {
    const due = state.quiz ? flowDueAt(state.quiz.flow) : null;
    if (due !== null) await this.ensureAlarm(due);
  }

  /** 問答換了：控台、舞台各送自己那一份，手機那一份經分片轉送。 */
  private async broadcastQuiz(state: RoomState): Promise<void> {
    this.sendQuizLocal(state);
    const rq = state.quiz;
    const got = await this.broadcast(state, { t: 'quiz', seq: state.seq, v: rq ? quizView(rq, state.eventId, 'attendee') : null }, false);
    // 剛出題：每一片在收到廣播時回報了連著幾個人，記下來當作答進度的分母
    if (rq && rq.flow.phase === 'open' && state.quiz === rq && state.quizWaiting?.round !== rq.flow.round) {
      state.quizWaiting = waitingFrom(rq.flow.round, got);
      if (state.quizWaiting) this.sendCountsSoon();
    }
    await this.armQuiz(state);
  }

  private sendQuizLocal(state: RoomState): void {
    const rq = state.quiz;
    const n = rq ? this.answeredCount(rq) : 0;
    const phones = rq ? this.phonesNowOf(rq) : undefined;
    for (const role of QUIZ_ROLES) {
      this.broadcastLocal({ t: 'quiz', v: rq ? quizView(rq, state.eventId, role as 'console' | 'stage', n, phones) : null }, [role]);
    }
  }

  private async db<T>(sql: string, params: unknown[]): Promise<T> {
    const [row] = await withTimeout(queryOnce<{ v: T }>(this.env, sql, params), QUIZ_DB_TIMEOUT_MS, '資料庫沒有回應');
    return row?.v as T;
  }

  private logQuiz(at: string, e: unknown): void {
    this.report(`quiz_${at}`, e);
  }

  /** 房間的錯誤：記日誌並寫進錯誤紀錄（平台「今日活動」看得到；不存原始訊息） */
  private report(at: string, e: unknown): void {
    console.error(JSON.stringify({ at, name: (e as Error)?.name }));
    this.ctx.waitUntil(recordError(this.env, 'room', `room/${at}`, e, this.state?.eventId ?? null));
  }

  private async ensureState(eventId: string): Promise<RoomState> {
    let state = await this.load();
    if (!state) {
      if (await this.isWiped()) throw new Error('活動已經刪除');
      state = { eventId, seq: 0, scene: 'standby' };
      await this.ctx.storage.put('state', state);
      this.state = state;
    }
    return state;
  }

  /**
   * 平台「今日活動」用：控台、舞台等連在房間上的連線數，加上各分片上的參加者連線數（AC-OPS-04）。
   * 問不到的分片算 null（畫面顯示「部分分片沒回應」）。
   */
  async stats(eventId: string, shards: number): Promise<{ hosts: number; attendees: number; missing: number }> {
    const counts = await Promise.allSettled(Array.from({ length: Math.min(Math.max(shards, 0), 64) }, (_, i) =>
      withTimeout(this.env.ROOM_SHARD.get(this.env.ROOM_SHARD.idFromName(`${eventId}:${i}`), { locationHint: 'apac' }).connections(), 2000, '分片逾時')));
    let attendees = 0; let missing = 0;
    for (const c of counts) { if (c.status === 'fulfilled') attendees += c.value; else missing += 1; }
    return { hosts: this.ctx.getWebSockets().length, attendees, missing };
  }

  /**
   * 控台上的「N 支手機連線中」（AC-LIV-04）。只問有手機連過的分片；結果共用 PHONES_CACHE_MS，
   * 好幾台控台同時開著也不會一直把休眠的分片叫醒。
   */
  private phonesNow: { at: number; value: Promise<{ attendees: number; missing: number }> } | null = null;
  phones(eventId: string): Promise<{ attendees: number; missing: number }> {
    const now = Date.now();
    if (!this.phonesNow || now - this.phonesNow.at >= PHONES_CACHE_MS) this.phonesNow = { at: now, value: this.askPhones(eventId) };
    return this.phonesNow.value;
  }
  private async askPhones(eventId: string): Promise<{ attendees: number; missing: number }> {
    const counts = await Promise.allSettled(((await this.load())?.shards ?? []).map((i) =>
      withTimeout(this.env.ROOM_SHARD.get(this.env.ROOM_SHARD.idFromName(`${eventId}:${i}`), { locationHint: 'apac' }).connections(), 2000, '分片逾時')));
    return counts.reduce((sum, c) => (c.status === 'fulfilled' ? { ...sum, attendees: sum.attendees + c.value } : { ...sum, missing: sum.missing + 1 }), { attendees: 0, missing: 0 });
  }

  /**
   * 顧場畫面用：現在連著的控台與舞台，加上剛離開的。只有哪一種、哪一台、多久沒回應，沒有任何活動內容。
   * 連著的人多久沒回應，看平台自動回 ping 的時間（不必喚醒誰）。
   */
  async devices(): Promise<RoomDevice[]> {
    const live: RoomDevice[] = [];
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const d = roomDevice(ws.deserializeAttachment() as Attachment | null, this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime());
      if (d) live.push(d);
    }
    return mergeDevices(live, (await this.ctx.storage.get<RoomDevice[]>('left')) ?? [], Date.now());
  }

  /** 連著的舞台。太久沒回應的（睡著了、拔網路）不算連著。 */
  private liveStages(gone?: WebSocket): Attachment[] {
    const now = Date.now();
    const out: Attachment[] = [];
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === gone || ws.readyState !== WebSocket.OPEN) continue;
      const att = ws.deserializeAttachment() as Attachment | null;
      if (att?.role !== 'stage' || !canReceive(att, Math.floor(now / 1000))) continue;
      if (now - Math.max(att.openedAt, att.saidAt ?? 0, this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0) > HOST_QUIET_MS) continue;
      out.push(att);
    }
    return out;
  }
  /** 連著的每一台舞台現在在放什麼 */
  private stagesNow(gone?: WebSocket): (StageShown | null)[] { return this.liveStages(gone).map((a) => a.shown ?? null); }
  /** 連著的舞台上自己的音樂，合在一起。都斷線時照最後知道的：閃斷一下不會整份不見 */
  private songsNow(state: RoomState | null, gone?: WebSocket): OwnSong[] {
    const here = this.liveStages(gone).flatMap((a) => a.songsBy ?? []);
    const all = (state?.songs ?? []).filter((s) => here.length === 0 || here.includes(s.by)).flatMap((s) => s.v);
    return all.filter((s, i) => all.findIndex((x) => x.id === s.id) === i);
  }
  private songsTold = '';
  private tellSongs(gone?: WebSocket): void {
    const v = this.songsNow(this.state, gone);
    const key = JSON.stringify(v);
    if (key === this.songsTold) return;
    this.songsTold = key;
    this.broadcastLocal({ t: 'songs', v }, ['console']);
  }
  /** 有變才告訴控台 */
  private stagesTold = '';
  private tellStages(gone?: WebSocket): void {
    if (this.state?.songs) this.tellSongs(gone);
    const v = this.stagesNow(gone);
    const key = JSON.stringify(v);
    if (key === this.stagesTold) return;
    this.stagesTold = key;
    this.broadcastLocal({ t: 'stages', v }, ['console']);
  }

  /** 記下剛離開的控台或舞台。clean：對方自己關的（關分頁）；不是就算斷線。 */
  private leaving: Promise<unknown> = Promise.resolve();
  private noteLeft(ws: WebSocket, clean: boolean): Promise<unknown> {
    const now = Date.now();
    const seen = clean ? now : this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime();
    const d = roomDevice(ws.deserializeAttachment() as Attachment | null, seen);
    if (!d) return Promise.resolve();
    // 排隊：同時關掉好幾條時，後寫的不會蓋掉先寫的
    this.leaving = this.leaving.then(async () => {
      if (this.wiping || await this.isWiped()) return;
      const left = (await this.ctx.storage.get<RoomDevice[]>('left')) ?? [];
      await this.ctx.storage.put('left', keepLeft(left, { ...d, left: clean ? 'closed' : 'dropped' }, now));
    }).catch(() => undefined);
    return this.leaving;
  }

  override async webSocketClose(ws: WebSocket, code: number, _reason?: string, wasClean?: boolean): Promise<void> {
    this.tellStages(ws);
    // 1008 是這裡關的（憑證到期、版本太舊）：對那台來說是斷線
    await this.noteLeft(ws, wasClean !== false && (code === 1000 || code === 1001 || code === 1005));
    try {
      ws.close(code === 1005 ? 1000 : code, 'bye');
    } catch {
      // 已經關閉
    }
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    this.tellStages(ws);
    await this.noteLeft(ws, false);
  }

  /** 定期清掉沒送 hello 的連線與憑證已到期的連線（到期的客戶端會自己換新憑證重連）。 */
  override async alarm(): Promise<void> {
    if (await this.isWiped()) {
      await this.wipeShards();
      return;
    }
    const nowMs = Date.now();
    // 連線清單只取一次：之後都用這份名單算（見 sweepFirstPass 的說明）。
    const byAtt = new Map<Attachment, WebSocket>();
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const att = ws.deserializeAttachment() as Attachment | null;
      if (att) byAtt.set(att, ws);
    }
    // 問答的計時（出題、截止、收答案）先開始，不等下面確認成員的資料庫查詢
    const quizRun = this.state?.quiz || (await this.load())?.quiz ? this.advanceQuiz().catch((e) => this.logQuiz('advance_failed', e)) : null;
    const partyRun = this.state?.party ? this.advanceParty().catch((e) => this.logQuiz('party_advance_failed', e)) : null;
    const first = sweepFirstPass([...byAtt.keys()], nowMs);
    // 憑證到期還沒換新的：對方早就沒回應了，不一定會有關閉的通知，先記下來
    for (const c of first.close) { void this.noteLeft(byAtt.get(c.conn)!, false); this.fail(byAtt.get(c.conn)!, c.code); }

    // 定期確認連線中的主辦還是不是成員：移除的通知沒送到時，靠這個在 1 分鐘內切斷（AC-PLT-01）。
    const hosts = first.alive.filter((a) => a.role !== null && a.role !== 'attendee');
    let closing = new Set<Attachment>();
    if (hosts.length > 0) {
      const ids = [...new Set(hosts.map((h) => h.userId).filter((u): u is string => !!u))];
      const eventId = hosts[0]!.eventId;
      const members = ids.length === 0 ? new Set<string>() : eventId ? await this.membersAmong(eventId, ids) : null;
      // 配對的舞台：解除配對的通知沒送到時，靠這個在 1 分鐘內停止顯示（AC-LIV-02）
      const pairs = [...new Set(hosts.map((h) => h.pairing).filter((p): p is string => !!p))];
      const valid = pairs.length === 0 ? new Set<string>() : eventId ? await this.pairingsAmong(eventId, pairs) : null;
      closing = new Set(hostsToClose(hosts, members, valid, nowMs));
      if (valid) {
        for (const h of hosts) {
          if (!h.pairing || closing.has(h) || !valid.has(h.pairing)) continue;
          h.pairOkAt = nowMs;
          try { byAtt.get(h)!.serializeAttachment(h); } catch { /* 連線剛關 */ }
        }
      }
      for (const att of closing) this.fail(byAtt.get(att)!, att.userId || att.pairing ? 'revoked' : 'expired');
    }
    // 沒說一聲就不見的舞台（拔網路、睡著）：控台的縮圖一分鐘內知道
    this.tellStages();
    const next = nextSweepAt(first.alive.filter((a) => !closing.has(a)), nowMs);
    // 抽獎畫面放太久（活動結束後沒有人收起來）：丟掉，得獎者的姓名不留在房間的儲存裡。還沒到期就記得到期時再醒來一次。
    const state = await this.load();
    let expireAt: number | null = null;
    // 等問到為止；問的時候會自己排下一次，不卡住這一輪
    if (state?.photoStale) void this.photosChanged(state.eventId).catch(() => undefined);
    if (state?.draw) {
      if (drawExpired(state.draw, state.drawAt, nowMs)) {
        state.draw = null;
        await this.ctx.storage.put('state', state);
        this.broadcastLocal({ t: 'draw', d: null, last: state.drawLast ?? 0 }, DRAW_ROLES);
      } else if (state.drawAt !== undefined) {
        expireAt = state.drawAt + DRAW_KEEP_MS + 1000;
      }
    }
    await quizRun;
    await partyRun;
    // 遊戲結束很久了：名字與編號從儲存裡丟掉
    if (state?.party?.endSynced && state.party.endedAt !== undefined) {
      const till = state.party.endedAt + DRAW_KEEP_MS;
      if (nowMs < till) expireAt = Math.min(expireAt ?? Infinity, till + 1000);
      else {
        await this.queueQuiz(async () => {
          if (!state.party?.endSynced) return;
          state.party = null;
          state.seq += 1;
          await this.ctx.storage.put('state', state);
          await this.broadcastParty(state);
        });
      }
    }
    // 問答結束很久了：排行榜（可能有全名）與題目從儲存裡丟掉
    if (state?.quiz?.endSynced && state.quizEndedAt !== undefined) {
      if (nowMs >= state.quizEndedAt + DRAW_KEEP_MS) {
        await this.queueQuiz(async () => {
          if (!state.quiz?.endSynced) return;
          state.quiz = null;
          delete state.quizCounts;
          delete state.quizWaiting;
          state.seq += 1;
          await this.ctx.storage.put('state', state);
          await this.broadcastQuiz(state);
        });
      } else {
        expireAt = Math.min(expireAt ?? Infinity, state.quizEndedAt + DRAW_KEEP_MS + 1000);
      }
    }
    // 舞台模式問答結束很久了：收起來（隊名可能是人名）
    if (state?.team?.flow.phase === 'ended' && state.teamEndedAt !== undefined) {
      if (nowMs >= state.teamEndedAt + DRAW_KEEP_MS) {
        await this.queueQuiz(async () => {
          if (state.team?.flow.phase !== 'ended') return;
          state.team = null;
          delete state.teamEndedAt;
          state.seq += 1;
          await this.ctx.storage.put('state', state);
          this.sendTeamLocal(state);
        });
      } else {
        expireAt = Math.min(expireAt ?? Infinity, state.teamEndedAt + DRAW_KEEP_MS + 1000);
      }
    }
    let quizDue = state?.quiz ? flowDueAt(state.quiz.flow) : null;
    if (state?.party && partyLive(state.party)) quizDue = partyNextAt(state.party) ?? quizDue;
    // 剛剛試過還沒成功（分片或資料庫沒回應）：隔一下再試，不要馬上又叫醒自己
    if (quizDue !== null && quizDue <= Date.now()) quizDue = Date.now() + QUIZ_RETRY_MS;
    const pending = await this.ctx.storage.getAlarm();
    const wake = [next, expireAt, quizDue, pending].filter((x): x is number => x !== null).reduce<number | null>((a, b) => (a === null ? b : Math.min(a, b)), null);
    if (wake !== null) await this.ctx.storage.setAlarm(Math.max(wake, Date.now() + 10));
    if (state && hosts.length > 0) await this.recheckImage(state);
  }

  /** 這幾個人裡面誰現在還是這場活動所屬組織的成員。查不到（逾時、連不上）回傳 null。 */
  private async membersAmong(eventId: string, userIds: string[]): Promise<Set<string> | null> {
    try {
      const rows = await withTimeout(
        queryOnce<{ id: string }>(this.env, 'select app.event_members($1, $2::uuid[]) as id', [eventId, userIds]),
        5000,
        '確認成員資格逾時',
      );
      return new Set(rows.map((r) => r.id));
    } catch (e) {
      this.report('member_check', e);
      return null;
    }
  }

  /** 這幾組舞台配對裡哪些還有效。查不到回傳 null。 */
  private async pairingsAmong(eventId: string, ids: string[]): Promise<Set<string> | null> {
    try {
      const rows = await withTimeout(
        queryOnce<{ id: string }>(this.env, 'select app.stage_pairs_valid($1, $2::uuid[]) as id', [eventId, ids]),
        5000,
        '確認舞台配對逾時',
      );
      return new Set(rows.map((r) => r.id));
    } catch (e) {
      this.report('pairing_check', e);
      return null;
    }
  }

  private async ensureAlarm(at: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }

  /** 送給直接連在這裡的控台、舞台、報到站，並平行轉給各分片。回傳每一片連著、還沒作答的人數（送不到的是 null）。 */
  private async broadcast(state: RoomState, message: ServerMessage, local = true): Promise<Map<number, number | null>> {
    const snap = this.snapOf(state);
    if (local) this.broadcastLocal(message);
    // 每個分片最多試 3 次、每次最多等 3 秒；分片會丟掉比手上舊的廣播，所以重送不會倒退。
    const send = async (i: number) => {
      const stub = this.env.ROOM_SHARD.get(this.env.ROOM_SHARD.idFromName(`${state.eventId}:${i}`), { locationHint: 'apac' });
      for (let attempt = 0; ; attempt++) {
        try {
          return await withTimeout(stub.deliver(state.eventId, i, message, snap), FANOUT_TIMEOUT_MS, '分片沒有回應');
        } catch (e) {
          if (attempt >= 2) throw e;
          await new Promise((r) => setTimeout(r, 100 * 2 ** attempt));
        }
      }
    };
    const shards = [...(state.shards ?? [])];
    const results = await Promise.allSettled(shards.map(send));
    for (const r of results) if (r.status === 'rejected') console.error('分片轉發失敗', String(r.reason));
    return new Map(shards.map((i, k) => { const r = results[k]!; return [i, r.status === 'fulfilled' ? r.value ?? null : null]; }));
  }

  private broadcastLocal(message: ServerMessage, only?: RoomRole[]): void {
    const data = JSON.stringify(message);
    const nowSec = Math.floor(Date.now() / 1000);
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (!att?.role) continue;
      if (only && !only.includes(att.role)) continue;
      if (!canReceive(att, nowSec)) {
        this.fail(ws, 'expired');
        continue;
      }
      try {
        ws.send(data);
      } catch {
        // 斷掉的連線由平台清理
      }
    }
  }

  private send(ws: WebSocket, message: ServerMessage): void {
    ws.send(JSON.stringify(message));
  }

  private fail(ws: WebSocket, code: Extract<ServerMessage, { t: 'error' }>['code']): void {
    try {
      this.send(ws, { t: 'error', code });
      ws.close(1008, code);
    } catch {
      // 已經關閉
    }
  }
}
