import type { Env } from './env.js';
import { queryOnce } from './db.js';

// 線上洽詢（官網 /contact）：檢查送來的欄位、擋機器人的表單簽章、寄給營運方的通知信。
// 姓名、聯絡方式、內容只進資料庫；通知信、日誌、錯誤紀錄都不寫。

export const LIMITS = { name: 60, company: 80, email: 254, phone: 30, message: 1000, people: 99_999 } as const;
export type Field = 'name' | 'company' | 'email' | 'phone' | 'people' | 'date' | 'message' | 'agree';
/** 表單上填的原文：有錯時照原樣放回去，不用重填 */
export type Draft = Partial<Record<Field, string>>;
export interface Inquiry { name: string; company: string | null; email: string | null; phone: string | null; people: number; date: string | null; message: string | null }

// 不收 ?、&、%、#：接在 mailto: 後面會變成另外的收件人或內容
const ADDRESS = /^[^\s@<>"(),;:?&%#]+@[^\s@<>"(),;:?&%#]+\.[^\s@<>"(),;:.?&%#]{2,}$/;
/** 換成半形、拿掉看不見的控制字元（換行只有「想問的事」留著） */
const plain = (v: string) => v.normalize('NFKC').replace(/\p{Cc}+/gu, ' ').trim();
const lines = (v: string) => v.replace(/\r\n?/g, '\n').replace(/[^\P{Cc}\n]+/gu, ' ').trim();

/** today：台灣今天的日期。有錯時 errors 有內容，value 是 null */
export function readInquiry(draft: Draft, today: string): { value: Inquiry | null; errors: Partial<Record<Field, string>> } {
  const errors: Partial<Record<Field, string>> = {};
  const name = plain(draft.name ?? ''), company = plain(draft.company ?? ''), email = plain(draft.email ?? ''), phone = plain(draft.phone ?? '');
  const message = lines(draft.message ?? ''), date = plain(draft.date ?? ''), people = plain(draft.people ?? '').replace(/[,\s]|人$/g, '');
  if (!name) errors.name = '請填怎麼稱呼你。';
  else if (name.length > LIMITS.name) errors.name = `稱呼太長了，請縮短到 ${LIMITS.name} 字以內。`;
  if (company.length > LIMITS.company) errors.company = `公司名稱太長了，請縮短到 ${LIMITS.company} 字以內。`;
  if (!email && !phone) errors.email = 'Email 和電話請至少填一個，我們才聯絡得到你。';
  if (email && (email.length > LIMITS.email || !ADDRESS.test(email))) errors.email = 'Email 的格式不對，請檢查有沒有打錯。';
  if (phone && (phone.length > LIMITS.phone || !/^[-+()#. 0-9]+$/.test(phone) || phone.replace(/\D/g, '').length < 6)) errors.phone = '電話的格式不對，請只填數字、空格和 + - ( ) #。';
  const count = /^[0-9]{1,5}$/.test(people) ? Number(people) : 0;
  if (count < 1) errors.people = '請填大約幾個人（1 到 99,999）。';
  if (date) {
    const d = /^\d{4}-\d\d-\d\d$/.test(date) ? new Date(`${date}T00:00:00Z`) : null;
    if (!d || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== date || date > '2100-12-31') errors.date = '日期的格式不對，請重選，還不確定可以留空。';
    else if (date < today) errors.date = '這個日期已經過了，請重選，還不確定可以留空。';
  }
  if (message.length > LIMITS.message) errors.message = `內容太長了（${message.length} 字），請縮短到 ${LIMITS.message} 字以內。`;
  if (draft.agree !== 'yes') errors.agree = '請勾選同意，我們才能留下你的資料。';
  if (Object.keys(errors).length) return { value: null, errors };
  return { value: { name, company: company || null, email: email || null, phone: phone || null, people: count, date: date || null, message: message || null }, errors };
}

// 表單的簽章 -------------------------------------------------------------------
// 每次打開表單發一張：編號（同一張重送只算一筆）、發出的時間、簽章。沒開過表單就直接送的、一打開就送的，都要再按一次。
export const FASTEST_MS = 2_000;
const LONGEST_MS = 12 * 3_600_000;
const enc = new TextEncoder();
const hex = (b: ArrayBuffer) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('');
async function sign(secret: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(text)));
}
export async function newTicket(secret: string, now: number, id: string = crypto.randomUUID()): Promise<string> {
  return `${id}.${now}.${await sign(secret, `inquiry:${id}:${now}`)}`;
}
/** ok：可以收。wait：太快了，同一張等一下再送。renew：放太久，換一張新的、編號不變。bad：不是我們發的 */
export async function readTicket(secret: string, ticket: string, now: number): Promise<{ state: 'ok' | 'wait' | 'renew'; id: string } | { state: 'bad' }> {
  const m = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.(\d{13})\.([0-9a-f]{64})$/.exec(ticket);
  if (!m) return { state: 'bad' };
  const [, id, at, given] = m as unknown as [string, string, string, string];
  const want = await sign(secret, `inquiry:${id}:${at}`);
  let diff = 0;
  for (let i = 0; i < want.length; i += 1) diff |= want.charCodeAt(i) ^ given.charCodeAt(i);
  if (diff !== 0) return { state: 'bad' };
  const age = now - Number(at);
  return { state: age < FASTEST_MS ? 'wait' : age > LONGEST_MS ? 'renew' : 'ok', id };
}
/** 算次數用的來源：IPv6 一戶就有整段 /64，只看前半段，換位址不算另一個來源 */
export function sourceOf(ip: string): string {
  const v4 = /^(?:::ffff:)?(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (v4) return v4[1]!;
  if (!ip.includes(':')) return ip;
  const [head = '', tail] = ip.toLowerCase().split('::');
  const a = head ? head.split(':') : [], b = tail ? tail.split(':') : [];
  const all = tail === undefined ? a : [...a, ...Array<string>(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b];
  return `${all.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}
/** 來源位址只存加了密鑰的雜湊，1 天後清掉 */
export const sourceKey = (secret: string, ip: string) => sign(secret, `inquiry-source:${ip}`);

// 通知信 -----------------------------------------------------------------------
// 設定是一個祕密設定 INQUIRY_MAIL（JSON：key、to、site，可加 from）。收件信箱和金鑰不進程式、網頁、回應、日誌。
interface MailSetup { key: string; to: string; site: string; from: string }
export function mailSetup(raw: string | undefined): MailSetup | 'none' | 'bad' {
  if (!raw) return 'none';
  try {
    const v = JSON.parse(raw) as Partial<Record<keyof MailSetup, unknown>>;
    const from = v.from ?? 'onboarding@resend.dev';
    if (typeof v.key !== 'string' || !/^re_[A-Za-z0-9_]+$/.test(v.key) || typeof v.to !== 'string' || !ADDRESS.test(v.to)
      || typeof v.site !== 'string' || !/^https:\/\/[a-z0-9.-]+$/.test(v.site) || typeof from !== 'string' || !ADDRESS.test(from)) return 'bad';
    return { key: v.key, to: v.to, site: v.site, from };
  } catch { return 'bad'; }
}

const BANDS: [number, string][] = [[100, '100 人以內'], [300, '101～300 人'], [500, '301～500 人'], [1000, '501～1,000 人'], [3000, '1,001～3,000 人']];
export const peopleBand = (n: number) => BANDS.find(([max]) => n <= max)?.[1] ?? '超過 3,000 人';

class InquiryMailError extends Error { override name = 'InquiryMailError'; }

/**
 * 有還沒通知的洽詢就寄一封（每分鐘的排程叫用）。信裡只有幾筆、人數級距、後台連結。
 * 沒設定就什麼都不做；寄不到會丟錯誤，由資料庫排好的時間再試（app.inquiry_notice）。
 * 同一封重寄用同一個 Idempotency-Key：上次其實有寄到的話，寄信服務不會再寄一次。改過收件信箱或內容就算另一封。
 */
export async function sendInquiryNotice(env: Env, send: typeof fetch = fetch): Promise<number> {
  const setup = mailSetup(env.INQUIRY_MAIL);
  if (setup === 'none') return 0;
  if (setup === 'bad') throw new InquiryMailError('setup');
  const [mail] = await queryOnce<{ id: string; people: number[] }>(env, 'select id, people from app.inquiry_notice()', []);
  if (!mail) return 0;
  const n = mail.people.length;
  const bands = mail.people.slice(0, 10).map((p) => `・${peopleBand(p)}`);
  const test = env.DEPLOY_ENV === 'production' ? '' : '【測試環境】';
  const text = [`官網有 ${n} 筆新洽詢。`, ...bands, ...(n > 10 ? [`・另外 ${n - 10} 筆`] : []), '', '聯絡方式和內容請到平台後台的「洽詢」看：', `${setup.site}/app/platform`].join('\n');
  const body = JSON.stringify({ from: `發發互動 <${setup.from}>`, to: [setup.to], subject: `${test}有新洽詢（${n} 筆）`, text });
  const res = await send('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${setup.key}`, 'content-type': 'application/json', 'idempotency-key': `inquiry-${mail.id}-${hex(await crypto.subtle.digest('SHA-256', enc.encode(body))).slice(0, 16)}` },
    body,
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  await res?.body?.cancel().catch(() => undefined);
  if (!res?.ok) throw new InquiryMailError(res ? `status ${res.status}` : 'network');
  await queryOnce(env, 'select app.inquiry_noticed($1)', [mail.id]);
  return n;
}
