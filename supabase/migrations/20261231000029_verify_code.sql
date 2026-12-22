-- 自助報到的驗證碼（AC-CHK-04）：主辦在名單提供，沒有員工編號、或不想用姓名核對的公司也能自助報到。
-- 可用的組合：員工編號＋姓名（原本的，不變）、員工編號＋驗證碼、姓名＋驗證碼。
--
-- 存法：只存用這場活動金鑰算的 HMAC，另外放一張表（attendee_verify_codes），不放在 attendees：
--   名單的讀取、匯出、離線資料包、支援模式都是讀 attendees，不會因為多了一欄就把雜湊帶出去。
--   應用程式角色只能讀「誰有設」，讀不到雜湊欄。
-- 匯入的暫存列（import_rows）也不留明碼：上傳那一刻（import_add_rows）就換成雜湊才寫入，暫存列照舊在套用、取消或 1 天後刪掉。
--   復原用的快照（import_batches.before）裡是雜湊，每場只留最近一次，復原後立刻清掉；應用程式角色讀不到這張表。
-- 重新匯入：有填就更新；留空或檔案沒有這一欄就保留原本的（其他欄位留空是清空，但驗證碼在畫面上看不到，主辦沒辦法補回來）；
--   填「清除」兩個字就清掉原本的。
-- 彩排分身：分身有自己的金鑰，但驗證碼一律用正式活動的金鑰算，所以名單複製過去照樣能用，不必存明碼重算。
--   分身拿到的個人碼還是分身自己的，進不了正式活動。複製活動不帶名單，也就沒有驗證碼。
--
-- 回滾（先把 API 換回上一版），依序：
-- 1. drop function app.self_checkin(text, text, text, text, uuid, boolean, text)，重建 20261215000009 的 app.self_checkin 與它的權限；
--    app.self_gate 換回 20261215000009；app.add_attendee 換回 20261215000008；
--    app.import_add_rows、import_preview、import_apply、import_undo 換回 20261215000006；app.rehearsal_start 換回 20261229000027。
-- 2. 清掉復原用快照裡的雜湊（其他復原資料留著，「復原這次匯入」照樣能用）。要在第 1 步之後做，不然新的匯入又會寫進來：
--    update public.import_batches b
--      set before = b.before
--        || jsonb_build_object('updated', (select coalesce(jsonb_agg(x - 'verify_hash' order by n), '[]'::jsonb) from jsonb_array_elements(b.before->'updated') with ordinality as t(x, n)))
--        || jsonb_build_object('removed', (select coalesce(jsonb_agg(x - 'verify_hash' order by n), '[]'::jsonb) from jsonb_array_elements(b.before->'removed') with ordinality as t(x, n)))
--      where b.before is not null;
-- 3. drop function app.verify_secret(uuid), app.verify_hash(bytea, text), app.verify_code_ok(text), app.verify_code_clash(uuid)。
-- 4. drop table public.attendee_verify_codes；delete from public.data_registry where table_name = 'attendee_verify_codes'；
--    alter table public.import_rows drop column verify_hash, drop column verify_clear；drop index public.attendees_name_key_idx。
-- 5. delete from public.self_checkin_failures where kind = 'name'，再把 self_checkin_failures_kind_check 改回 ('emp', 'device')。

create table public.attendee_verify_codes (
  attendee_id uuid primary key,
  org_id uuid not null references public.orgs(id) on delete cascade,
  event_id uuid not null,
  code_hash bytea not null check (octet_length(code_hash) = 32),
  updated_at timestamptz not null default now(),
  -- 跟著參加者一起刪：從名單移除、到期刪除、主辦提早刪除、結束彩排都會帶到
  foreign key (attendee_id, event_id) references public.attendees(id, event_id) on delete cascade
);
create index attendee_verify_codes_event_idx on public.attendee_verify_codes(event_id);
alter table public.attendee_verify_codes enable row level security;
revoke all on public.attendee_verify_codes from anon, authenticated, fafa_app;
-- 後台名單只顯示有沒有設：雜湊那一欄不給
grant select (attendee_id, org_id, event_id) on public.attendee_verify_codes to fafa_app;
create policy attendee_verify_codes_org on public.attendee_verify_codes for select to fafa_app
  using (org_id = (select app.authorized_org()));
insert into public.data_registry (table_name, has_personal_data, retention, purge) values
  ('attendee_verify_codes', true, '活動日後 90 天（跟著名單一起刪除；只存雜湊）', 'event');

-- 暫存列：verify_hash 是這一列要設的（空的＝沒填，保留原本的）；verify_clear 是填了「清除」。
alter table public.import_rows
  add column verify_hash bytea check (verify_hash is null or octet_length(verify_hash) = 32),
  add column verify_clear boolean not null default false,
  add constraint import_rows_verify_check check (verify_hash is null or not verify_clear);

-- 用姓名找人（姓名＋驗證碼報到）：不必每次把整份名單的姓名都算一遍，找不找得到花的時間也差不多。
create index attendees_name_key_idx on public.attendees (event_id, app.norm_key(name));

-- 失敗次數多一種：用姓名＋驗證碼試的，依「被查的姓名」計算。
alter table public.self_checkin_failures drop constraint self_checkin_failures_kind_check;
alter table public.self_checkin_failures add constraint self_checkin_failures_kind_check check (kind in ('emp', 'name', 'device'));

-- 驗證碼的雜湊 -----------------------------------------------------------------
-- 用哪一場的金鑰：彩排分身用正式活動的（分身的驗證碼是整份複製過去的）。
create function app.verify_secret(p_event uuid) returns bytea
language sql stable security definer set search_path = public, pg_temp as $$
  select s.secret from public.events e join public.event_secrets s on s.event_id = coalesce(e.rehearsal_of, e.id) where e.id = p_event
$$;

-- p_code 要先用 app.norm_employee_no 整理過（全形轉半形、去空白、英文轉大寫）。
create function app.verify_hash(p_secret bytea, p_code text) returns bytea
language sql immutable set search_path = public, extensions, pg_temp as $$
  select hmac(convert_to('fafa-verify-code:' || p_code, 'UTF8'), p_secret, 'sha256')
$$;

-- 整理過的驗證碼能不能收：6～20 個英數字，而且不是身分證字號、居留證號。與 packages/core/src/roster.ts 相同。
create function app.verify_code_ok(p_code text) returns boolean
language sql immutable set search_path = public, pg_temp as $$
  select coalesce(p_code ~ '^[A-Z0-9]{6,20}$' and not app.contains_tw_id(p_code), false)
$$;

-- 這場活動有沒有兩個人姓名和驗證碼都一樣（報到時分不出是誰）。新增、匯入、復原寫完之後檢查，有就整筆取消。
create function app.verify_code_clash(p_event uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (
    select 1 from public.attendee_verify_codes v join public.attendees a on a.id = v.attendee_id
    where v.event_id = p_event group by v.code_hash, app.norm_key(a.name) having count(*) > 1)
$$;

-- 後台新增一位 -----------------------------------------------------------------
-- 和 20261215000008 相同，多了驗證碼。
create or replace function app.add_attendee(p_event uuid, p_row jsonb, p_source text) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v_code text := nullif(app.norm_employee_no(p_row->>'verify_code'), '清除');
  v_id uuid;
begin
  v_id := app.attendee_insert(v_org, p_event, p_row, p_source, app.current_user_id(), null);
  if v_code is not null then
    if not app.verify_code_ok(v_code) then raise exception 'fafa:bad_verify_code'; end if;
    insert into public.attendee_verify_codes (attendee_id, org_id, event_id, code_hash)
      values (v_id, v_org, p_event, app.verify_hash(app.verify_secret(p_event), v_code));
    if app.verify_code_clash(p_event) then raise exception 'fafa:verify_code_taken'; end if;
  end if;
  return v_id;
end $$;

-- 名單匯入 ---------------------------------------------------------------------
-- 下面四個和 20261215000006 相同，只多了驗證碼。

create or replace function app.import_add_rows(p_batch uuid, p_rows jsonb) returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v_expected integer;
  v_event uuid;
  v_secret bytea;
  v_count integer;
begin
  select d.expected_rows, d.event_id into v_expected, v_event from app.import_lock_draft(p_batch) d;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 500 then raise exception 'fafa:import_bad_rows'; end if;
  if exists (select 1 from jsonb_array_elements(p_rows) x
             where jsonb_typeof(x) <> 'object' or coalesce(x->>'row_no', '') !~ '^[1-9][0-9]{0,3}$'
                or (x->>'row_no')::integer > v_expected) then
    raise exception 'fafa:import_bad_rows';
  end if;
  if (select count(distinct x->>'row_no') from jsonb_array_elements(p_rows) x) <> jsonb_array_length(p_rows) then
    raise exception 'fafa:import_bad_rows';
  end if;
  if exists (select 1 from jsonb_array_elements(p_rows) x
             where app.norm_employee_no(x->>'verify_code') <> '清除' and not app.verify_code_ok(app.norm_employee_no(x->>'verify_code'))) then
    raise exception 'fafa:bad_verify_code';
  end if;
  v_secret := app.verify_secret(v_event);
  insert into public.import_rows (batch_id, org_id, row_no, employee_no, name, department, table_label, category,
                                  lottery_eligible, hire_date, diet, tags, note, verify_hash, verify_clear)
  select p_batch, v_org, r.row_no, app.norm_employee_no(r.employee_no), btrim(r.name),
         nullif(btrim(r.department), ''), nullif(btrim(r.table_label), ''), coalesce(nullif(r.category, ''), 'employee'),
         coalesce(r.lottery_eligible, true), r.hire_date, nullif(btrim(r.diet), ''), coalesce(r.tags, '{}'), nullif(btrim(r.note), ''),
         -- 明碼只到這裡：寫進暫存表的是雜湊
         case when app.norm_employee_no(r.verify_code) <> '清除' then app.verify_hash(v_secret, app.norm_employee_no(r.verify_code)) end,
         coalesce(app.norm_employee_no(r.verify_code) = '清除', false)
  from jsonb_to_recordset(p_rows) as r(row_no integer, employee_no text, name text, department text, table_label text,
                                       category text, lottery_eligible boolean, hire_date date, diet text, tags text[], note text,
                                       verify_code text)
  on conflict (batch_id, row_no) do update set
    employee_no = excluded.employee_no, name = excluded.name, department = excluded.department,
    table_label = excluded.table_label, category = excluded.category, lottery_eligible = excluded.lottery_eligible,
    hire_date = excluded.hire_date, diet = excluded.diet, tags = excluded.tags, note = excluded.note,
    verify_hash = excluded.verify_hash, verify_clear = excluded.verify_clear;
  update public.import_batches set rev = rev + 1, previewed = null where id = p_batch;
  select count(*)::integer into v_count from public.import_rows where batch_id = p_batch;
  return v_count;
end $$;

create or replace function app.import_preview(p_batch uuid, p_choices jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp set enable_nestloop = off as $$
declare
  v_draft record;
  v_event uuid;
  v_choices jsonb := case when jsonb_typeof(p_choices) = 'object' then p_choices else '{}'::jsonb end;
  v_result jsonb;
begin
  select * into v_draft from app.import_lock_draft(p_batch);
  v_event := v_draft.event_id;
  with m as materialized (select * from app.import_match(p_batch, v_choices)),
  s as materialized (select r.* from public.import_rows r where r.batch_id = p_batch),
  e as materialized (select a.* from public.attendees a where a.event_id = v_event),
  codes as materialized (select v.attendee_id, v.code_hash from public.attendee_verify_codes v where v.event_id = v_event),
  pair as (
    select m.row_no, m.kind, e.id,
           ((e.employee_no, e.name, e.department, e.table_label, e.category, e.lottery_eligible, e.hire_date, e.diet, e.tags, e.note)
             is distinct from
           (s.employee_no, s.name, s.department, s.table_label, s.category, s.lottery_eligible, s.hire_date, s.diet, s.tags, s.note)
             or (s.verify_clear and c.code_hash is not null)
             or (s.verify_hash is not null and s.verify_hash is distinct from c.code_hash)) as changed
    from m join s on s.row_no = m.row_no left join e on e.id = m.attendee_id left join codes c on c.attendee_id = m.attendee_id
  ),
  gone as (select e.* from e where not exists (select 1 from m where m.attendee_id = e.id)),
  -- 匯入之後姓名和驗證碼都一樣的人（報到時分不出是誰）。檔案裡沒有的人要不要移除還沒決定，所以分開算。
  with_code as (
    select m.row_no, false as removable, app.norm_key(s.name) as k, coalesce(s.verify_hash, c.code_hash) as h
    from m join s on s.row_no = m.row_no left join codes c on c.attendee_id = m.attendee_id
    where not s.verify_clear
    union all
    select null::integer, gone.source = 'import', app.norm_key(gone.name), c.code_hash
    from gone join codes c on c.attendee_id = gone.id
  ),
  clash as (
    select array_agg(w.row_no order by w.row_no) filter (where w.row_no is not null) as row_nos, min(w.row_no) as first_row,
           count(*) filter (where w.row_no is null and not w.removable) as kept, count(*) filter (where w.removable) as removable
    from with_code w where w.h is not null group by w.k, w.h having count(*) > 1 and count(w.row_no) > 0
  ),
  -- 還沒對到人的列、還沒被對到的人：先各自算好比對用的姓名，再一次配對（不能一列一列去掃整份名單）
  todo as materialized (
    select s.row_no, s.name, s.employee_no, s.department, s.category,
           case when m.kind = 'chosen' then m.attendee_id end as chosen, app.norm_key(s.name) as k
    from s join m on m.row_no = s.row_no
    where m.kind in ('new', 'chosen')
  ),
  free as materialized (
    select e.id, e.employee_no, e.department, e.category, e.table_label, e.short_id, app.norm_key(e.name) as k
    from e where not exists (select 1 from m where m.attendee_id = e.id and m.kind = 'auto')
  ),
  free_names as materialized (select f.k, count(*) as n from free f group by f.k),
  -- 名單上有同名的人、要請主辦確認的列。只取前 200 列再去找候選人，每列最多列 30 位（主辦已選的排最前面）：
  -- 幾千個同名的人對幾千列也不會算出幾百萬組。
  ask_rows as materialized (select t.*, n.n as same_name from todo t join free_names n on n.k = t.k),
  ask as (
    select t.row_no, t.name, t.employee_no, t.department, t.category, t.chosen, t.same_name, c.candidates
    from (select * from ask_rows order by row_no limit 200) t
    cross join lateral (
      select jsonb_agg(jsonb_build_object('id', x.id, 'employeeNo', x.employee_no, 'department', x.department,
                                          'category', x.category, 'table', x.table_label) order by x.short_id) as candidates
      from (select f.* from free f where f.k = t.k order by (f.id = t.chosen) desc nulls last, f.short_id limit 30) x
    ) c
  ),
  usage as (select * from app.roster_usage(v_event))
  select jsonb_build_object(
    'rosterVersion', (select ev.roster_version from public.events ev where ev.id = v_event),
    'staged', (select count(*) from s),
    'expected', v_draft.expected_rows,
    'duplicates', coalesce((select jsonb_agg(jsonb_build_object('employeeNo', d.employee_no, 'rows', d.row_nos) order by d.first_row)
                            from (select s.employee_no, array_agg(s.row_no order by s.row_no) as row_nos, min(s.row_no) as first_row
                                  from s where s.employee_no is not null group by s.employee_no having count(*) > 1
                                  order by min(s.row_no) limit 100) d), '[]'::jsonb),
    -- 只給列號與人數，不給驗證碼
    'codeClashes', coalesce((select jsonb_agg(jsonb_build_object('rows', d.row_nos, 'kept', d.kept, 'removable', d.removable) order by d.first_row)
                             from (select * from clash order by first_row limit 100) d), '[]'::jsonb),
    'added', (select count(*) from pair where kind = 'new'),
    'updated', (select count(*) from pair where kind <> 'new' and changed),
    'unchanged', (select count(*) from pair where kind <> 'new' and not changed),
    'removable', (select count(*) from gone where source = 'import'),
    'removableSample', coalesce((select jsonb_agg(x.name) from (select name from gone where source = 'import' order by short_id limit 30) x), '[]'::jsonb),
    'kept', (select count(*) from gone where source <> 'import'),
    'askTotal', (select count(*) from ask_rows),
    'ask', coalesce((select jsonb_agg(jsonb_build_object('row', a.row_no, 'name', a.name, 'employeeNo', a.employee_no,
                                                          'department', a.department, 'category', a.category,
                                                          'chosen', a.chosen, 'candidates', a.candidates,
                                                          'sameName', a.same_name) order by a.row_no)
                     from ask a), '[]'::jsonb),
    'trial', (select trial from usage),
    'limit', (select roster_limit from usage),
    'totalLimit', (select case when trial then roster_limit else ceil(roster_limit * 1.1)::integer end from usage),
    'currentTotal', (select total from usage),
    'walkIns', (select count(*) from e where source = 'walk_in')
  ) into v_result;
  update public.import_batches
    set previewed = jsonb_build_object('rev', v_draft.rev, 'roster', v_result->'rosterVersion', 'choices', v_choices,
                                       'askTotal', v_result->'askTotal')
    where id = p_batch;
  return v_result;
end $$;

create or replace function app.import_apply(p_batch uuid, p_choices jsonb, p_remove boolean, p_roster_version integer) returns jsonb
language plpgsql security definer set search_path = public, pg_temp set enable_nestloop = off as $$
declare
  v_org uuid := app.authorized_org();
  v_event uuid := app.import_draft_event(p_batch);
  v_status text;
  v_version integer;
  v_draft record;
  v_choices jsonb := case when jsonb_typeof(p_choices) = 'object' then p_choices else '{}'::jsonb end;
  v_match jsonb;
  v_gone jsonb := '[]'::jsonb;
  v_old jsonb;
  v_removed integer := 0;
  v_updated integer := 0;
  v_new integer := 0;
  v_base integer;
  v_summary jsonb;
begin
  -- 鎖的順序固定：先活動、再草稿
  select e.status, e.roster_version into v_status, v_version
    from public.events e where e.id = v_event and e.org_id = v_org for update;
  if not found then raise exception 'fafa:event_not_found'; end if;
  select * into v_draft from app.import_lock_draft(p_batch);
  if v_status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  if v_version is distinct from p_roster_version then raise exception 'fafa:roster_changed'; end if;
  if v_draft.previewed is null
     or (v_draft.previewed->>'rev')::integer is distinct from v_draft.rev
     or (v_draft.previewed->>'roster')::integer is distinct from v_version then
    raise exception 'fafa:roster_changed';
  end if;
  if v_draft.previewed->'choices' is distinct from v_choices then raise exception 'fafa:import_bad_choices'; end if;
  -- 同名待確認的列超過畫面能列出來的數量：主辦沒辦法逐一確認，不能套用
  if (v_draft.previewed->>'askTotal')::integer > 200 then raise exception 'fafa:import_too_many_asks'; end if;
  if (select count(*) from public.import_rows r where r.batch_id = p_batch) <> v_draft.expected_rows then
    raise exception 'fafa:import_incomplete';
  end if;
  if exists (select 1 from public.import_rows r where r.batch_id = p_batch and r.employee_no is not null
             group by r.employee_no having count(*) > 1) then
    raise exception 'fafa:import_duplicates';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object('r', m.row_no, 'a', m.attendee_id, 'k', m.kind)), '[]'::jsonb)
    into v_match from app.import_match(p_batch, v_choices) m;
  -- 主辦指定的「同一人」每一筆都要成立，不然預覽看到的和實際套用的會不一樣
  if (select count(*) from jsonb_each(v_choices))
     <> (select count(*) from jsonb_array_elements(v_match) x where x->>'k' = 'chosen') then
    raise exception 'fafa:import_bad_choices';
  end if;

  -- 每場活動只留最近一次匯入的復原資料
  delete from public.import_batches b where b.event_id = v_event and b.id <> p_batch;

  -- 先移除、再更新、最後新增：人數上限與員工編號不重複都以最後的結果為準。
  -- 被移除、被更新的人原本的樣子存起來，供復原。
  if coalesce(p_remove, false) then
    with m as materialized (select * from jsonb_to_recordset(v_match) as x(r integer, a uuid, k text)),
    gone as (
      delete from public.attendees a
      where a.event_id = v_event and a.source = 'import'
        and not exists (select 1 from m where m.a = a.id)
      returning to_jsonb(a) || jsonb_build_object('verify_hash',
        (select encode(v.code_hash, 'hex') from public.attendee_verify_codes v where v.attendee_id = a.id)) as row
    ) select count(*), coalesce(jsonb_agg(gone.row), '[]'::jsonb) into v_removed, v_gone from gone;
  end if;

  -- 名單在這裡叫 att：對照表有一欄也叫 a，寫 to_jsonb(a) 會拿到那一欄（一個編號）而不是整列
  select coalesce(jsonb_agg(to_jsonb(att.*) || jsonb_build_object('verify_hash', encode(vc.code_hash, 'hex'))), '[]'::jsonb) into v_old
    from public.attendees att
    join jsonb_to_recordset(v_match) as m(r integer, a uuid, k text) on m.a = att.id
    join public.import_rows s on s.batch_id = p_batch and s.row_no = m.r
    left join public.attendee_verify_codes vc on vc.attendee_id = att.id
    where att.event_id = v_event
      and ((att.employee_no, att.name, att.department, att.table_label, att.category, att.lottery_eligible, att.hire_date, att.diet, att.tags, att.note)
            is distinct from
          (s.employee_no, s.name, s.department, s.table_label, s.category, s.lottery_eligible, s.hire_date, s.diet, s.tags, s.note)
           or (s.verify_clear and vc.code_hash is not null)
           or (s.verify_hash is not null and s.verify_hash is distinct from vc.code_hash));
  with upd as (
    update public.attendees a
    set employee_no = s.employee_no, name = s.name, department = s.department, table_label = s.table_label,
        category = s.category, lottery_eligible = s.lottery_eligible, hire_date = s.hire_date, diet = s.diet,
        tags = s.tags, note = s.note, updated_at = now()
    from jsonb_to_recordset(v_match) as m(r integer, a uuid, k text)
    join public.import_rows s on s.batch_id = p_batch and s.row_no = m.r
    where a.id = m.a and a.event_id = v_event
      and a.id in (select (o->>'id')::uuid from jsonb_array_elements(v_old) o)
    returning 1
  ) select count(*) into v_updated from upd;

  select count(*) into v_new from jsonb_array_elements(v_match) x where x->>'k' = 'new';
  update public.events set short_id_seq = short_id_seq + v_new, roster_version = roster_version + 1
    where id = v_event returning short_id_seq - v_new into v_base;
  insert into public.attendees (org_id, event_id, short_id, employee_no, name, department, table_label, category,
                                lottery_eligible, hire_date, diet, tags, note, source, import_batch_id)
  select v_org, v_event, v_base + row_number() over (order by s.row_no), s.employee_no, s.name, s.department, s.table_label,
         s.category, s.lottery_eligible, s.hire_date, s.diet, s.tags, s.note, 'import', p_batch
  from jsonb_to_recordset(v_match) as m(r integer, a uuid, k text)
  join public.import_rows s on s.batch_id = p_batch and s.row_no = m.r
  where m.k = 'new';

  -- 驗證碼：填「清除」的拿掉，有填的更新，留空的不動。新增的人用剛剛發的短編號對回檔案的列。
  delete from public.attendee_verify_codes v
    using jsonb_to_recordset(v_match) as m(r integer, a uuid, k text), public.import_rows s
    where s.batch_id = p_batch and s.row_no = m.r and s.verify_clear and v.attendee_id = m.a and v.event_id = v_event;
  insert into public.attendee_verify_codes (attendee_id, org_id, event_id, code_hash)
    select m.a, v_org, v_event, s.verify_hash
    from jsonb_to_recordset(v_match) as m(r integer, a uuid, k text)
    join public.import_rows s on s.batch_id = p_batch and s.row_no = m.r
    where m.k <> 'new' and s.verify_hash is not null
    union all
    select a.id, v_org, v_event, n.verify_hash
    from (select s.verify_hash, v_base + row_number() over (order by s.row_no) as short_id
          from jsonb_to_recordset(v_match) as m(r integer, a uuid, k text)
          join public.import_rows s on s.batch_id = p_batch and s.row_no = m.r
          where m.k = 'new') n
    join public.attendees a on a.event_id = v_event and a.short_id = n.short_id
    where n.verify_hash is not null
  on conflict (attendee_id) do update set code_hash = excluded.code_hash, updated_at = now()
    where attendee_verify_codes.code_hash <> excluded.code_hash;
  if app.verify_code_clash(v_event) then raise exception 'fafa:verify_code_taken'; end if;

  delete from public.import_rows r where r.batch_id = p_batch;
  v_summary := jsonb_build_object('added', v_new, 'updated', v_updated, 'removed', v_removed,
                                  'total', (select count(*) from public.attendees a where a.event_id = v_event));
  update public.import_batches
    set status = 'applied', applied_at = now(), summary = v_summary, previewed = null,
        before = jsonb_build_object(
          'removed', v_gone,
          'updated', v_old,
          -- 這次新增與更新的人，套用完當下的指紋
          'hashes', coalesce((select jsonb_object_agg(a.id, app.roster_hash(a)) from public.attendees a
                              where a.event_id = v_event
                                and (a.import_batch_id = p_batch
                                     or a.id in (select (o->>'id')::uuid from jsonb_array_elements(v_old) o))), '{}'::jsonb))
    where id = p_batch;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, v_event, app.current_user_id(), 'roster.import',
            jsonb_build_object('added', v_new, 'updated', v_updated, 'removed', v_removed));
  return v_summary;
end $$;

create or replace function app.import_undo(p_event uuid, p_batch uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp set enable_nestloop = off as $$
declare
  v_org uuid := app.authorized_org();
  v_status text;
  v_batch uuid;
  v_before jsonb;
  v_deleted integer;
  v_restored integer;
  v_reverted integer;
begin
  select e.status into v_status from public.events e where e.id = p_event and e.org_id = v_org for update;
  if not found then raise exception 'fafa:event_not_found'; end if;
  if v_status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  select b.id, b.before into v_batch, v_before from public.import_batches b
    where b.event_id = p_event and b.status = 'applied' order by b.applied_at desc limit 1 for update;
  if not found or v_before is null then raise exception 'fafa:nothing_to_undo'; end if;
  if v_batch is distinct from p_batch then raise exception 'fafa:undo_stale'; end if;

  if exists (select 1 from public.attendees a
             join jsonb_each_text(v_before->'hashes') h on h.key = a.id::text
             where a.event_id = p_event and app.roster_hash(a) <> h.value) then
    raise exception 'fafa:undo_conflict';
  end if;

  with gone as (delete from public.attendees a where a.event_id = p_event and a.import_batch_id = v_batch returning 1)
  select count(*) into v_deleted from gone;

  with upd as (
    update public.attendees a
    set employee_no = b.employee_no, name = b.name, department = b.department, table_label = b.table_label,
        category = b.category, lottery_eligible = b.lottery_eligible, hire_date = b.hire_date, diet = b.diet,
        tags = coalesce(b.tags, '{}'), note = b.note, updated_at = now()
    from jsonb_to_recordset(v_before->'updated') as b(id uuid, employee_no text, name text, department text, table_label text, category text,
                                           lottery_eligible boolean, hire_date date, diet text, tags text[], note text)
    where a.id = b.id and a.event_id = p_event
    returning 1
  ) select count(*) into v_reverted from upd;

  with back as (
    insert into public.attendees (id, org_id, event_id, short_id, employee_no, name, department, table_label, category,
                                  lottery_eligible, hire_date, diet, tags, note, code_version, source, import_batch_id, created_at)
    select b.id, v_org, p_event, b.short_id, b.employee_no, b.name, b.department, b.table_label, b.category,
           b.lottery_eligible, b.hire_date, b.diet, coalesce(b.tags, '{}'), b.note, b.code_version, b.source, b.import_batch_id, b.created_at
    from jsonb_to_recordset(v_before->'removed') as b(id uuid, short_id integer, employee_no text, name text, department text, table_label text,
                                           category text, lottery_eligible boolean, hire_date date, diet text, tags text[], note text,
                                           code_version integer, source text, import_batch_id uuid, created_at timestamptz)
    where not exists (select 1 from public.attendees a where a.id = b.id)
    returning 1
  ) select count(*) into v_restored from back;

  -- 驗證碼也回到匯入前的樣子（新增的人刪掉時已經一起刪了）
  delete from public.attendee_verify_codes v using jsonb_to_recordset(v_before->'updated') as b(id uuid, verify_hash text)
    where v.attendee_id = b.id and v.event_id = p_event and b.verify_hash is null;
  insert into public.attendee_verify_codes (attendee_id, org_id, event_id, code_hash)
    select a.id, v_org, p_event, decode(b.verify_hash, 'hex')
    from jsonb_to_recordset((v_before->'updated') || (v_before->'removed')) as b(id uuid, verify_hash text)
    join public.attendees a on a.id = b.id and a.event_id = p_event
    where b.verify_hash is not null
  on conflict (attendee_id) do update set code_hash = excluded.code_hash, updated_at = now();
  if app.verify_code_clash(p_event) then raise exception 'fafa:verify_code_taken'; end if;

  update public.import_batches set status = 'undone', undone_at = now(), before = null where id = v_batch;
  update public.events set roster_version = roster_version + 1 where id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'roster.import_undo',
            jsonb_build_object('removed', v_deleted, 'restored', v_restored, 'reverted', v_reverted));
  return jsonb_build_object('removed', v_deleted, 'restored', v_restored, 'reverted', v_reverted,
                            'total', (select count(*) from public.attendees a where a.event_id = p_event));
end $$;

-- 彩排 -------------------------------------------------------------------------
-- 和 20261229000027 相同，多了把驗證碼一起帶到分身。

create or replace function app.rehearsal_start(p_event uuid, p_code text, p_all_here boolean) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  e public.events;
  v_id uuid;
begin
  if v_org is null then raise exception 'fafa:not_member'; end if;
  select * into e from public.events where id = p_event and org_id = v_org for update;
  if e.id is null then raise exception 'fafa:event_not_found'; end if;
  if e.rehearsal_of is not null then raise exception 'fafa:is_rehearsal'; end if;
  if e.status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  select x.id into v_id from public.events x where x.rehearsal_of = p_event;
  if v_id is not null then return jsonb_build_object('id', v_id, 'created', false); end if;

  insert into public.events (org_id, code, name, event_date, starts_at, activated_at, attendee_limit, settings, primary_color, theme,
                             walk_in_lottery, self_checkin, welcome_names, short_id_seq, rehearsal_of)
    -- 名稱加上「【彩排】」：匯出的清冊、手機頁、報到站、後台標題都用活動名稱，這樣每個地方都看得出是彩排
    values (e.org_id, p_code, left('【彩排】' || e.name, 100), e.event_date, e.starts_at, e.activated_at, e.attendee_limit, e.settings, e.primary_color, e.theme,
            e.walk_in_lottery, e.self_checkin, e.welcome_names, e.short_id_seq, e.id)
    returning id into v_id;

  insert into public.attendees (org_id, event_id, short_id, employee_no, name, department, table_label, category, source,
                                lottery_eligible, hire_date, diet, tags, note)
    select a.org_id, v_id, a.short_id, a.employee_no, a.name, a.department, a.table_label, a.category, a.source,
           a.lottery_eligible, a.hire_date, a.diet, a.tags, a.note
    from public.attendees a where a.event_id = p_event;
  -- 短編號在分身裡和正式活動一樣，用它對人
  insert into public.attendee_verify_codes (attendee_id, org_id, event_id, code_hash)
    select n.id, v.org_id, v_id, v.code_hash
    from public.attendee_verify_codes v
    join public.attendees a on a.id = v.attendee_id
    join public.attendees n on n.event_id = v_id and n.short_id = a.short_id
    where v.event_id = p_event;

  insert into public.event_assets (event_id, org_id, kind, content_type, bytes, hash)
    select v_id, s.org_id, s.kind, s.content_type, s.bytes, s.hash from public.event_assets s where s.event_id = p_event;

  perform app.copy_setup(p_event, v_id);

  -- 彩排一開始就開放報到（分片數和正式的同一個算法）
  perform app.open_checkin(v_id);
  if coalesce(p_all_here, false) then
    insert into public.checkin_events (id, org_id, event_id, attendee_id, kind, method, station_id, occurred_at)
      select gen_random_uuid(), a.org_id, v_id, a.id, 'checkin', 'search', null, clock_timestamp()
      from public.attendees a where a.event_id = v_id;
  end if;

  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'rehearsal.start', jsonb_build_object('all_here', coalesce(p_all_here, false)));
  return jsonb_build_object('id', v_id, 'created', true);
end $$;

-- 自助報到 ---------------------------------------------------------------------
-- 和 20261215000009 相同，多回傳這場有沒有人設了驗證碼：有才提供「用驗證碼報到」。

create or replace function app.self_gate(p_code text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_id uuid;
begin
  select id into v_id from public.events where code = p_code;
  if not found then return null; end if;
  perform app.auto_open_checkin(v_id);
  perform app.self_failures_sweep();
  return (select jsonb_build_object('eventId', e.id, 'name', e.name, 'mode', e.self_checkin, 'status', e.status, 'look', app.look_json(e.id),
                                     'verify', exists (select 1 from public.attendee_verify_codes v where v.event_id = e.id))
          from public.events e where e.id = v_id);
end $$;

-- 用員工編號＋姓名、員工編號＋驗證碼、或姓名＋驗證碼報到。比對時忽略全形半形、大小寫與空白；三項都給的話三項都要對。
-- 和 20261215000009 相同，多了 p_verify（預設 null，部署途中的舊版 API 照樣呼叫得到）。回傳的 status 不變：
--   mismatch 一律不說是哪一項不對，也不說名單上有沒有這個人、是不是有兩個人同名。
-- 次數：給了員工編號就依員工編號計算；只給姓名＋驗證碼的依姓名計算（成功也不歸零）。手機的那一份照舊。
--   查得到、查不到、驗證碼不對、同名分不出來，走的都是同一段：算一次雜湊、查一次、記兩筆次數。
drop function app.self_checkin(text, text, text, text, uuid, boolean);
create function app.self_checkin(p_code text, p_emp text, p_name text, p_device text, p_id uuid, p_pass_ok boolean, p_verify text default null) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  e public.events;
  g record;
  v_emp text := app.norm_employee_no(left(coalesce(p_emp, ''), 60));
  v_name text := app.norm_key(left(coalesce(p_name, ''), 120));
  v_code text := app.norm_employee_no(left(coalesce(p_verify, ''), 40));
  v_by_name boolean := v_emp is null and v_name <> '' and v_code is not null;
  v_secret bytea;
  v_hash bytea;
  v_hits uuid[];
  v_keys bytea[];
  v_kinds text[] := array['device', case when v_by_name then 'name' else 'emp' end];
  v_locks bigint[];
  v_until timestamptz;
  v_attendee uuid;
  v_fail public.self_checkin_failures;
  v_n integer;
  v_worst integer := 0;
  i integer;
begin
  if p_id is null then raise exception 'fafa:bad_checkin_id'; end if;
  if p_device is null or p_device !~ '^[A-Za-z0-9_-]{16,64}$' then return jsonb_build_object('status', 'mismatch', 'left', 0); end if;
  select * into g from app.self_checkin_gate(p_code, p_pass_ok);
  if g.stop is not null then return g.stop; end if;
  e := g.e;

  v_secret := app.verify_secret(e.id);
  v_hash := app.verify_hash(v_secret, v_code);
  v_keys := array[digest('device:' || p_device, 'sha256'),
                  -- 姓名比較好猜，雜湊加上活動的金鑰
                  case when v_by_name then hmac(convert_to('fafa-self-name:' || v_name, 'UTF8'), v_secret, 'sha256')
                       else digest('emp:' || coalesce(v_emp, ''), 'sha256') end];
  -- 同一支手機、同一個員工編號（或姓名）的嘗試一次只處理一個：同時送很多個也不能多猜。兩把鎖照數字大小拿，不會互相卡死。
  select array_agg(k order by k) into v_locks
    from unnest(array[hashtextextended(e.id::text || ':d:' || p_device, 0),
                      hashtextextended(e.id::text || case when v_by_name then ':n:' || v_name else ':e:' || coalesce(v_emp, '') end, 0)]) as t(k);
  perform pg_advisory_xact_lock(v_locks[1]);
  perform pg_advisory_xact_lock(v_locks[2]);

  -- 有人灌了大量假的嘗試：在比對之前就擋下（比對之後才擋的話，等於可以不限次數地猜）
  perform app.self_failures_sweep();
  if (select count(*) from (select 1 from public.self_checkin_failures f where f.event_id = e.id limit 20000) x) >= 20000 then
    return jsonb_build_object('status', 'locked', 'retryAfter', 60);
  end if;

  select max(f.locked_until) into v_until from public.self_checkin_failures f
    where f.event_id = e.id and f.locked_until > now()
      and ((f.kind = 'device' and f.key_hash = v_keys[1]) or (f.kind = v_kinds[2] and f.key_hash = v_keys[2]));
  if v_until is not null then
    return jsonb_build_object('status', 'locked', 'retryAfter', greatest(1, ceil(extract(epoch from v_until - now()))::integer));
  end if;

  if v_emp is not null and (v_name <> '' or v_code is not null) then
    select a.id into v_attendee from public.attendees a
      where a.event_id = e.id and a.employee_no = v_emp and (v_name = '' or app.norm_key(a.name) = v_name)
        and (v_code is null or exists (select 1 from public.attendee_verify_codes v where v.attendee_id = a.id and v.code_hash = v_hash))
      for update of a;
  elsif v_by_name then
    -- 剛好一個人符合才算；寫入時不收姓名和驗證碼都一樣的兩個人，這裡再擋一次
    select array_agg(x.id) into v_hits from (
      select a.id from public.attendees a
      where a.event_id = e.id and app.norm_key(a.name) = v_name
        and exists (select 1 from public.attendee_verify_codes v where v.attendee_id = a.id and v.code_hash = v_hash)
      limit 2) x;
    if cardinality(v_hits) = 1 then
      select a.id into v_attendee from public.attendees a where a.id = v_hits[1] for update of a;
    end if;
  end if;

  if v_attendee is null then
    for i in 1..2 loop
      select * into v_fail from public.self_checkin_failures where event_id = e.id and kind = v_kinds[i] and key_hash = v_keys[i];
      -- 暫停過了就重新算；放超過 10 分鐘的也不算「連續」
      v_n := case when not found or v_fail.locked_until is not null or v_fail.updated_at < now() - interval '10 minutes'
                  then 1 else v_fail.failures + 1 end;
      insert into public.self_checkin_failures (event_id, org_id, kind, key_hash, failures, locked_until, updated_at)
        values (e.id, e.org_id, v_kinds[i], v_keys[i], v_n, case when v_n >= 5 then now() + interval '1 minute' end, now())
      on conflict (event_id, kind, key_hash) do update
        set failures = excluded.failures, locked_until = excluded.locked_until, updated_at = excluded.updated_at;
      v_worst := greatest(v_worst, v_n);
    end loop;
    if v_worst >= 5 then return jsonb_build_object('status', 'locked', 'retryAfter', 60); end if;
    return jsonb_build_object('status', 'mismatch', 'left', 5 - v_worst);
  end if;

  -- 姓名那一筆成功也不清：同名的人可以用自己的驗證碼報到，把猜別人的次數歸零。留著自然過期（10 分鐘）。
  -- 員工編號只對到一個人，照舊清掉
  delete from public.self_checkin_failures
    where event_id = e.id and ((kind = 'device' and key_hash = v_keys[1]) or (kind = 'emp' and not v_by_name and key_hash = v_keys[2]));
  return app.self_checkin_done(e, v_attendee, p_id);
end $$;

-- 權限：改寫的函式沿用原本的授權；新的與重建的在這裡給。 ------------------------------
revoke all on function
  app.verify_secret(uuid), app.verify_hash(bytea, text), app.verify_code_ok(text), app.verify_code_clash(uuid),
  app.self_checkin(text, text, text, text, uuid, boolean, text)
  from public, anon, authenticated;
grant execute on function app.self_checkin(text, text, text, text, uuid, boolean, text) to fafa_app;
