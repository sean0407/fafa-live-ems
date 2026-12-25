// 資料保存的日期（官網的時間軸用）。真正刪除的時間由資料庫算（usable_until、retention_registry），這裡照同一條規則。

export interface KeepDates { /** 活動日 */ event: string; /** 最後一天還能操作 */ usable: string; /** 名單、報到、作答保留到這一天 */ roster: string; /** 中獎清冊保留到這一天 */ winners: string }

const add = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** date：YYYY-MM-DD；不是日期、或年份還沒打完（日期欄逐字輸入 2027 時會先給 0002、0020、0202）時回 null。 */
export function keepDates(date: string): KeepDates | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`)) || add(date, 0) !== date) return null;
  if (date < '2000' || date >= '2100') return null;
  return { event: date, usable: add(date, 7), roster: add(date, 90), winners: `${Number(date.slice(0, 4)) + 1}-03-31` };
}

/** 第一次輸入個人資料的地方（自助報到、報到站登入、現場新增）放的一行告知；後面接「隱私權說明」連結。天數照上面的規則，細節在隱私權頁。 */
export const PRIVACY_NOTICE = '資料由主辦單位用於報到與活動進行，保存到活動後 90 天（中獎資料較久）。';
