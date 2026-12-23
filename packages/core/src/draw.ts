/**
 * 抽獎的核心：不偏差的抽選、資格規則、獎池指紋。
 * 線上由伺服器在資料庫交易裡呼叫，離線由持有主控權的控台呼叫，是同一份程式（design.md 6.2）。
 *
 * 這裡沒有任何「指定誰會中」的參數（AC-DRW-07）：能影響結果的只有獎池、名額與亂數。
 */

/** 亂數來源：回傳 n 個位元組。正式環境一律用 secureRandom（密碼學等級）；測試才換成別的，用來把所有可能跑一遍。 */
export type RandomBytes = (n: number) => Uint8Array;

/** 正式用的亂數來源（Web Crypto）。 */
export const secureRandom: RandomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));

/** 獎項圖片的大小與最長邊上限。瀏覽器上傳前會先縮到這個大小以內。 */
export const PRIZE_IMAGE_MAX_BYTES = 150 * 1024;
export const PRIZE_IMAGE_MAX_SIDE = 1024;
export const PRIZE_ANIMATIONS = ['slot', 'cards', 'balls'] as const;
export type PrizeAnimation = (typeof PRIZE_ANIMATIONS)[number];

/** 清冊用：獎品類型與價值依據（選填；扣繳申報時會用到）。 */
export const PRIZE_TYPES: Record<string, string> = { cash: '現金', voucher: '禮券', goods: '實物' };
export const VALUE_BASES: Record<string, string> = { invoice: '發票', receipt: '收據', cost: '成本' };
/** 作廢原因的說法（控台、清冊、稽核匯出共用）。 */
/** 整輪取消的原因（控台選；稽核匯出用同一份文字）。 */
export const CANCEL_REASONS = ['mistake', 'rehearsal', 'host', 'other'] as const;
export type CancelReason = (typeof CANCEL_REASONS)[number];
export const CANCEL_REASON_LABELS: Record<string, string> = { mistake: '操作錯誤', rehearsal: '測試或彩排', host: '主持人要求重來', other: '其他' };

export const VOID_REASON_LABELS: Record<string, string> = { absent: '不在場', declined: '放棄', ineligible: '資格不符', mistake: '操作錯誤' };

/** 一次抽獎的獎池上限（也是一場活動的人數上限等級）。 */
export const MAX_POOL = 100_000;

/**
 * 在 0 到 n-1 之間不偏差地取一個整數。
 * 直接取餘數會讓前面幾個數字多一點機會；這裡把會造成不公平的那一小段亂數丟掉重取（拒絕取樣），
 * 留下來的每個數字機會完全一樣。
 */
export function uniformInt(n: number, random: RandomBytes): number {
  if (!Number.isInteger(n) || n < 1 || n > 0x1_0000_0000) throw new Error('n 必須是 1 到 2^32 的整數');
  if (n === 1) return 0;
  const bytes = n <= 0x100 ? 1 : n <= 0x1_0000 ? 2 : n <= 0x100_0000 ? 3 : 4;
  const space = 2 ** (8 * bytes);
  const limit = space - (space % n);
  for (;;) {
    const got = random(bytes);
    if (got.length !== bytes) throw new Error('亂數來源回傳的長度不對');
    let v = 0;
    for (const b of got) v = v * 256 + b;
    if (v < limit) return v % n;
  }
}

/**
 * 從獎池抽出 count 位，回傳順序就是抽出的順位。每個人被抽中的機會一樣，每一種排列的機會也一樣
 * （Fisher–Yates 洗牌，只洗前 count 個位置）。不會改動傳進來的陣列。
 */
export function pickWinners<T>(pool: readonly T[], count: number, random: RandomBytes): T[] {
  if (!Number.isInteger(count) || count < 0) throw new Error('名額必須是 0 以上的整數');
  if (pool.length > MAX_POOL) throw new Error('獎池太大');
  if (count > pool.length) throw new Error('名額比獎池人數多');
  const items = pool.slice();
  for (let i = 0; i < count; i++) {
    const j = i + uniformInt(items.length - i, random);
    const picked = items[j] as T;
    items[j] = items[i] as T;
    items[i] = picked;
  }
  return items.slice(0, count);
}

/**
 * 從一批參加者編號抽出 count 位。先把編號排序（和資料庫的做法一樣），所以同一批人不管傳進來的順序如何，
 * 用同一串亂數一定得到同一個結果。
 */
export function pickFromPool(ids: readonly string[], count: number, random: RandomBytes): string[] {
  return pickWinners([...ids].sort(), count, random);
}

/**
 * 獎池指紋：獎池裡所有參加者編號排序後，一行一個，做 SHA-256（十六進位）。
 * 事後可以用同一份名單重算，確認當時的獎池就是這些人（稽核匯出，AC-DRW-10）。
 */
export async function poolFingerprint(ids: readonly string[]): Promise<string> {
  const text = ids.slice().sort().join('\n');
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('');
}

// ---------------------------------------------------------------- 資格規則（AC-DRW-03）

export interface PrizeRules {
  /** 名單上「抽獎資格」是「否」的人不能抽 */
  requireEligible: boolean;
  /** 只限這些身分類別；空的表示不限 */
  categories: string[];
  /** 只限這些部門；空的表示不限 */
  departments: string[];
  /** 有其中一個標籤就可以；空的表示不限 */
  tags: string[];
  /** 到職日在這一天（含）以前才可以，YYYY-MM-DD；null 表示不限。沒填到職日的人在有設定時不符合 */
  hiredOnOrBefore: string | null;
  /** 要已報到（人在現場） */
  requireCheckedIn: boolean;
  /** 已經中過獎的人不能再抽 */
  excludeWinners: boolean;
}

export const DEFAULT_RULES: PrizeRules = {
  requireEligible: true, categories: [], departments: [], tags: [], hiredOnOrBefore: null, requireCheckedIn: true, excludeWinners: true,
};

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CATEGORIES = ['employee', 'family', 'vendor', 'guest'];

/** 是不是日曆上真的有的一天（2 月 30 日會被 Date 自動往後推，這裡不算）。 */
export function isRealDate(s: string): boolean {
  if (!DATE.test(s)) return false;
  const t = Date.parse(`${s}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s;
}

function textList(v: unknown, maxItems: number, maxLength: number): string[] | null {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > maxItems) return null;
  const out: string[] = [];
  for (const x of v) {
    if (typeof x !== 'string') return null;
    const t = x.trim();
    // 控制字元與壞掉的字碼資料庫存不進去，名單上也不會有
    if (t === '' || t.length > maxLength || /[\p{Cc}\p{Cs}]/u.test(t)) return null;
    if (!out.includes(t)) out.push(t);
  }
  return out;
}

/** 檢查並整理主辦送來的規則；內容不對回 null。沒寫的項目用預設值。 */
export function parseRules(raw: unknown): PrizeRules | null {
  if (raw === undefined || raw === null) return { ...DEFAULT_RULES };
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const flag = (k: keyof PrizeRules): boolean | null => (o[k] === undefined ? (DEFAULT_RULES[k] as boolean) : typeof o[k] === 'boolean' ? (o[k] as boolean) : null);
  const requireEligible = flag('requireEligible');
  const requireCheckedIn = flag('requireCheckedIn');
  const excludeWinners = flag('excludeWinners');
  const categories = textList(o.categories, CATEGORIES.length, 20);
  const departments = textList(o.departments, 200, 60);
  // 名單上合法的部門與標籤都要能拿來設資格（長度上限和名單一樣寬）
  // 名單上合法的標籤都要能拿來設資格：名單一個人的標籤合計最多 200 字，單一標籤也就最多 200 字
  const tags = textList(o.tags, 200, 200);
  const hired = o.hiredOnOrBefore === undefined || o.hiredOnOrBefore === null || o.hiredOnOrBefore === '' ? null : o.hiredOnOrBefore;
  if (requireEligible === null || requireCheckedIn === null || excludeWinners === null || !categories || !departments || !tags) return null;
  if (categories.some((c) => !CATEGORIES.includes(c))) return null;
  if (hired !== null && (typeof hired !== 'string' || !isRealDate(hired))) return null;
  return { requireEligible, categories, departments, tags, hiredOnOrBefore: hired, requireCheckedIn, excludeWinners };
}

export interface DrawCandidate {
  lotteryEligible: boolean;
  category: string;
  department: string | null;
  tags: readonly string[];
  /** YYYY-MM-DD */
  hireDate: string | null;
  checkedIn: boolean;
  /** 這場活動已經有一筆有效的得獎紀錄（含還沒揭曉的） */
  alreadyWon: boolean;
}

/** 這個人符不符合這個獎項的資格。資料庫裡有同一套規則的 SQL 版本（app.prize_pool），兩邊由測試比對。 */
export function isEligible(a: DrawCandidate, rules: PrizeRules): boolean {
  if (rules.requireEligible && !a.lotteryEligible) return false;
  if (rules.categories.length > 0 && !rules.categories.includes(a.category)) return false;
  if (rules.departments.length > 0 && !rules.departments.includes(a.department ?? '')) return false;
  if (rules.tags.length > 0 && !a.tags.some((t) => rules.tags.includes(t))) return false;
  if (rules.hiredOnOrBefore !== null && (a.hireDate === null || a.hireDate > rules.hiredOnOrBefore)) return false;
  if (rules.requireCheckedIn && !a.checkedIn) return false;
  if (rules.excludeWinners && a.alreadyWon) return false;
  return true;
}
