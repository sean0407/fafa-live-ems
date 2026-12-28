// 價格表與訂單金額（spec 5.2、P5、P6、AC-PLT-04）。
// 官網、下單頁、伺服器都用這一份算；資料庫的 price_tiers 只記「哪些級距開放」，人數與價格要和這裡一樣（API 測試會比對）。

/** 價格還沒定案：官網與下單頁會標「暫定」。定案後改成 false，標示就一起消失。 */
export const PRICES_TENTATIVE: boolean = true;

export type TierKey = 't100' | 't300' | 't500' | 't1000' | 't2000' | 't3000';
export interface Tier { key: TierKey; min: number; max: number; price: number; label: string }

/** 人數級距：看名單人數。含稅、每場、三個功能全包。 */
export const TIERS: readonly Tier[] = [
  { key: 't100', min: 1, max: 100, price: 34000, label: '100 人內' },
  { key: 't300', min: 101, max: 300, price: 64000, label: '101 ～ 300 人' },
  { key: 't500', min: 301, max: 500, price: 94000, label: '301 ～ 500 人' },
  { key: 't1000', min: 501, max: 1000, price: 144000, label: '501 ～ 1,000 人' },
  { key: 't2000', min: 1001, max: 2000, price: 214000, label: '1,001 ～ 2,000 人' },
  { key: 't3000', min: 2001, max: 3000, price: 294000, label: '2,001 ～ 3,000 人' },
];

/** 系統一場最多幾人；超過就沒有對應的級距。 */
export const SELF_ORDER_MAX = 3000;

/** 超過這個人數寫「客製洽談」，不公開價格。平台談好、開放級距後，下單頁才看得到那一級的金額。 */
export const LISTED_MAX = 300;
export const isListed = (t: { max: number }): boolean => t.max <= LISTED_MAX;

export type AddonKey = 'setup' | 'remote' | 'onsite';
/** note：下單頁「?」的說明，一句話講做什麼、不做什麼 */
export interface Addon { key: AddonKey; price: number; label: string; short: string; note: string }
export const ADDONS: readonly Addon[] = [
  { key: 'setup', price: 15000, label: '代客設定', short: '代客設定',
    note: '活動前幫你匯入名單，設好獎項與題目。名單、獎項與題目由你提供；不含當晚支援。' },
  { key: 'remote', price: 30000, label: '當晚遠端顧場（含一次遠端彩排）', short: '遠端顧場',
    note: '你操作，我們在線上陪同：活動前視訊彩排一次，當天從入席前 1 小時待命到散場後半小時。不到現場。' },
  { key: 'onsite', price: 75000, label: '到場控台人員（含彩排，交通另計）', short: '到場控台',
    note: '我們派人到會場操作控台，活動前彩排一次，當天從入席前 1 小時到散場後半小時。交通費另計；不含主持，也不帶電腦、投影與網路設備。' },
];

/** 三種人力服務各做什麼（官網對照表）。true＝有，false＝沒有，文字＝怎麼做。 */
export const ADDON_SCOPE: readonly { task: string; by: Record<AddonKey, boolean | string> }[] = [
  { task: '匯入名單，設好獎項與題目', by: { setup: true, remote: false, onsite: false } },
  { task: '活動前彩排一次', by: { setup: false, remote: '視訊', onsite: true } },
  { task: '入席前 1 小時確認設備連線', by: { setup: false, remote: '線上', onsite: '到場' } },
  { task: '活動中待命，排除問題', by: { setup: false, remote: '線上', onsite: '到場' } },
  { task: '操作控台的人', by: { setup: false, remote: '你', onsite: '我們' } },
  { task: '散場後確認中獎清冊', by: { setup: false, remote: true, onsite: true } },
];

/** 早鳥 8 折：在這個時間「之前」建立的訂單（2027-03-31 23:59:59 台北時間以前）。 */
export const EARLY_BIRD_END = Date.parse('2027-04-01T00:00:00+08:00');
export const EARLY_BIRD_RATE = 0.8;

/** 組織折扣（活動公司場數折扣），由平台管理員設定。 */
export type OrgDiscount = 'none' | 'five' | 'ten';
export const ORG_DISCOUNTS: Record<OrgDiscount, { rate: number; label: string }> = {
  none: { rate: 1, label: '無' },
  five: { rate: 0.8, label: '活動公司 5 場以上 8 折' },
  ten: { rate: 0.7, label: '活動公司 10 場以上 7 折' },
};

export type DiscountKind = 'early' | 'five' | 'ten';
export const DISCOUNT_LABELS: Record<DiscountKind, string> = {
  early: '早鳥 8 折',
  five: ORG_DISCOUNTS.five.label,
  ten: ORG_DISCOUNTS.ten.label,
};

export const tierOf = (key: unknown): Tier | null => TIERS.find((t) => t.key === key) ?? null;
export const isAddon = (key: unknown): key is AddonKey => ADDONS.some((a) => a.key === key);

/** 名單人數對應的級距；0 人算最小的級距，超過 3,000 人回 null（客製洽談）。 */
export function tierFor(people: number): Tier | null {
  if (!Number.isFinite(people) || people > SELF_ORDER_MAX) return null;
  return TIERS.find((t) => people <= t.max) ?? null;
}

export interface Quote {
  tier: TierKey;
  addons: AddonKey[];
  base: number;
  discount: DiscountKind | null;
  rate: number;
  sessionFee: number;
  addonTotal: number;
  total: number;
}

/**
 * 算訂單金額：折扣不疊加、取較優惠的一個；只打在場次費、不含加購；折後四捨五入到元。
 * at：下單時間（早鳥看這個）。同樣優惠時標示早鳥。
 */
export function quote(input: { tier: TierKey; addons: readonly AddonKey[]; orgDiscount: OrgDiscount; at: number }): Quote {
  const tier = tierOf(input.tier);
  if (!tier) throw new Error('沒有這個級距');
  const addons = ADDONS.filter((a) => input.addons.includes(a.key)).map((a) => a.key);
  const options: { kind: DiscountKind; rate: number }[] = [];
  if (input.at < EARLY_BIRD_END) options.push({ kind: 'early', rate: EARLY_BIRD_RATE });
  if (input.orgDiscount !== 'none') options.push({ kind: input.orgDiscount, rate: ORG_DISCOUNTS[input.orgDiscount].rate });
  const best = options.reduce<{ kind: DiscountKind; rate: number } | null>((b, o) => (!b || o.rate < b.rate ? o : b), null);
  const rate = best?.rate ?? 1;
  const sessionFee = Math.round(tier.price * rate);
  const addonTotal = ADDONS.filter((a) => addons.includes(a.key)).reduce((s, a) => s + a.price, 0);
  return { tier: tier.key, addons, base: tier.price, discount: best?.kind ?? null, rate, sessionFee, addonTotal, total: sessionFee + addonTotal };
}

/** 開通後的使用期限：活動日後第 7 天結束（台北時間），也就是第 8 天 00:00。date 是 YYYY-MM-DD。 */
export function usableUntil(date: string): number {
  const [y, m, d] = date.slice(0, 10).split('-').map(Number) as [number, number, number];
  return Date.UTC(y, m - 1, d + 8) - 8 * 3600_000;
}

/** 金額顯示：NT$12,800 */
export const ntd = (n: number): string => `NT$${n.toLocaleString('en-US')}`;

/**
 * 匯款資訊。正式的收款帳戶還沒設定（U7），目前是標明「範例」的假資料，不能拿來收款。
 * placeholder 為 true 時，畫面會提醒這是範例。
 */
export const TRANSFER_INFO = {
  placeholder: true,
  bank: '範例銀行（正式帳戶待提供）',
  bankCode: '000',
  account: '0000-0000-0000',
  name: '範例戶名',
} as const;
