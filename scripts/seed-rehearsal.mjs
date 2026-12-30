// 一鍵建立實機彩排要用的假活動（AC-SCL-04）：在本機或測試環境替指定帳號的組織建立兩場。
//
//   npm run seed:rehearsal -- --owner <登入的 Email> --date 2027-01-05 [--target local|staging] [--size 30] [--out <資料夾>]
//
// * 第一場「實機彩排」：假名單（員工編號、5 桌、每人一組驗證碼）、三種動畫的獎項各一個（名額加起來剛好每人中一次）、
//   一個斷網時抽的獎（可以重複中）、10 題題庫（2 題有圖）、2 張全螢幕圖片（橫式、直式）、3 頁出場。
// * 第二場「50 人揭曉測試」：60 個假名與一次抽 50 位的獎，不必報到就能抽，用來看動畫順不順。
// * 每人的驗證碼只在這時看得到（資料庫只存雜湊）：另存一份 CSV，彩排時發給要用驗證碼報到的人。
// * 只接受本機與測試環境，連線目的地的檢查和 seed-demo 同一套。
import { createHash, randomInt } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { connection, eventCode, fakeRoster } from './seed-demo.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const TABLES = 5;

export function parseArgs(argv) {
  const out = { target: 'local', size: 30, date: null, owner: null, out: 'rehearsal-out' };
  const keys = { '--target': 'target', '--size': 'size', '--date': 'date', '--owner': 'owner', '--out': 'out' };
  for (let i = 0; i < argv.length; i += 2) {
    const k = keys[argv[i]];
    if (!k) throw new Error(`不認得的參數：${argv[i]}`);
    if (argv[i + 1] === undefined) throw new Error(`${argv[i]} 後面要接內容。`);
    out[k] = k === 'size' ? Number(argv[i + 1]) : argv[i + 1];
  }
  if (!['local', 'staging'].includes(out.target)) throw new Error('--target 只能是 local 或 staging（正式環境不能建立假資料）。');
  if (!Number.isInteger(out.size) || out.size < 6 || out.size > 100) throw new Error('--size 要是 6～100 的整數。');
  if (!out.owner || !out.owner.includes('@')) throw new Error('請用 --owner 指定要放進哪個帳號的組織（那個帳號的登入 Email）。');
  const day = /^\d{4}-\d{2}-\d{2}$/.test(out.date ?? '') ? new Date(`${out.date}T00:00:00Z`) : null;
  if (!day || Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== out.date) throw new Error('請用 --date 指定彩排日期，格式是 YYYY-MM-DD。');
  // 日期過了的活動會被排程當成到期，名單可能馬上被刪
  if (out.date < new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)) throw new Error('彩排日期不能是過去。');
  return out;
}

/** 驗證碼的 CSV 存在哪裡：在專案裡的話只能放 rehearsal-out/（不進版控），免得不小心提交 */
export function outDir(out) {
  const dir = resolve(root, out);
  const inside = relative(root, dir);
  if (!inside.startsWith('..') && inside.split('/')[0] !== 'rehearsal-out') throw new Error('--out 在專案裡只能放 rehearsal-out/，或指定專案以外的資料夾。');
  return dir;
}

/** 驗證碼：6 碼，不用容易看錯的字（0、O、1、I、L）；同一批不重複 */
export function verifyCodes(count) {
  const letters = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const seen = new Set();
  while (seen.size < count) seen.add(Array.from({ length: 6 }, () => letters[randomInt(letters.length)]).join(''));
  return [...seen];
}

/** 三個獎的名額加起來剛好是全部的人 */
export function splitPrizes(size) {
  const base = Math.floor(size / 3);
  return [size - base * 2, base, base];
}

const single = (text, options, answer, image) => ({ kind: 'single', text, options, answer, image });
const yesNo = (text, answer, image) => ({ kind: 'truefalse', text, options: ['對', '錯'], answer: answer ? 0 : 1, image });
export const QUESTIONS = [
  single('一年有幾個月？', ['10 個月', '11 個月', '12 個月', '13 個月'], 2),
  yesNo('台灣最高的山是玉山。', true),
  single('下面哪一個是水果？', ['高麗菜', '芒果', '馬鈴薯', '洋蔥'], 1),
  single('圖片裡有幾個圓？', ['5 個', '6 個', '7 個', '8 個'], 2, 'quiz-circles.png'),
  yesNo('一星期有八天。', false),
  single('把紅色和黃色的顏料混在一起，會變成什麼顏色？', ['綠色', '橘色', '紫色', '藍色'], 1),
  yesNo('圖片裡的形狀是正方形。', false, 'quiz-shape.png'),
  single('除夕的隔天是哪一天？', ['元宵節', '大年初一', '清明節', '中秋節'], 1),
  single('下面哪一個數字最大？', ['99', '101', '89', '100'], 1),
  yesNo('今天是彩排，不是正式活動。', true),
];
const STAGE_IMAGES = [['節目表（橫式）', 'stage-program.jpg'], ['直式圖片', 'stage-portrait.jpg']];
const INTROS = [['host', '主持人', '', ''], ['show', '開場表演', '開場熱舞', '活力全開，炒熱全場'], ['guest', '總經理', '貴賓致詞', '']];
const file = (name) => readFileSync(join(root, 'scripts/rehearsal', name));
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex').slice(0, 16);
const rulesOf = (over) => JSON.stringify({ requireEligible: true, categories: [], departments: [], tags: [], hiredOnOrBefore: null, requireCheckedIn: true, excludeWinners: true, ...over });

async function createEvent(q, org, name, date, people) {
  const ev = (await q('insert into events (org_id, code, name, event_date) values ($1, $2, $3, $4) returning id, code', [org, eventCode(), name, date])).rows[0];
  // 只用在假資料：正式開通一律走訂單。使用期限照一般規則（活動日後第 7 天）
  await q('update events set activated_at = now(), attendee_limit = $2, usable_until = app.usable_until($3::date), short_id_seq = $4 where id = $1', [ev.id, Math.max(people.length, 100), date, people.length]);
  await q(`insert into attendees (org_id, event_id, short_id, employee_no, name, department, table_label)
    select $1, $2, x.short, x.emp, x.name, x.dept, x.tbl from unnest($3::int[], $4::text[], $5::text[], $6::text[], $7::text[]) as x(short, emp, name, dept, tbl)`,
  [org, ev.id, people.map((p) => p.short), people.map((p) => p.employeeNo), people.map((p) => p.name), people.map((p) => p.department), people.map((p) => p.table)]);
  await q("select app.audit_write('event.create', $1, '{}')", [ev.id]);
  return ev;
}

/** 在同一筆交易裡建立兩場（交易由呼叫的人開）。回傳兩場的編號與每人的驗證碼。 */
export async function seedRehearsal(client, { user, org, date, size }) {
  const q = (sql, params) => client.query(sql, params);
  await q("select set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)", [user, org]);
  const codes = verifyCodes(size);
  const people = fakeRoster(size).map((p, i) => ({ ...p, table: `第 ${(i % TABLES) + 1} 桌`, code: codes[i] }));
  const main = await createEvent(q, org, `實機彩排 ${date.slice(5).replace('-', '/')}`, date, people);

  await q(`insert into attendee_verify_codes (attendee_id, org_id, event_id, code_hash)
    select a.id, a.org_id, a.event_id, app.verify_hash(app.verify_secret(a.event_id), x.code)
    from unnest($2::int[], $3::text[]) as x(short, code) join attendees a on a.event_id = $1 and a.short_id = x.short`,
  [main.id, people.map((p) => p.short), people.map((p) => p.code)]);

  const quota = splitPrizes(size);
  const prizes = [['第一輪：拉霸', quota[0], 'slot', {}], ['第二輪：翻牌牆', quota[1], 'cards', {}], ['第三輪：彩球機', quota[2], 'balls', {}], ['斷網時抽', 3, 'slot', { excludeWinners: false }]];
  for (const [i, [name, quantity, animation, rules]] of prizes.entries()) {
    await q('insert into prizes (org_id, event_id, name, quantity, per_draw, position, animation, rules) values ($1, $2, $3, $4, $4, $5, $6, $7::jsonb)', [org, main.id, name, quantity, i + 1, animation, rulesOf(rules)]);
  }

  const quiz = (await q("insert into quizzes (org_id, event_id, name, position) values ($1, $2, '彩排 10 題', 1) returning id", [org, main.id])).rows[0].id;
  for (const [i, x] of QUESTIONS.entries()) {
    const { id } = (await q(`insert into questions (org_id, event_id, quiz_id, position, kind, text, options, answer, time_limit, points)
      values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, 20, 'standard') returning id`, [org, main.id, quiz, i + 1, x.kind, x.text, JSON.stringify(x.options), x.answer])).rows[0];
    if (x.image) { const b = file(x.image); await q("insert into question_images (question_id, org_id, event_id, content_type, bytes, hash) values ($1, $2, $3, 'image/png', $4, $5)", [id, org, main.id, b, sha(b)]); }
  }
  for (const [i, [name, f]] of STAGE_IMAGES.entries()) {
    const b = file(f);
    await q("insert into stage_images (org_id, event_id, name, position, content_type, bytes, hash) values ($1, $2, $3, $4, 'image/jpeg', $5, $6)", [org, main.id, name, i + 1, b, sha(b)]);
  }

  for (const [i, [kind, name, title, line]] of INTROS.entries()) {
    await q('insert into intros (org_id, event_id, kind, name, title, line, position) values ($1, $2, $3, $4, $5, $6, $7)', [org, main.id, kind, name, title, line, i + 1]);
  }

  const many = await createEvent(q, org, '50 人揭曉測試', date, fakeRoster(60).map((p) => ({ ...p, table: `第 ${p.table.replace('桌', ' 桌')}` })));
  for (const [i, [name, animation]] of [['拉霸 50 位', 'slot'], ['翻牌牆 50 位', 'cards'], ['彩球機 50 位', 'balls']].entries()) {
    await q('insert into prizes (org_id, event_id, name, quantity, per_draw, position, animation, rules) values ($1, $2, $3, 50, 50, $4, $5, $6::jsonb)', [org, many.id, name, i + 1, animation, rulesOf({ requireCheckedIn: false, excludeWinners: false })]);
  }
  return { main, many, people };
}

export const codesCsv = (people) => `\ufeff${[['員工編號', '姓名', '部門', '桌次', '驗證碼'], ...people.map((p) => [p.employeeNo, p.name, p.department, p.table, p.code])].map((r) => r.join(',')).join('\r\n')}\r\n`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const dir = outDir(args.out);
  const client = new pg.Client(connection(args.target));
  await client.connect();
  try {
    await client.query('begin');
    const ok = (await client.query("select to_regclass('public.stage_images') is not null and to_regclass('public.attendee_verify_codes') is not null as ok")).rows[0];
    if (!ok?.ok) throw new Error('這個資料庫不是本系統的資料庫，或還沒更新到最新版，停止。');
    const user = (await client.query('select id from auth.users where lower(email) = lower($1)', [args.owner])).rows[0];
    if (!user) throw new Error('找不到這個帳號：請先用這個 Email 在畫面上登入一次。');
    const org = (await client.query("select org_id from org_members where user_id = $1 and role = 'owner' order by created_at limit 1", [user.id])).rows[0];
    if (!org) throw new Error('這個帳號還沒有自己擁有的組織：請先在畫面上建立組織。');
    const made = await seedRehearsal(client, { user: user.id, org: org.org_id, date: args.date, size: args.size });
    // 先把驗證碼存好再提交：存不了就整筆取消，不會留下沒人知道驗證碼的活動
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `驗證碼-${args.date}-${made.main.code}.csv`);
    writeFileSync(path, codesCsv(made.people), { mode: 0o600 });
    await client.query('commit');
    console.log(`已建立「實機彩排」（${args.size} 人、4 個獎項、${QUESTIONS.length} 題、${STAGE_IMAGES.length} 張全螢幕圖片、${INTROS.length} 頁出場）：/app/events/${made.main.id}`);
    console.log(`已建立「50 人揭曉測試」（60 人）：/app/events/${made.many.id}`);
    console.log(`每人的驗證碼：${path}`);
  } catch (e) {
    await client.query('rollback').catch(() => undefined);
    throw e;
  } finally {
    await client.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); });
}
