// 資料庫權限的檢查：只讀。check:env、還原工具和資料庫測試（apps/api/test/members.test.ts）共用同一份查詢。

/** public 的每張表：有沒有開資料列權限、有沒有登記在資料分類表 */
export const TABLES_SQL = `select c.relname as t, c.relrowsecurity as rls,
         exists (select 1 from public.data_registry r where r.table_name = c.relname) as registered
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind in ('r', 'p') order by 1`;

/** 公開金鑰或一般登入者執行得到的 app 函式（應該一個都沒有） */
export const OPEN_FUNCTIONS_SQL = `select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'app' and (has_function_privilege('public', p.oid, 'execute')
    or has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute')) order by 1`;

const OPEN_TABLES_SQL = `select c.relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm')
    and (has_table_privilege('anon', c.oid, 'select, insert, update, delete, truncate')
      or has_table_privilege('authenticated', c.oid, 'select, insert, update, delete, truncate')) order by 1`;

// 只授權某幾欄時，整張表的權限看起來仍是「沒有」：要另外查欄位層級
const OPEN_COLUMNS_SQL = `select c.relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm')
    and (has_any_column_privilege('anon', c.oid, 'select, insert, update, references')
      or has_any_column_privilege('authenticated', c.oid, 'select, insert, update, references')) order by 1`;

/** 抽獎、得獎與領獎紀錄「只增不改」的觸發。少一個或被關掉，紀錄就能被竄改 */
export const APPEND_ONLY = ['draws', 'draw_actions', 'winners', 'winner_actions', 'prize_claims'];
// tgenabled：O 平常啟用、A 永遠啟用；D 關閉、R 只在複寫時啟用。外鍵也是觸發，一起查
const TRIGGERS_SQL = `select c.relname as t, t.tgname as name, t.tgenabled in ('O', 'A') as enabled, t.tgisinternal as internal
  from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public'`;

const ROLE_SQL = `select r.rolsuper or r.rolbypassrls or r.rolcreaterole or r.rolcreatedb or r.rolreplication as strong, r.rolcanlogin as login,
    (select count(*)::int from pg_auth_members m where m.member = r.oid) as groups,
    (select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relowner = r.oid and n.nspname in ('public', 'app'))
    + (select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace where p.proowner = r.oid and n.nspname in ('public', 'app')) as owned
  from pg_roles r where r.rolname = 'fafa_app'`;

const list = (rows, key) => rows.map((r) => r[key]).join('、');

/** 權限檢查。回傳 [{name, ok, detail}]；detail 只有表名、函式名與筆數。 */
export async function databaseChecks(query) {
  const [role] = await query(ROLE_SQL);
  const tables = await query(TABLES_SQL);
  const open = await query(OPEN_FUNCTIONS_SQL);
  const readable = await query(OPEN_TABLES_SQL);
  const columns = await query(OPEN_COLUMNS_SQL);
  const triggers = await query(TRIGGERS_SQL);
  const unprotected = APPEND_ONLY.filter((t) => !triggers.some((x) => x.t === t && x.name === `${t}_append_only` && x.enabled));
  const off = triggers.filter((x) => !x.enabled);
  const noRls = tables.filter((t) => !t.rls);
  const unlisted = tables.filter((t) => !t.registered);
  const weak = !role ? '沒有應用程式角色 fafa_app'
    : [role.strong && '有管理權限', role.groups > 0 && '屬於其他角色', role.owned > 0 && `擁有 ${role.owned} 個資料表或函式`].filter(Boolean).join('、');
  return [
    { name: '應用程式角色的權限受限（不是超級使用者、不能略過資料列權限）', ok: weak === '', detail: weak },
    { name: '每張資料表都開了資料列權限', ok: tables.length > 0 && noRls.length === 0, detail: tables.length ? list(noRls, 't') : '沒有任何資料表' },
    { name: '每張資料表都登記在資料分類表', ok: unlisted.length === 0, detail: list(unlisted, 't') },
    { name: '匿名與一般登入者不能執行 app 函式', ok: open.length === 0, detail: list(open, 'proname') },
    { name: '匿名與一般登入者不能直接讀寫資料表', ok: readable.length === 0, detail: list(readable, 't') },
    { name: '匿名與一般登入者沒有任何欄位的權限', ok: columns.length === 0, detail: list(columns, 't') },
    { name: '抽獎與領獎紀錄不可竄改的觸發都啟用', ok: unprotected.length === 0, detail: unprotected.join('、') },
    { name: '沒有被關掉的觸發與外鍵檢查', ok: off.length === 0, detail: off.map((x) => (x.internal ? `${x.t} 的外鍵` : `${x.t}.${x.name}`)).join('、') },
  ];
}

/**
 * 應用程式角色的登入屬性。這裡只看得到「允許登入」，看不出密碼對不對、Hyperdrive 存的是不是同一組；
 * 真的連不連得上，由 check:env 另外請線上的網站查一次資料庫。
 */
export async function appRoleLogin(query) {
  const [role] = await query(ROLE_SQL);
  return { name: '應用程式角色的登入屬性已開啟（這一項沒有驗證密碼）', ok: role?.login === true, detail: role?.login ? '' : '角色不允許登入，要設定登入與密碼' };
}
