/**
 * 房間物件裡團康遊戲的計算（不依賴 Cloudflare，方便測試；room.ts 是外殼）：
 * 每個角色看得到什麼、哪些答案算數。規則在 packages/core 的 party.ts。
 */
import { acceptsPick, COLLECT_MARGIN_MS, GRACE_MS, welcomeName } from '@fafa/core';
import { byTable } from '@fafa/core/party';
import { rankTables, shakeCap, type ShakeRow } from '@fafa/core/shake';
import { BUZZ_WAIT_MS, rankSongs, type Buzz } from '@fafa/core/song';
import type { OwnSong } from '@fafa/core/music';
import type { PartyFlow, PartyKind, PartyOptions, PartyPick } from '@fafa/core/party';
import type { PartyView } from '@fafa/protocol';
import type { AnswerRow, QuizWindow } from './shard-core.js';

export interface SongPlayer { a: string; n: string; k: string | null; t: string | null }
/** 前奏搶答：歌單、這一首搶答的順序、答過的人、輪到誰、每個人答對幾首 */
export interface RoomSong {
  list: OwnSong[];
  queue: Buzz[];
  tried: string[];
  /** 這一次第一個搶答送到的時間：再等一下就看誰最快 */
  first?: number;
  who?: SongPlayer & { ms: number };
  got: (SongPlayer & { c: number })[];
}
export interface RoomParty {
  game: string;
  request: string;
  kind: PartyKind;
  opts: PartyOptions;
  /** 開始時有幾個人報到了（第一輪的號碼範圍用） */
  here: number;
  flow: PartyFlow;
  /** 還沒淘汰的人；null 是第一輪還沒有結果（全場都在） */
  alive: string[] | null;
  /** 第一輪截止時已經報到的人：那一輪全部淘汰時，重來的是這一批，後來才報到的不加進來 */
  pool?: string[];
  /** 這一輪收到、算數的答案（截止之後才有） */
  picks?: PartyPick[];
  /** 這一輪系統出的：先記下來再寫資料庫，資料庫沒回應時再按一次還是同一個，不會重抽 */
  drawn?: { round: number; sys: number };
  /** 贏家（有結果的那一輪公布時就讀好） */
  winners?: { n: string; k: string | null; t: string | null }[];
  mode?: string;
  /** 賓果：賓果的人（先賓果的在前）、幾個人只差一個號碼 */
  won?: string[];
  near?: number;
  song?: RoomSong;
  /** 分桌比分數：截止時算好的各桌成績 */
  rows?: ShakeRow[];
  /** 這一輪有幾片沒收到答案 */
  missing?: number | undefined;
  /** 公布到最後才結束的那一場，贏家是誰（給頒獎用）；提早結束的沒有 */
  champs?: string[];
  endSynced?: true;
  endedAt?: number;
}
export interface PartyStart { user: string; kind: PartyKind; opts: PartyOptions; epoch: number; request: string }

/**
 * 每個角色看到的遊戲。各選項幾個人、系統出了什麼：公布之後才有，控台也一樣（事先看不到）。
 * 贏家的名字只給控台（全名）與舞台（照主辦選的顯示方式），而且到「公布贏家」才給。
 */
export function partyView(rp: RoomParty, who: 'console' | 'stage' | 'attendee', count = 0, phones?: number, live?: ShakeRow[]): PartyView {
  const f = rp.flow;
  const v: PartyView = { game: rp.game, kind: rp.kind, step: f.step, phase: f.phase, round: f.round, no: f.phase === 'ready' && !f.last?.void ? f.no + 1 : f.no, n: f.n, keep: rp.opts.keep, tie: rp.opts.tie, left: f.left };
  if (f.readyUntil !== undefined) v.readyUntil = f.readyUntil;
  if (f.at !== undefined) v.at = f.at;
  if (f.end !== undefined) v.end = f.end;
  if ((f.phase === 'reveal' || f.phase === 'final') && f.last) {
    v.sys = f.last.sys;
    v.void = f.last.void;
    if (who !== 'attendee') v.dist = f.last.dist;
  }
  if (rp.kind === 'bingo') {
    v.lines = rp.opts.lines;
    v.called = f.called ?? [];
    v.won = f.won ?? 0;
    if (who !== 'attendee') v.near = rp.near ?? 0;
  }
  if (byTable(rp.kind)) {
    v.avg = rp.opts.avg;
    const rows = rp.rows ?? live;
    // 手機到公布名次才有：進行中看大螢幕就好
    if (rows && (who !== 'attendee' || f.phase === 'final' || f.phase === 'ended')) v.rows = rows;
  }
  const s = rp.song;
  if (s) {
    const now = s.list[Math.max(0, f.no - 1)], shown = f.phase === 'reveal';
    v.won = f.won ?? 0;
    v.song = { total: s.list.length, buzz: rp.opts.buzz };
    if (now && f.no > 0 && (shown || who === 'console') && f.phase !== 'final' && f.phase !== 'ended') v.song.title = now.name;
    if (who === 'attendee') { if (f.phase === 'closed' && s.who) v.song.turn = s.who.a; if (s.tried.length) v.song.out = s.tried; }
    else {
      const name = (p: SongPlayer) => (who === 'console' ? p.n : welcomeName(rp.mode === 'off' ? 'masked' : rp.mode ?? 'masked', p.n, p.k));
      if (who === 'stage' && now) v.song.track = f.phase === 'ready' ? (s.list[f.no] ?? now).id : now.id;
      if (s.who && (f.phase === 'closed' || shown)) v.song.who = { n: name(s.who), t: s.who.t, ms: s.who.ms };
      if (who === 'console') v.song.more = Math.max(0, s.queue.length - 1);
      if (f.phase === 'final') v.rows = rankSongs(s.got).map((p) => [name(p), p.c, p.r]);
    }
  }
  if (who === 'attendee') return v;
  if (f.phase === 'open' || f.phase === 'closing' || f.phase === 'closed') {
    v.count = count;
    if (phones) v.phones = phones;
  }
  if (who === 'console' && rp.missing) v.missing = rp.missing;
  if ((f.phase === 'final' || f.phase === 'ended') && rp.winners) {
    // 主辦選了歡迎牆不顯示姓名：贏家要請上台，還是要認得出來，用遮過的名字
    const mode = rp.mode === 'off' ? 'masked' : rp.mode ?? 'masked';
    v.winners = rp.winners.map((w) => ({ n: who === 'console' ? w.n : welcomeName(mode, w.n, w.k), t: w.t }));
  }
  return v;
}

/** 分片用來檢查答案的時段：倒數內可以改；第二輪起只收還沒淘汰的人。 */
export function partyWindow(rp: RoomParty | null | undefined): QuizWindow | null {
  const f = rp?.flow;
  if (!rp || !f || (f.phase !== 'open' && f.phase !== 'closing') || f.at === undefined || f.end === undefined) return null;
  if (rp.kind === 'song') return rp.opts.buzz ? { round: f.round, at: f.at, end: f.end, n: 0, buzz: true } : null;
  return { round: f.round, at: f.at, end: f.end, n: f.n, ...(byTable(rp.kind) ? { shake: true as const } : { edit: true as const }), ...(rp.alive ? { only: rp.alive } : {}) };
}

/** 收到的答案裡算數的：每人最後一次、時間內、選項對、還沒淘汰。 */
export function takePicks(rows: readonly AnswerRow[], rp: Pick<RoomParty, 'alive'>, n: number, start: number, end: number): PartyPick[] {
  const alive = rp.alive && new Set(rp.alive);
  const last = new Map<string, AnswerRow>();
  for (const r of rows) {
    if (r.c < 0 || r.c >= n || !acceptsPick(r.at, start, end) || (alive && !alive.has(r.a))) continue;
    const old = last.get(r.a);
    if (!old || r.at >= old.at) last.set(r.a, r);
  }
  return [...last.values()].map((r) => [r.a, r.c] as const);
}

/** 坐在哪一桌（已經報到的人） */
export interface PartySeat { a: string; t: string | null }
/** 截止時算出各桌的成績：每個人的次數不會超過這段時間搖得出來的。 */
export function shakeRows(rows: readonly AnswerRow[], people: readonly PartySeat[], f: PartyFlow, avg: boolean): ShakeRow[] {
  const cap = shakeCap(f.end!, f.at!, f.end!);
  const n = new Map<string, number>();
  for (const r of rows) n.set(r.a, Math.max(n.get(r.a) ?? 0, Math.min(r.c, cap)));
  return rankTables(n, people, avg);
}

/** 下一次要自己往前走的時間；要等人按的是 null。 */
export function partyDueAt(f: PartyFlow): number | null {
  if (f.phase === 'ready') return f.readyUntil ?? null;
  if (f.phase === 'open') return f.end ?? null;
  if (f.phase === 'closing') return (f.end ?? 0) + GRACE_MS + COLLECT_MARGIN_MS;
  return null;
}
/** 前奏搶答有人按了：不用等時間到，過一下就看誰最快 */
export const partyNextAt = (rp: RoomParty): number | null =>
  (rp.flow.phase === 'open' && rp.song?.first !== undefined ? rp.song.first + BUZZ_WAIT_MS : partyDueAt(rp.flow));
/** 手機重新連上時要不要告訴它剛才選了什麼（搖了幾下）：抖抖樂公布名次之後畫面上還有「你搖了幾下」 */
export const tellsPick = (phase: PartyView['phase']): boolean => ['open', 'closing', 'closed', 'reveal', 'final'].includes(phase);
export const partyLive = (rp: RoomParty | null | undefined): boolean => !!rp && rp.flow.phase !== 'ended';
