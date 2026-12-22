/**
 * 這個執行個體最近送出過的圖。全場手機幾乎同時來要同一張：
 * - 同一張圖同時只讀一次資料庫，其他人等同一個結果；
 * - 放 60 秒就重新向資料庫確認（換掉或移除的圖，舊網址最慢 60 秒後就讀不到）；
 * - 以總位元組數為上限，最久沒用到的先丟。
 */
export interface CachedAsset { type: string; bytes: Uint8Array }

export class AssetCache {
  private entries = new Map<string, { value: CachedAsset; expires: number }>();
  private pending = new Map<string, Promise<CachedAsset | null>>();
  private total = 0;

  constructor(
    private readonly maxBytes = 16 * 1024 * 1024,
    private readonly ttlMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** load 回 null（沒有這張圖）不會被記住；load 失敗時，一起等的人都收到同一個錯誤，下一個人再重讀。 */
  async get(key: string, load: () => Promise<CachedAsset | null>): Promise<CachedAsset | null> {
    const hit = this.entries.get(key);
    if (hit) {
      if (hit.expires > this.now()) {
        this.entries.delete(key);
        this.entries.set(key, hit); // 剛用過的排到最後
        return hit.value;
      }
      this.drop(key);
    }
    const waiting = this.pending.get(key);
    if (waiting) return waiting;
    const p: Promise<CachedAsset | null> = load().then((value) => {
      if (value && this.pending.get(key) === p) this.put(key, value);
      return value;
    }).finally(() => { if (this.pending.get(key) === p) this.pending.delete(key); });
    this.pending.set(key, p);
    return p;
  }

  /** 這個前綴的都丟掉（這場活動換了圖）。正在讀的那一筆讀完也不留。 */
  purge(prefix: string): void {
    for (const key of [...this.entries.keys()]) if (key.startsWith(prefix)) this.drop(key);
    for (const key of [...this.pending.keys()]) if (key.startsWith(prefix)) this.pending.delete(key);
  }

  get size(): number { return this.entries.size; }
  get bytes(): number { return this.total; }

  private put(key: string, value: CachedAsset): void {
    if (value.bytes.byteLength > this.maxBytes) return;
    this.drop(key);
    this.entries.set(key, { value, expires: this.now() + this.ttlMs });
    this.total += value.bytes.byteLength;
    for (const oldest of this.entries.keys()) {
      if (this.total <= this.maxBytes) break;
      this.drop(oldest);
    }
  }

  private drop(key: string): void {
    const e = this.entries.get(key);
    if (!e) return;
    this.total -= e.value.bytes.byteLength;
    this.entries.delete(key);
  }
}
