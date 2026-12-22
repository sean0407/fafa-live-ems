// 一鍵建立假活動（AC-OPS-02）：在本機或測試環境替指定帳號的組織建立一場活動，名單全是假名，另加 3 個獎項。
//
//   npm run seed:demo -- --owner <登入的 Email> [--target local|staging] [--size 20] [--date 2027-01-20]
//
// * 只接受本機與測試環境（正式環境不准）。測試環境的資料庫密碼從本機憑證資料夾讀，不印出來。
// * 超過 20 人（試用上限）時把這場標成已開通、人數上限設成 --size：只用在假資料，正式開通一律走訂單。
// * 帳號要先在畫面上登入過一次（才有使用者與組織）。Email 只用來找帳號，不寫進任何檔案。
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomInt, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { loadStaging } from './staging-config.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const SURNAMES = ['陳', '林', '黃', '張', '李', '王', '吳', '劉', '蔡', '楊', '許', '鄭', '謝', '郭', '洪', '曾', '邱', '廖', '賴', '周'];
const GIVEN = ['怡君', '雅婷', '家豪', '志明', '淑芬', '冠宇', '宗翰', '佳穎', '建宏', '美玲', '承恩', '詩涵', '俊傑', '欣怡', '柏翰', '思妤', '彥廷', '靜宜', '子軒', '品妍'];
const DEPTS = ['業務部', '研發部', '行銷部', '財務部', '人資部', '資訊部', '客服部', '製造部'];

export function parseArgs(argv) {
  const out = { target: 'local', size: 20, date: null, owner: null };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i]; const v = argv[i + 1];
    if (k === '--target') { out.target = v; i += 1; }
    else if (k === '--size') { out.size = Number(v); i += 1; }
    else if (k === '--date') { out.date = v; i += 1; }
    else if (k === '--owner') { out.owner = v; i += 1; }
    else throw new Error(`不認得的參數：${k}`);
  }
  if (!['local', 'staging'].includes(out.target)) throw new Error('--target 只能是 local 或 staging（正式環境不能建立假資料）。');
  if (!Number.isInteger(out.size) || out.size < 1 || out.size > 4500) throw new Error('--size 要是 1～4500 的整數。');
  if (out.date !== null && !/^\d{4}-\d{2}-\d{2}$/.test(out.date)) throw new Error('--date 格式是 YYYY-MM-DD。');
  if (!out.owner || !out.owner.includes('@')) throw new Error('請用 --owner 指定要放進哪個帳號的組織（那個帳號的登入 Email）。');
  return out;
}

/** 假名：姓＋名，重複時加編號；不用真實資料 */
export function fakeRoster(size) {
  const seen = new Map();
  return Array.from({ length: size }, (_, i) => {
    const base = SURNAMES[randomInt(SURNAMES.length)] + GIVEN[randomInt(GIVEN.length)];
    const n = (seen.get(base) ?? 0) + 1; seen.set(base, n);
    return {
      short: i + 1,
      name: n === 1 ? base : `${base}${n}`,
      employeeNo: `D${String(i + 1).padStart(5, '0')}`,
      department: DEPTS[randomInt(DEPTS.length)],
      table: `${Math.floor(i / 10) + 1}桌`,
    };
  });
}

export function eventCode() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  return Array.from(randomBytes(8), (b) => alphabet[b % alphabet.length]).join('');
}


/** 連線目的地一定要是本機或測試環境；不對就停，不送密碼（AC-OPS-02 審查） */
export function checkTarget(target, raw, supabaseRef) {
  let url;
  try { url = new URL(raw ?? ''); } catch { throw new Error('連線設定不完整，停止。'); }
  // 網址後面的參數可以改掉前面核對過的主機：一律不收
  if (url.search !== '') throw new Error('連線設定不能帶參數，停止。');
  if (url.protocol !== 'postgresql:' && url.protocol !== 'postgres:') throw new Error('連線設定不是資料庫網址，停止。');
  if (target === 'local') {
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !url.port) throw new Error('本機資料庫的位址不是這台電腦，停止。');
  } else if (!supabaseRef || url.username !== `postgres.${supabaseRef}` || !/^aws-[0-9]+-[a-z0-9-]+\.pooler\.supabase\.com$/.test(url.hostname)) {
    throw new Error('連結的 Supabase 專案不是測試環境，停止。');
  }
  return url;
}

export function connection(target) {
  if (target === 'local') {
    const status = JSON.parse(execFileSync('supabase', ['status', '-o', 'json'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    return { connectionString: checkTarget('local', status.DB_URL).toString() };
  }
  const staging = loadStaging();
  const url = checkTarget('staging', readFileSync(`${root}supabase/.temp/pooler-url`, 'utf8').trim(), staging.supabaseRef);
  url.password = staging.secret('dbPassword');
  // Supabase 連線池的憑證由 Supabase 自己的根憑證簽發（不在系統信任清單）：主機已核對過，這裡不再驗憑證鏈
  return { connectionString: url.toString(), ssl: { rejectUnauthorized: false, servername: url.hostname } };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const date = args.date ?? new Date(Date.now() + 8 * 3600_000 + 7 * 86400_000).toISOString().slice(0, 10);
  const client = new pg.Client(connection(args.target));
  await client.connect();
  try {
    await client.query('begin');
    // 寫入前再確認一次：這個資料庫有本系統的表
    const ok = (await client.query("select to_regclass('public.events') is not null and to_regclass('public.error_events') is not null as ok")).rows[0];
    if (!ok?.ok) throw new Error('這個資料庫不是本系統的資料庫，停止。');
    const user = (await client.query('select id from auth.users where lower(email) = lower($1)', [args.owner])).rows[0];
    if (!user) throw new Error('找不到這個帳號：請先用這個 Email 在畫面上登入一次。');
    const org = (await client.query("select org_id from org_members where user_id = $1 and role = 'owner' order by created_at limit 1", [user.id])).rows[0];
    if (!org) throw new Error('這個帳號還沒有自己擁有的組織：請先在畫面上建立組織。');
    await client.query("select set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)", [user.id, org.org_id]);
    const name = `示範活動 ${new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hourCycle: 'h23', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`;
    const ev = (await client.query('insert into events (org_id, code, name, event_date) values ($1, $2, $3, $4) returning id, code', [org.org_id, eventCode(), name, date])).rows[0];
    if (args.size > 20) await client.query('update events set activated_at = now(), attendee_limit = $2 where id = $1', [ev.id, args.size]);
    const roster = fakeRoster(args.size);
    for (let i = 0; i < roster.length; i += 500) {
      const part = roster.slice(i, i + 500);
      await client.query(
        `insert into attendees (org_id, event_id, short_id, employee_no, name, department, table_label)
         select $1, $2, x.short, x.emp, x.name, x.dept, x.tbl
         from unnest($3::int[], $4::text[], $5::text[], $6::text[], $7::text[]) as x(short, emp, name, dept, tbl)`,
        [org.org_id, ev.id, part.map((r) => r.short), part.map((r) => r.employeeNo), part.map((r) => r.name), part.map((r) => r.department), part.map((r) => r.table)]);
    }
    // 已經用掉的編號要記下來，之後在畫面上新增的人才不會撞號
    await client.query('update events set short_id_seq = $2 where id = $1', [ev.id, roster.length]);
    // 與 packages/core 的 DEFAULT_RULES 相同
    const rules = JSON.stringify({ requireEligible: true, categories: [], departments: [], tags: [], hiredOnOrBefore: null, requireCheckedIn: true, excludeWinners: true });
    await client.query(
      `insert into prizes (org_id, event_id, name, quantity, per_draw, position, rules)
       values ($1, $2, '頭獎', 1, 1, 0, $4::jsonb), ($1, $2, '二獎', 3, 1, 1, $4::jsonb), ($1, $2, '參加獎', $3, 10, 2, $4::jsonb)`,
      [org.org_id, ev.id, Math.min(30, args.size), rules]);
    await client.query("select app.audit_write('event.create', $1, '{}')", [ev.id]);
    await client.query('commit');
    console.log(`已建立：${name}（${args.size} 人、3 個獎項，活動日 ${date}）`);
    console.log(`後台：/app/events/${ev.id}　活動代碼：${ev.code}`);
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
