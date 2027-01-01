import { DurableObject } from 'cloudflare:workers';
import { secretFromString, verifyRoomToken } from '@fafa/core';
import { PROTOCOL_VERSION, parseClientMessage, type ServerMessage } from '@fafa/protocol';
import type { Env } from './env.js';
import { recordError } from './errors.js';
import type { RoomSnapshot } from './room.js';
import {
  codeOutdated,
  allowMessage,
  canReceive,
  HELLO_TIMEOUT_MS,
  isExpired,
  SWEEP_INTERVAL_MS,
  type Attachment,
  type RateWindow,
} from './room-rules.js';
import { SHAKE_EVERY_MS } from '@fafa/core/shake';
import { bingoCard } from '@fafa/core/bingo';
import type { Buzz } from '@fafa/core/song';
import { tellsPick } from './party-room.js';
import { ShardCore, withTimeout, type AnswerRow } from './shard-core.js';
import type { PartyView, QuizResult, QuizView } from '@fafa/protocol';

/** 答案先在記憶體累積，每隔這段時間成批寫進儲存空間，寫完才回覆手機（design.md 5.2、5.6）。 */
export const ANSWER_FLUSH_MS = 250;
/** 作答中有人連上或離線：合併起來，隔這麼久回報一次。 */
const CONNECTIONS_REPORT_MS = 500;
/** 手機這麼久沒有送 ping 就當作不在線上（手機每 20 秒送一次）。 */
const PHONE_SILENT_MS = 50_000;
/** 重連補送結果：每次等多久、試幾次（合計要在 AC-QUZ-05 的 3 秒內）。 */
const CATCH_UP_WAIT_MS = 1_000;
const CATCH_UP_TRIES = 3;

/**
 * 分片房間：承載一群參加者手機的連線（每場活動 N 個，design.md 第 4、5 節）。
 * 只接受參加者，而且憑證要指定這一片；把 EventRoom 的廣播轉發給自己這群手機；收答案。
 * 狀態與作答的規則在 shard-core.ts。通過驗證之前不寫入任何東西。
 */
/** 同時按的搶答合成一次送給房間 */
const BUZZ_BATCH_MS = 60;

export class RoomShard extends DurableObject<Env> {
  private readonly rates = new Map<WebSocket, RateWindow>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private changeTimer: ReturnType<typeof setTimeout> | null = null;
  private shakeTimer: ReturnType<typeof setTimeout> | null = null;
  private buzzTimer: ReturnType<typeof setTimeout> | null = null;
  private buzzes: [round: number, buzz: Buzz][] = [];
  private core: ShardCore | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  private coreFor(eventId: string, shard: number): ShardCore {
    this.core ??= new ShardCore({
      join: () => this.env.EVENT_ROOM.get(this.env.EVENT_ROOM.idFromName(eventId), { locationHint: 'apac' }).joinShard(eventId, shard),
      putBatch: (key, rows) => this.ctx.storage.put(key, rows),
      listBatches: async (prefix) => [...(await this.ctx.storage.list<AnswerRow[]>({ prefix })).entries()],
      deleteBatches: async (keys) => {
        for (let i = 0; i < keys.length; i += 128) await this.ctx.storage.delete(keys.slice(i, i + 128));
      },
      // 已作答人數：告訴 EventRoom（每寫一批一次，最多每 250 毫秒一次）
      report: (round, count) => {
        const room = this.env.EVENT_ROOM.get(this.env.EVENT_ROOM.idFromName(eventId), { locationHint: 'apac' });
        void room.quizCount(eventId, shard, round, count, this.waiting(round), Date.now()).catch(() => undefined);
      },
      now: () => Date.now(),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    });
    return this.core;
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get('upgrade') !== 'websocket') return new Response('需要 WebSocket', { status: 426 });
    const eventId = request.headers.get('x-event-id');
    const shard = Number(request.headers.get('x-shard'));
    if (!eventId || !Number.isInteger(shard)) return new Response('缺少活動', { status: 400 });
    const pair = new WebSocketPair();
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ role: null, eventId, shard, openedAt: Date.now() } satisfies Attachment);
    // 沒驗證的連線不寫儲存空間（包括 alarm）；逾時用計時器處理。
    setTimeout(() => {
      const att = server.deserializeAttachment() as Attachment | null;
      if (att && att.role === null) this.fail(server, 'hello_timeout');
    }, HELLO_TIMEOUT_MS);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  override async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    let rate = this.rates.get(ws);
    if (!rate) this.rates.set(ws, (rate = { start: Date.now(), count: 0 }));
    if (!allowMessage(rate, Date.now())) {
      this.fail(ws, 'rate_limited');
      return;
    }
    const msg = typeof raw === 'string' ? parseClientMessage(raw) : null;
    if (!msg) {
      this.fail(ws, 'bad_message');
      return;
    }
    const att = ws.deserializeAttachment() as Attachment;
    const eventId = att.eventId!;
    const shard = att.shard ?? 0;

    if (msg.t === 'hello') {
      if (msg.v < PROTOCOL_VERSION - 1) {
        this.fail(ws, 'old_version');
        return;
      }
      const token = await verifyRoomToken(secretFromString(this.env.ROOM_SECRET), msg.tk, Math.floor(Date.now() / 1000));
      if (!token || token.e !== eventId || !token.a) {
        this.fail(ws, 'unauthorized');
        return;
      }
      if (token.r !== 'attendee') {
        this.fail(ws, 'forbidden');
        return;
      }
      // 整場活動已經刪掉（結束彩排）
      if (await this.ctx.storage.get<boolean>('wiped')) {
        this.fail(ws, 'expired');
        return;
      }
      // 用重新產生之前的個人 QR 換的憑證
      if ((token.v ?? 0) < ((await this.ctx.storage.get<number>('codeFloor')) ?? 0)) {
        this.fail(ws, 'expired');
        return;
      }
      // 憑證指定了這個人該連哪一片，不能自己挑（避免一個人開出很多分片）。
      if (token.s !== shard) {
        this.fail(ws, 'unauthorized');
        return;
      }
      const first = att.role === null;
      const device = first ? msg.d : att.device;
      // 同一個人在另一支手機（或另一個分頁）開啟了（AC-QUZ-05）：
      // 剛打開頁面（take）的那一支優先，其他的顯示「已在別支手機開啟」；
      // 自動重連的不搶：同一支手機留下來的舊連線關掉，別支手機正在用就是這一條讓出
      if (first) {
        const others = this.ctx.getWebSockets().filter((other) => {
          if (other === ws) return false;
          const o = other.deserializeAttachment() as Attachment | null;
          return o?.role === 'attendee' && o.attendeeId === token.a;
        });
        const sameDevice = (other: WebSocket) => device !== undefined && (other.deserializeAttachment() as Attachment).device === device;
        if (!msg.take && others.some((o) => !sameDevice(o))) {
          this.fail(ws, 'elsewhere');
          return;
        }
        for (const other of others) {
          // 同一支手機留下的舊連線：安靜關掉（那支手機已經在用這一條新的）
          if (sameDevice(other)) {
            try { other.close(1000, 'replaced'); } catch { /* 已經關閉 */ }
            this.rates.delete(other);
          } else this.fail(other, 'elsewhere');
        }
      }
      ws.serializeAttachment({ ...att, role: 'attendee', attendeeId: token.a, codeVersion: token.v ?? 0, exp: token.x, ...(device ? { device } : {}) } satisfies Attachment);
      let snap: RoomSnapshot;
      try {
        snap = (await this.coreFor(eventId, shard).current()) as RoomSnapshot;
      } catch {
        ws.close(1011, 'room unavailable');
        return;
      }
      this.rememberQuiz();
      if (first) this.connectionsChanged(eventId, shard);
      const view = (snap.view as QuizView | null | undefined) ?? null;
      this.send(ws, { t: 'welcome', now: Date.now(), seq: snap.seq, scene: snap.scene, quiz: view, ...(snap.party ? { party: this.partyFor(snap.party, token.a) } : {}), ...(snap.offline ? { offline: {} } : {}), ...(snap.open ? { open: true } : {}), ...(snap.photo !== undefined ? { photo: snap.photo } : {}) });
      // 重新連上（重新整理、鎖屏回來、換手機）：補上自己在這一題選了什麼，與最後一題的結果和分數
      if (first && view) await this.catchUp(ws, eventId, shard, token.a, view)
        .catch((e: unknown) => console.error(JSON.stringify({ at: 'quiz_catch_up_failed', message: String((e as Error)?.message ?? e).slice(0, 200) })));
      if (first && snap.party && tellsPick(snap.party.phase)) {
        const c = await this.coreFor(eventId, shard).choiceOf(token.a, snap.party.round).catch(() => null);
        if (c !== null) this.send(ws, { t: 'you.pick', game: snap.party.game, round: snap.party.round, c });
      }
      await this.ensureAlarm(Date.now() + SWEEP_INTERVAL_MS);
      return;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (!canReceive(att, nowSec)) {
      this.fail(ws, isExpired(att, nowSec) ? 'expired' : 'unauthorized');
      return;
    }
    if (msg.t === 'time') {
      // 校時：手機用往返時間最短的那一次估算和伺服器差多少（design.md 5.4）
      this.send(ws, { t: 'time', c: msg.c, s: Date.now() });
      return;
    }
    if (msg.t === 'buzz') {
      const round = msg.q, hit = await this.coreFor(eventId, shard).buzz(att.attendeeId!, round, msg.ms).catch(() => null);
      if (!hit) return;
      this.buzzes.push([round, hit]);
      // 同時按的合成一次送；沒送到的話手機一秒後會再送
      this.buzzTimer ??= setTimeout(() => {
        this.buzzTimer = null;
        const all = this.buzzes.splice(0), last = Math.max(...all.map(([r]) => r));
        const room = this.env.EVENT_ROOM.get(this.env.EVENT_ROOM.idFromName(eventId), { locationHint: 'apac' });
        void room.partyBuzz(eventId, last, all.filter(([r]) => r === last).map(([, b]) => b)).catch(() => undefined);
      }, BUZZ_BATCH_MS);
      return;
    }
    if (msg.t === 'shake') {
      const round = msg.q;
      if (await this.coreFor(eventId, shard).shake(att.attendeeId!, round, msg.n).catch(() => false)) {
        // 每秒彙整一次送給房間，不是每支手機各送一次
        this.shakeTimer ??= setTimeout(() => {
          this.shakeTimer = null;
          const room = this.env.EVENT_ROOM.get(this.env.EVENT_ROOM.idFromName(eventId), { locationHint: 'apac' });
          void room.partyShakes(eventId, shard, round, this.core?.shakes(round) ?? [], this.waiting(round), Date.now()).catch(() => undefined);
        }, SHAKE_EVERY_MS);
      }
      return;
    }
    if (msg.t === 'answer') {
      const id = msg.id;
      const reply = (ok: boolean) => {
        try {
          this.send(ws, ok ? { t: 'answer.ok', id } : { t: 'answer.retry', id });
        } catch {
          // 手機已斷線；重連後重送，靠去重處理
        }
      };
      let result;
      try {
        result = await this.coreFor(eventId, shard).submit(att.attendeeId!, msg.q, msg.c, id, msg.ms, reply);
      } catch {
        reply(false);
        return;
      }
      if (result === 'queued') this.flushTimer ??= setTimeout(() => void this.flush(), ANSWER_FLUSH_MS);
      if (result === 'late' || result === 'closed') {
        try { this.send(ws, { t: 'answer.no', id, why: result }); } catch { /* 手機已斷線 */ }
      }
      return;
    }
    // 參加者不能下控台指令
    this.fail(ws, 'forbidden');
  }

  /** 給這個人看的遊戲：加上他淘汰了沒 */
  private partyFor(v: PartyView, attendeeId: string): PartyView {
    const mine = { ...v, in: this.core?.isIn(attendeeId) ?? true };
    if (v.kind === 'bingo' && mine.in) mine.card = bingoCard(v.game, attendeeId);
    if (v.song) {
      const { turn, out, ...song } = v.song;
      mine.song = { ...song, ...(turn === attendeeId ? { mine: true } : {}), ...(out?.includes(attendeeId) ? { tried: true } : {}) };
    }
    return mine;
  }

  private async catchUp(ws: WebSocket, eventId: string, shard: number, attendeeId: string, view: QuizView): Promise<void> {
    if (['open', 'closing', 'closed', 'reveal', 'board'].includes(view.phase)) {
      const c = await this.coreFor(eventId, shard).choiceOf(attendeeId, view.round);
      if (c !== null) this.send(ws, { t: 'you.answer', game: view.game, round: view.round, c });
    }
    if (['reveal', 'board', 'podium', 'ended'].includes(view.phase)) {
      const room = this.env.EVENT_ROOM.get(this.env.EVENT_ROOM.idFromName(eventId), { locationHint: 'apac' });
      // 要在 3 秒內回到進度（AC-QUZ-05）：每次最多等 1 秒，沒回應再試，最多 3 次；手機已經斷了就不試
      for (let i = 0; i < CATCH_UP_TRIES; i++) {
        if (ws.readyState !== WebSocket.OPEN) return;
        try {
          const r = await withTimeout(room.quizResultFor(eventId, attendeeId), CATCH_UP_WAIT_MS, '房間沒有回應');
          if (r) this.send(ws, { t: 'you.result', ...r });
          return;
        } catch (e) {
          if (i === CATCH_UP_TRIES - 1) this.ctx.waitUntil(recordError(this.env, 'room', 'shard/quiz_catch_up', e, eventId));
        }
      }
    }
  }

  private async flush(): Promise<void> {
    this.flushTimer = null;
    try {
      await this.core?.flush();
    } catch (e) {
      console.error(JSON.stringify({ at: 'answers_flush_failed', name: (e as Error)?.name }));
      this.ctx.waitUntil(recordError(this.env, 'room', 'shard/answers_flush', e));
    }
    if (this.core?.hasPending()) this.flushTimer = setTimeout(() => void this.flush(), ANSWER_FLUSH_MS);
  }

  /** EventRoom 截止時呼叫：這一題這一片收到的全部答案。 */
  async collect(eventId: string, shard: number, round: number, end?: number): Promise<AnswerRow[]> {
    return this.coreFor(eventId, shard).collect(round, end);
  }

  /** 整場活動被刪掉了（結束彩排）：切斷這一片的手機，清掉暫存的作答與狀態。 */
  async wipe(): Promise<void> {
    await this.empty();
    // 留下「已刪除」的標記：拿還沒過期的憑證再來連的手機進不來，這一片也不會被重新建起來
    await this.ctx.storage.put('wiped', true);
  }

  /** 換了一輪（退回並清除）：清空，但活動還在，手機馬上可以重新連。重新產生過個人 QR 的，舊的照樣不能用 */
  async reset(): Promise<void> {
    if (await this.ctx.storage.get<boolean>('wiped')) return;
    const floor = await this.ctx.storage.get<number>('codeFloor');
    await this.empty();
    if (floor !== undefined) await this.ctx.storage.put('codeFloor', floor);
  }

  private async empty(): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.close(1008, 'expired'); } catch { /* 已經關閉 */ }
    }
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
    if (this.changeTimer) { clearTimeout(this.changeTimer); this.changeTimer = null; }
    if (this.shakeTimer) { clearTimeout(this.shakeTimer); this.shakeTimer = null; }
    if (this.buzzTimer) { clearTimeout(this.buzzTimer); this.buzzTimer = null; }
    this.buzzes = [];
    this.savedQuiz = '';
    this.core = null;
    this.rates.clear();
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  /** 整場重新產生了個人 QR：這一片拿舊版本憑證的手機斷開，也連不回來；已經用新 QR 進來的不動。重複通知沒有影響。回傳斷開幾支。 */
  async codesReset(floor: number): Promise<number> {
    await this.ctx.storage.put('codeFloor', Math.max(floor, (await this.ctx.storage.get<number>('codeFloor')) ?? 0));
    const phones = this.ctx.getWebSockets().filter((ws) => codeOutdated(ws.deserializeAttachment() as Attachment | null, floor));
    for (const ws of phones) this.fail(ws, 'expired');
    return phones.length;
  }

  /** EventRoom 在問答結束、答案都寫進資料庫之後呼叫：暫存的作答紀錄清掉（到 upTo 那一次出題為止）。 */
  async purgeAnswers(eventId: string, shard: number, upTo?: number): Promise<void> {
    await this.coreFor(eventId, shard).purge(upTo);
  }

  /**
   * EventRoom 公布答案時呼叫：每個人這一題的結果，只送給本人的手機。
   * 名單上沒有的人（整場都還沒作答過）收到 none：沒有作答、+0、還沒有名次。
   */
  async notifyResults(list: (QuizResult & { a: string })[], none?: QuizResult): Promise<void> {
    const byId = new Map(list.map((r) => [r.a, r]));
    const nowSec = Math.floor(Date.now() / 1000);
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (att?.role !== 'attendee' || !att.attendeeId || !canReceive(att, nowSec)) continue;
      const r = byId.get(att.attendeeId);
      if (!r && !none) continue;
      const { a: _a, ...result } = r ?? { a: '', ...none! };
      try {
        ws.send(JSON.stringify({ t: 'you.result', ...result } satisfies ServerMessage));
      } catch {
        // 斷掉的連線由平台清理
      }
    }
  }

  /**
   * 這一片連著、這一題還沒作答的人數（作答進度的分母，見 quiz-room.ts 的 QuizWaiting）。
   * 鎖屏的手機連線常常還掛著：手機每 20 秒會送一次 ping（平台自動回應，不叫醒物件），太久沒送的不算。
   */
  private waiting(round: number): number {
    const now = Date.now();
    const ids: string[] = [];
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (ws.readyState !== WebSocket.OPEN || att?.role !== 'attendee' || !att.attendeeId) continue;
      const seen = Math.max(att.openedAt, this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0);
      if (now - seen <= PHONE_SILENT_MS) ids.push(att.attendeeId);
    }
    return this.core?.waitingOf(round, ids) ?? ids.length;
  }

  /** 正在作答的那一題也存一份：物件休眠後有人離線時，不必問 EventRoom 就知道要不要回報。 */
  private savedQuiz = '';
  private rememberQuiz(): void {
    const w = this.core?.openQuiz();
    if (!w || this.savedQuiz === `${w.round}:${w.end}`) return;
    this.savedQuiz = `${w.round}:${w.end}`;
    this.ctx.storage.put('quizOpen', { round: w.round, end: w.end }).catch(() => undefined);
  }

  /** 有人連上或離線（物件本來就因為這件事醒著）：正在作答的話，隔一下把人數回報一次；不在作答中什麼都不做。 */
  private connectionsChanged(eventId: string, shard: number): void {
    this.changeTimer ??= setTimeout(() => {
      this.changeTimer = null;
      void this.reportWaiting(eventId, shard).catch(() => undefined);
    }, CONNECTIONS_REPORT_MS);
  }
  private async reportWaiting(eventId: string, shard: number): Promise<void> {
    let w: { round: number; end: number } | null | undefined = this.core?.openQuiz();
    if (w === undefined) w = await this.ctx.storage.get<{ round: number; end: number }>('quizOpen');
    if (!w || Date.now() > w.end) return;
    const count = await this.coreFor(eventId, shard).storedCount(w.round);
    const room = this.env.EVENT_ROOM.get(this.env.EVENT_ROOM.idFromName(eventId), { locationHint: 'apac' });
    await room.quizCount(eventId, shard, w.round, count, this.waiting(w.round), Date.now());
  }

  /** 截止了：告訴每支手機真正算數的是哪一個（最後一次改可能太晚、沒算到）；c 是 -1 代表沒有。 */
  private async tellPicks(eventId: string, shard: number, v: PartyView): Promise<void> {
    const core = this.coreFor(eventId, shard);
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (att?.role !== 'attendee' || !att.attendeeId || !canReceive(att, Math.floor(Date.now() / 1000)) || !core.isIn(att.attendeeId)) continue;
      const c = await core.choiceOf(att.attendeeId, v.round);
      try { this.send(ws, { t: 'you.pick', game: v.game, round: v.round, c: c ?? -1 }); } catch { /* 手機已斷線 */ }
    }
  }

  /** EventRoom 呼叫：把廣播送給這一群手機。比手上舊的廣播不轉發。回傳這一片連著、這一題還沒作答的人數。 */
  async deliver(eventId: string, shard: number, message: ServerMessage, snap: RoomSnapshot): Promise<number> {
    const round = snap.quiz?.round ?? -1;
    // 開放報到的通知晚到（後面的切場景先到了）也要轉發：手機只會從「還沒開放」換成「開放」，重複沒有關係
    const core = this.coreFor(eventId, shard), photo = core.latestSnap()?.photo;
    if (!core.apply(snap) && message.t !== 'checkin.open') return this.waiting(round);
    this.rememberQuiz();
    const data = JSON.stringify(message);
    // 照片開關的通知比後面的切場景晚到會被當成舊的略過：這一份快照裡變了就一起告訴手機
    const now = core.latestSnap()?.photo, also = message.t !== 'photo' && now !== photo ? JSON.stringify({ t: 'photo', n: now ?? 0 }) : null;
    const nowSec = Math.floor(Date.now() / 1000);
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (!att?.role) continue;
      if (!canReceive(att, nowSec)) {
        this.fail(ws, 'expired');
        continue;
      }
      try {
        ws.send(message.t === 'party' && message.v && att.attendeeId ? JSON.stringify({ ...message, v: this.partyFor(message.v, att.attendeeId) }) : data);
        if (also) ws.send(also);
      } catch {
        // 斷掉的連線由平台清理
      }
    }
    if (message.t === 'party' && message.v?.phase === 'closed') await this.tellPicks(eventId, shard, message.v).catch(() => undefined);
    return this.waiting(round);
  }

  /**
   * EventRoom 呼叫：這幾位參加者現在報到了沒，只送給當事人自己的手機（他可能開了不只一個分頁）。
   * 房間把同一批送給每一片，不在這一片的人就略過：不必猜他連在哪一片。
   */
  async notifyCheckins(list: { a: string; on: boolean }[]): Promise<void> {
    const state = new Map(list.map((x) => [x.a, x.on]));
    const nowSec = Math.floor(Date.now() / 1000);
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (att?.role !== 'attendee' || !att.attendeeId || !canReceive(att, nowSec)) continue;
      const on = state.get(att.attendeeId);
      if (on === undefined) continue;
      try {
        ws.send(JSON.stringify({ t: 'you.checkin', on } satisfies ServerMessage));
      } catch {
        // 斷掉的連線由平台清理
      }
    }
  }

  /**
   * EventRoom 呼叫：這幾位參加者的得獎狀態有變，請他們的手機重讀一次（訊息本身不帶獎項或兌獎碼）。
   * 和報到通知一樣，房間把同一批送給每一片，不在這一片的人就略過。
   */
  async notifyPrizes(list: string[]): Promise<void> {
    const who = new Set(list);
    const nowSec = Math.floor(Date.now() / 1000);
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (att?.role !== 'attendee' || !att.attendeeId || !canReceive(att, nowSec) || !who.has(att.attendeeId)) continue;
      try {
        ws.send(JSON.stringify({ t: 'you.prize' } satisfies ServerMessage));
      } catch {
        // 斷掉的連線由平台清理；手機重新連上時會自己重讀
      }
    }
  }

  /** 這個分片目前有幾個參加者連線（平台「今日活動」用） */
  async connections(): Promise<number> {
    return this.ctx.getWebSockets().length;
  }

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    this.rates.delete(ws);
    const att = ws.deserializeAttachment() as Attachment | null;
    if (att?.role === 'attendee' && att.eventId) this.connectionsChanged(att.eventId, att.shard ?? 0);
    try {
      ws.close(code === 1005 ? 1000 : code, 'bye');
    } catch {
      // 已經關閉
    }
  }

  /** 定期清掉憑證已到期的連線（到期的客戶端會自己換新憑證重連）。 */
  override async alarm(): Promise<void> {
    const nowSec = Math.floor(Date.now() / 1000);
    let open = 0;
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (!att?.role) continue;
      if (isExpired(att, nowSec)) {
        this.fail(ws, 'expired');
        continue;
      }
      open += 1;
    }
    if (open > 0) await this.ctx.storage.setAlarm(Date.now() + SWEEP_INTERVAL_MS);
  }

  private async ensureAlarm(at: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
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
    this.rates.delete(ws);
  }
}
