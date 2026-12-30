/**
 * 分片房間的狀態與作答邏輯，不依賴 Cloudflare，方便測試（shard.ts 是外殼）。
 *
 * - 目前狀態：物件每次醒來都向 EventRoom 重新登記取得，不信任存起來的舊值；
 *   廣播只接受 seq 比手上新的，避免亂序到達時被舊狀態蓋掉。
 * - 作答：只收「現在正在作答的那一題」的答案，截止加寬限之後到的不收（AC-QUZ-04）；
 *   同一人同一題只收第一次；先在記憶體累積，成批寫入成功才回覆。
 *   物件醒來後從已存的批次重建「答過了」清單，重啟後重送也不會存兩筆。
 * - 截止時 EventRoom 來收這一題的答案（collect），順便清掉更早的題目。
 */
import { acceptsAnswer, acceptsPick } from '@fafa/core';
import { shakeCap } from '@fafa/core/shake';
import { buzzMs, type Buzz } from '@fafa/core/song';

/** 正在作答的那一題：第幾次出題、開始與截止（伺服器時間）、有幾個選項。 */
export interface QuizWindow {
  round: number;
  at: number;
  end: number;
  n: number;
  /** 團康遊戲：倒數內可以改，以最後一次為準 */
  edit?: true;
  /** 抖抖樂：收的是搖了幾下，不是選項 */
  shake?: true;
  /** 前奏搶答：收的是誰按了、幾毫秒 */
  buzz?: true;
  /** 團康遊戲第二輪起：只收這些人的 */
  only?: string[];
}

export interface Snapshot {
  seq: number;
  scene: string;
  quiz?: QuizWindow | null;
  /** 團康遊戲還沒淘汰的人；null 或沒有是大家都在 */
  alive?: string[] | null;
  offline?: boolean;
  /** 照片牆：每人可以傳幾張，0 是現在沒在收 */
  photo?: number;
}

export interface AnswerRow {
  /** 參加者 */
  a: string;
  /** 第幾次出題 */
  q: number;
  /** 選項 */
  c: number;
  id: string;
  /** 分片收到的時間（伺服器時間） */
  at: number;
  /** 手機量到的作答時間 */
  ms?: number;
  /** 可以改的那一種：同一人好幾筆，以最後一筆為準 */
  e?: 1;
}

export interface ShardDeps {
  /** 向 EventRoom 登記並取得目前狀態 */
  join(): Promise<Snapshot>;
  putBatch(key: string, rows: AnswerRow[]): Promise<void>;
  /** 列出已存的批次（prefix 是 ans: 或 ans:<第幾次出題>:） */
  listBatches(prefix: string): Promise<[string, AnswerRow[]][]>;
  deleteBatches(keys: string[]): Promise<void>;
  /** 這一題這一片已經收到幾個答案（給控台顯示已作答人數） */
  report?(round: number, count: number): void;
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const JOIN_TIMEOUT_MS = 5_000;
export const FLUSH_ATTEMPTS = 3;

type Reply = (ok: boolean) => void;
/** 等著寫的一筆；replies 只有可以改的那一種有（其他的等在 answered 裡） */
interface Item { row: AnswerRow; key: string; replies?: Reply[] }
export type SubmitResult = 'queued' | 'duplicate' | 'late' | 'closed';

const batchKey = (round: number, now: number) => `ans:${round}:${now}:${Math.random().toString(36).slice(2, 10)}`;
const roundOfKey = (key: string) => Number(key.split(':')[1]);

export class ShardCore {
  private snapshot: Snapshot | null = null;
  private joining: Promise<Snapshot> | null = null;
  private loaded: Promise<void> | null = null;
  /** `${參加者}:${第幾次出題}` → 已寫入，或還在等寫入（附上等待回覆的連線） */
  private readonly answered = new Map<string, 'stored' | Reply[]>();
  /** 每一題已經寫入幾個答案 */
  private readonly stored = new Map<number, number>();
  /** `${參加者}:${第幾次出題}` → 選了哪個選項（手機重新連上時告訴它自己選了什麼） */
  private readonly choices = new Map<string, number>();
  /** 抖抖樂這一場每個人到現在搖了幾下。只放記憶體：手機每秒送總數，物件重啟後下一秒就補回來 */
  private shook: { round: number; n: Map<string, number> } | null = null;
  private pending: Item[] = [];
  /** 哪幾次出題是可以改的（截止之後才送到的更改不能回「已收到」） */
  private readonly edits = new Set<number>();
  /** 可以改的那一種：這個人最後送來、還沒確定寫好的選擇。改來改去時，要等最後那一次寫好才能回「已收到」 */
  private readonly latest = new Map<string, number>();
  /** 還沒淘汰的人（同一份名單只轉一次） */
  private members: { list: string[]; set: Set<string> } | null = null;
  private flushing: Promise<void> = Promise.resolve();

  constructor(private readonly deps: ShardDeps) {}

  /** 目前狀態；冷啟動時向 EventRoom 取，最多等 JOIN_TIMEOUT_MS。 */
  async current(): Promise<Snapshot> {
    if (this.snapshot) return this.snapshot;
    this.joining ??= withTimeout(this.deps.join(), JOIN_TIMEOUT_MS, '房間沒有回應').finally(() => {
      this.joining = null;
    });
    const snap = await this.joining;
    this.apply(snap);
    return this.snapshot!;
  }

  /** 手上的這一份（還沒問過房間是 null） */
  latestSnap(): Snapshot | null { return this.snapshot ?? null; }

  /** 收到廣播：比手上新才採用，回傳要不要轉發給手機。 */
  apply(snap: Snapshot): boolean {
    if (this.snapshot && snap.seq <= this.snapshot.seq) return false;
    this.snapshot = snap;
    return true;
  }

  /**
   * 收一個答案。reply(true) 表示已安全寫入；寫入失敗會讓這題可以重送。
   * 不是正在作答的那一題、選項超出範圍：closed；超過截止加寬限：late（這兩種不回覆，由外殼告訴手機）。
   */
  async submit(attendeeId: string, q: number, c: number, id: string, ms: number | undefined, reply: Reply): Promise<SubmitResult> {
    await this.ensureLoaded();
    // 先拿到作答時段，再去重：去重檢查到登記之間不能有 await，不然同一人同時送兩次會兩筆都進來
    const snap = await this.current();
    const key = `${attendeeId}:${q}`;
    const w = snap.quiz;
    const seen = (w?.edit || this.edits.has(q)) && (this.latest.get(key) ?? this.choices.get(key)) !== c ? undefined : this.answered.get(key);
    // 同一個選擇還在等著寫：一起等（latest 有值就是還沒寫好）
    if (w?.edit && this.latest.has(key)) return this.change(w, attendeeId, key, { a: attendeeId, q, c, id, at: this.deps.now(), e: 1 }, reply);
    // 已經收過的：照樣回「已收到」（手機重連後重送，不能因為已經截止就讓它以為沒送到）
    if (seen === 'stored') {
      reply(true);
      return 'duplicate';
    }
    if (seen) {
      seen.push(reply);
      return 'duplicate';
    }
    if (w?.edit) return this.change(w, attendeeId, key, { a: attendeeId, q, c, id, at: this.deps.now(), e: 1 }, reply);
    if (!w || w.round !== q || c >= w.n) return 'closed';
    const now = this.deps.now();
    if (!acceptsAnswer(now, w.end)) return 'late';
    this.answered.set(key, [reply]);
    this.choices.set(key, c);
    this.pending.push({ key, row: { a: attendeeId, q, c, id, at: now, ...(ms === undefined ? {} : { ms }) } });
    return 'queued';
  }

  /** 收一次「總共搖了幾下」：不會變少，也不會超過這段時間搖得出來的次數。回傳收不收。 */
  async shake(attendeeId: string, q: number, n: number): Promise<boolean> {
    const w = (await this.current()).quiz;
    const now = this.deps.now();
    if (!w?.shake || w.round !== q || !acceptsPick(now, w.at, w.end)) return false;
    if (this.shook?.round !== q) this.shook = { round: q, n: new Map() };
    this.shook.n.set(attendeeId, Math.max(this.shook.n.get(attendeeId) ?? 0, Math.min(n, shakeCap(now, w.at, w.end))));
    return true;
  }
  private buzzed: { round: number; ms: Map<string, number> } | null = null;
  /** 收一次搶答：同一首同一個人只算第一次。回傳要告訴房間的；不收是 null。 */
  async buzz(attendeeId: string, q: number, said: number): Promise<Buzz | null> {
    const w = (await this.current()).quiz;
    const now = this.deps.now();
    if (!w?.buzz || w.round !== q || !acceptsPick(now, w.at, w.end)) return null;
    if (this.buzzed?.round !== q) this.buzzed = { round: q, ms: new Map() };
    const ms = this.buzzed.ms.get(attendeeId) ?? buzzMs(said, now - w.at);
    if (ms === null) return null;
    this.buzzed.ms.set(attendeeId, ms);
    return [attendeeId, ms];
  }
  /** 這一場目前每個人搖了幾下 */
  shakes(round: number): [string, number][] { return this.shook?.round === round ? [...this.shook.n] : []; }

  /** 這個人還沒淘汰 */
  isIn(attendeeId: string): boolean {
    const list = this.snapshot?.alive;
    if (!list) return true;
    if (this.members?.list !== list) this.members = { list, set: new Set(list) };
    return this.members.set.has(attendeeId);
  }

  /** 可以改的答案：每改一次多寫一筆，收的時候以截止前的最後一筆為準。 */
  private change(w: QuizWindow, attendeeId: string, key: string, row: AnswerRow, reply: Reply): SubmitResult {
    if (w.round !== row.q || row.c >= w.n || !this.isIn(attendeeId)) return 'closed';
    this.edits.add(row.q);
    if (!acceptsPick(row.at, w.at, w.end)) return row.at < w.at ? 'closed' : 'late';
    this.latest.set(key, row.c);
    // 每一次都留著，收的時候再挑：主持人提前截止的通知比較晚到時，太晚的那一次不能把前面有效的蓋掉
    this.pending.push({ key, row, replies: [reply] });
    return 'queued';
  }

  /** 正在作答的那一題（過了截止就不算）；還不知道目前狀態是 undefined。 */
  openQuiz(): QuizWindow | null | undefined {
    if (!this.snapshot) return undefined;
    const w = this.snapshot.quiz;
    return w && this.deps.now() <= w.end ? w : null;
  }

  /** 這些連著的人裡有幾個這一題還沒作答（同一人連了兩條只算一次）。答案還沒寫進去的也算還沒，和回報的已作答人數才對得起來。 */
  waitingOf(round: number, connected: Iterable<string>): number {
    let n = 0;
    const shook = this.shook?.round === round ? this.shook.n : null;
    for (const a of new Set(connected)) if (!shook?.has(a) && this.isIn(a) && this.answered.get(`${a}:${round}`) !== 'stored') n += 1;
    return n;
  }

  /** 這一題已經寫入幾個答案（物件剛醒來時先從暫存讀回）。 */
  async storedCount(round: number): Promise<number> {
    await this.ensureLoaded();
    return this.stored.get(round) ?? 0;
  }

  hasPending(): boolean {
    return this.pending.length > 0;
  }

  /** 把累積的答案寫成一列；失敗重試，最後仍失敗就讓這些題目可以重送。同一時間只寫一批。 */
  flush(): Promise<void> {
    this.flushing = this.flushing.then(() => this.flushNow(), () => this.flushNow());
    return this.flushing;
  }

  private async flushNow(): Promise<void> {
    const batch = this.pending;
    this.pending = [];
    if (batch.length === 0) return;
    // 同一批可能跨兩題（截止前一刻與下一題開始）：每題各寫一列
    const byRound = new Map<number, Item[]>();
    for (const b of batch) byRound.set(b.row.q, [...(byRound.get(b.row.q) ?? []), b]);
    for (const [round, items] of byRound) {
      const key = batchKey(round, this.deps.now());
      let ok = false;
      for (let i = 0; i < FLUSH_ATTEMPTS && !ok; i++) {
        try {
          await this.deps.putBatch(key, items.map((b) => b.row));
          ok = true;
        } catch {
          if (i < FLUSH_ATTEMPTS - 1) await this.deps.sleep(50 * 2 ** i);
        }
      }
      let fresh = 0;
      for (const b of items) {
        if (b.replies) {
          // 可以改的：寫不進去時原本已經寫好的那一筆還算數
          if (ok) { if (this.answered.get(b.key) !== 'stored') fresh += 1; this.answered.set(b.key, 'stored'); this.choices.set(b.key, b.row.c); }
          if (this.latest.get(b.key) === b.row.c && !this.pending.some((p) => p.key === b.key)) this.latest.delete(b.key);
          for (const r of b.replies) r(ok);
          continue;
        }
        fresh += 1;
        const waiting = this.answered.get(b.key);
        if (ok) this.answered.set(b.key, 'stored');
        else { this.answered.delete(b.key); this.choices.delete(b.key); }
        if (Array.isArray(waiting)) for (const r of waiting) r(ok);
      }
      if (ok) {
        const n = (this.stored.get(round) ?? 0) + fresh;
        this.stored.set(round, n);
        this.deps.report?.(round, n);
      }
    }
  }

  /**
   * EventRoom 截止時來收這一題的答案：先把還在記憶體裡的寫進去，再讀出這一題全部的答案。
   * 更早的題目已經計過分，順便清掉（儲存空間只是暫存）。
   * end：真正的截止時間。可以改的那一種要先丟掉太晚的，再挑每個人最後一次；手機之後看到的也是真正算數的那一個。
   */
  async collect(round: number, end?: number): Promise<AnswerRow[]> {
    await this.ensureLoaded();
    await this.flush();
    const all = await this.deps.listBatches('ans:');
    const old = all.filter(([k]) => roundOfKey(k) < round).map(([k]) => k);
    if (old.length > 0) {
      await this.deps.deleteBatches(old);
      for (const k of [...this.answered.keys()]) if (Number(k.slice(k.lastIndexOf(':') + 1)) < round) this.answered.delete(k);
      for (const k of [...this.choices.keys()]) if (Number(k.slice(k.lastIndexOf(':') + 1)) < round) this.choices.delete(k);
      for (const r of [...this.stored.keys()]) if (r < round) this.stored.delete(r);
    }
    if (this.shook?.round === round) return this.shakes(round).map(([a, n]) => ({ a, q: round, c: n, id: '', at: end ?? 0 }));
    const seen = new Map<string, number>();
    const rows: AnswerRow[] = [];
    for (const [k, batch] of all) {
      if (roundOfKey(k) !== round) continue;
      for (const r of batch) {
        if (r.e && end !== undefined && !acceptsAnswer(r.at, end)) continue;
        const had = seen.get(r.a);
        if (had === undefined) { seen.set(r.a, rows.length); rows.push(r); } else if (r.e && r.at >= rows[had]!.at) rows[had] = r;
      }
    }
    if (end !== undefined && this.edits.has(round)) {
      for (const k of [...this.choices.keys()]) if (Number(k.slice(k.lastIndexOf(':') + 1)) === round) this.choices.delete(k);
      for (const r of rows) this.choices.set(`${r.a}:${round}`, r.c);
    }
    return rows;
  }

  /** 問答結束：答案都已經寫進資料庫，暫存的清掉（作答紀錄是個資，不留副本）。
   * upTo：只清到這一次出題為止。清的動作可能晚到，那時下一場已經開始收答案了，不能一起清掉。
   */
  async purge(upTo = Infinity): Promise<void> {
    await this.ensureLoaded();
    await this.flush();
    const all = await this.deps.listBatches('ans:');
    if (this.shook && this.shook.round <= upTo) this.shook = null;
    const old = all.map(([k]) => k).filter((k) => roundOfKey(k) <= upTo);
    if (old.length > 0) await this.deps.deleteBatches(old);
    for (const [k, v] of [...this.answered]) if (v === 'stored' && Number(k.slice(k.lastIndexOf(':') + 1)) <= upTo) { this.answered.delete(k); this.choices.delete(k); }
    for (const r of [...this.stored.keys()]) if (r <= upTo) this.stored.delete(r);
  }

  /**
   * 這個人在這一題已經寫進儲存空間的選項；沒有就是 null。
   * 還在等寫入的先等這一批寫完：寫不進去的不能告訴手機「已收到」，手機要自己重送。
   */
  async choiceOf(attendeeId: string, round: number): Promise<number | null> {
    if (this.shook?.round === round) return this.shook.n.get(attendeeId) ?? null;
    await this.ensureLoaded();
    const key = `${attendeeId}:${round}`;
    if (Array.isArray(this.answered.get(key)) || this.snapshot?.quiz?.edit) await this.flush().catch(() => undefined);
    return this.answered.get(key) === 'stored' ? this.choices.get(key) ?? null : null;
  }

  private ensureLoaded(): Promise<void> {
    // 讀取失敗時清掉，下一次再讀（不然這一片之後永遠收不了答案）；讀完整份才換上去
    this.loaded ??= this.deps.listBatches('ans:').then((batches) => {
      const answered = new Map<string, 'stored'>();
      const stored = new Map<number, number>();
      const choices = new Map<string, number>();
      const when = new Map<string, number>();
      for (const [k, rows] of batches) {
        let fresh = 0;
        const round = roundOfKey(k);
        for (const r of rows) {
          if (r.e) this.edits.add(r.q);
          const key = `${r.a}:${r.q}`;
          if (!answered.has(key)) fresh += 1;
          answered.set(key, 'stored');
          if (!choices.has(key) || (r.e && r.at >= when.get(key)!)) { choices.set(key, r.c); when.set(key, r.at); }
        }
        stored.set(round, (stored.get(round) ?? 0) + fresh);
      }
      for (const [k, v] of answered) if (!this.answered.has(k)) this.answered.set(k, v);
      for (const [k, c] of choices) if (!this.choices.has(k)) this.choices.set(k, c);
      for (const [r, n] of stored) this.stored.set(r, Math.max(n, this.stored.get(r) ?? 0));
    }, (e: unknown) => {
      this.loaded = null;
      throw e;
    });
    return this.loaded;
  }
}

export function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
