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
import { acceptsAnswer } from '@fafa/core';

/** 正在作答的那一題：第幾次出題、開始與截止（伺服器時間）、有幾個選項。 */
export interface QuizWindow {
  round: number;
  at: number;
  end: number;
  n: number;
}

export interface Snapshot {
  seq: number;
  scene: string;
  quiz?: QuizWindow | null;
  offline?: boolean;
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
  private pending: { row: AnswerRow; key: string }[] = [];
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
    const seen = this.answered.get(key);
    // 已經收過的：照樣回「已收到」（手機重連後重送，不能因為已經截止就讓它以為沒送到）
    if (seen === 'stored') {
      reply(true);
      return 'duplicate';
    }
    if (seen) {
      seen.push(reply);
      return 'duplicate';
    }
    const w = snap.quiz;
    if (!w || w.round !== q || c >= w.n) return 'closed';
    const now = this.deps.now();
    if (!acceptsAnswer(now, w.end)) return 'late';
    this.answered.set(key, [reply]);
    this.choices.set(key, c);
    this.pending.push({ key, row: { a: attendeeId, q, c, id, at: now, ...(ms === undefined ? {} : { ms }) } });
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
    for (const a of new Set(connected)) if (this.answered.get(`${a}:${round}`) !== 'stored') n += 1;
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
    const byRound = new Map<number, { row: AnswerRow; key: string }[]>();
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
      for (const b of items) {
        const waiting = this.answered.get(b.key);
        if (ok) this.answered.set(b.key, 'stored');
        else { this.answered.delete(b.key); this.choices.delete(b.key); }
        if (Array.isArray(waiting)) for (const r of waiting) r(ok);
      }
      if (ok) {
        const n = (this.stored.get(round) ?? 0) + items.length;
        this.stored.set(round, n);
        this.deps.report?.(round, n);
      }
    }
  }

  /**
   * EventRoom 截止時來收這一題的答案：先把還在記憶體裡的寫進去，再讀出這一題全部的答案。
   * 更早的題目已經計過分，順便清掉（儲存空間只是暫存）。
   */
  async collect(round: number): Promise<AnswerRow[]> {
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
    const seen = new Set<string>();
    const rows: AnswerRow[] = [];
    for (const [k, batch] of all) {
      if (roundOfKey(k) !== round) continue;
      for (const r of batch) {
        if (seen.has(r.a)) continue;
        seen.add(r.a);
        rows.push(r);
      }
    }
    return rows;
  }

  /** 問答結束：答案都已經寫進資料庫，暫存的全部清掉（作答紀錄是個資，不留副本）。 */
  async purge(): Promise<void> {
    await this.ensureLoaded();
    await this.flush();
    const all = await this.deps.listBatches('ans:');
    if (all.length > 0) await this.deps.deleteBatches(all.map(([k]) => k));
    for (const [k, v] of [...this.answered]) if (v === 'stored') { this.answered.delete(k); this.choices.delete(k); }
    this.stored.clear();
  }

  /**
   * 這個人在這一題已經寫進儲存空間的選項；沒有就是 null。
   * 還在等寫入的先等這一批寫完：寫不進去的不能告訴手機「已收到」，手機要自己重送。
   */
  async choiceOf(attendeeId: string, round: number): Promise<number | null> {
    await this.ensureLoaded();
    const key = `${attendeeId}:${round}`;
    if (Array.isArray(this.answered.get(key))) await this.flush().catch(() => undefined);
    return this.answered.get(key) === 'stored' ? this.choices.get(key) ?? null : null;
  }

  private ensureLoaded(): Promise<void> {
    // 讀取失敗時清掉，下一次再讀（不然這一片之後永遠收不了答案）；讀完整份才換上去
    this.loaded ??= this.deps.listBatches('ans:').then((batches) => {
      const answered = new Map<string, 'stored'>();
      const stored = new Map<number, number>();
      const choices = new Map<string, number>();
      for (const [k, rows] of batches) {
        const round = roundOfKey(k);
        for (const r of rows) {
          answered.set(`${r.a}:${r.q}`, 'stored');
          if (!choices.has(`${r.a}:${r.q}`)) choices.set(`${r.a}:${r.q}`, r.c);
        }
        stored.set(round, (stored.get(round) ?? 0) + rows.length);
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
