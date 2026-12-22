-- T05（一）：活動設定、名單欄位、人數上限、名單匯入（預覽、套用、復原）、開放報到時固定分片數、複製活動。
--
-- 原則：
-- 1. 名單的新增、匯入、復原都只能經由這裡的函式；應用程式角色不能直接 insert 或 delete 參加者。
-- 2. 短編號（印在個人 QR 裡）每場活動只會往上加，刪掉的人的編號不會再發給別人。
-- 3. 人數上限由資料表的觸發器把關，不管從哪條路新增都擋得住。
-- 4. 身分證字號、居留證號不能進資料庫（AC-PLT-11）：資料表本身就有檢查。
--
-- 回復方式：刪掉這裡新增的函式、觸發器、import_batches、import_rows 與新增的欄位和約束；
-- 把 20261215000004 的 app.attendee_session 建回來；還給 fafa_app 對 events、attendees 的整表 insert、update。

-- 文字正規化 -----------------------------------------------------------------
-- 比對用：全形半形視為相同、不分大小寫、忽略空白。
-- 這兩個函式不掛 search_path 設定（掛了資料庫就不能把它展開在查詢裡，幾千列的比對會慢很多）；
-- 裡面用到的函式都寫明是 pg_catalog 的，所以不受呼叫者的 search_path 影響。
create function app.norm_key(p text) returns text
language sql immutable parallel safe as $$
  select pg_catalog.lower(pg_catalog.regexp_replace(pg_catalog.normalize(coalesce(p, ''), 'NFKC'), '\s+', '', 'g'))
$$;

-- 員工編號的存法：全形轉半形、去掉空白、英文轉大寫；空字串當成沒有。開頭的 0 原樣保留（存文字）。
create function app.norm_employee_no(p text) returns text
language sql immutable parallel safe as $$
  select nullif(pg_catalog.upper(pg_catalog.regexp_replace(pg_catalog.normalize(coalesce(p, ''), 'NFKC'), '\s+', '', 'g')), '')
$$;

-- 身分證字號或居留證號（含檢查碼正確才算）。與 packages/core/src/idnumber.ts 相同。
create function app.is_tw_id(p text) returns boolean
language plpgsql immutable parallel safe set search_path = pg_catalog as $$
declare
  s text := upper(coalesce(p, ''));
  codes constant text := 'ABCDEFGHJKLMNPQRSTUVXYWZIO'; -- 位置 + 9 = 英文字代表的數字（A=10 … O=35）
  n integer;
  total integer;
  i integer;
begin
  if s !~ '^[A-Z]([1289]|[A-D])[0-9]{8}$' then return false; end if;
  n := position(substr(s, 1, 1) in codes) + 9;
  total := (n / 10) + (n % 10) * 9;
  if substr(s, 2, 1) ~ '[A-D]' then
    total := total + ((position(substr(s, 2, 1) in codes) + 9) % 10) * 8; -- 舊式居留證：第二碼英文取個位數
  else
    total := total + substr(s, 2, 1)::integer * 8;
  end if;
  for i in 3..9 loop
    total := total + substr(s, i, 1)::integer * (10 - i);
  end loop;
  total := total + substr(s, 10, 1)::integer;
  return total % 10 = 0;
end $$;

-- 一段文字裡有沒有夾著身分證字號或居留證號（前後不能再接英數字，避免誤判較長的編號）。
-- 字與字中間夾著空白、連字號、底線、句點、斜線（最多 3 個）或看不見的字元也算：「A123 456789」「A123-456-789」都擋。
-- 與 packages/core/src/idnumber.ts 的 containsTwId 相同，兩邊跑同一批測試資料。
create function app.contains_tw_id(p text) returns boolean
language plpgsql immutable parallel safe set search_path = pg_catalog as $$
declare
  s text;
  m text[];
begin
  if p is null or length(p) < 10 then return false; end if;
  s := upper(normalize(p, NFKC));
  s := regexp_replace(s, '[​-‏⁠﻿­]', '', 'g');
  for m in select regexp_matches(s,
      '(?:^|[^A-Z0-9])([A-Z][\s_./‐-―-]{0,3}(?:[1289]|[A-D])(?:[\s_./‐-―-]{0,3}[0-9]){8})(?![A-Z0-9])', 'g') loop
    if app.is_tw_id(regexp_replace(m[1], '[^A-Z0-9]', '', 'g')) then return true; end if;
  end loop;
  return false;
end $$;

-- 活動 -----------------------------------------------------------------------
alter table public.events
  add column activated_at timestamptz,             -- 開通時間；空的就是試用（T18 開通時寫入）
  add column attendee_limit integer check (attendee_limit is null or attendee_limit between 1 and 5000), -- 開通的人數級距
  add column shard_count integer check (shard_count is null or shard_count between 1 and 32), -- 開放報到時固定
  add column checkin_opened_at timestamptz,
  add column roster_version integer not null default 0, -- 名單每變動一次加一
  add column short_id_seq integer not null default 0,   -- 已發出的最大短編號
  add column settings jsonb not null default '{}'::jsonb
    check (jsonb_typeof(settings) = 'object' and length(settings::text) <= 8000),
  add column copied_from uuid;
update public.events e
  set short_id_seq = coalesce((select max(a.short_id) from public.attendees a where a.event_id = e.id), 0);

-- 應用程式只能寫這幾欄；狀態、開通、人數級距、分片數、短編號計數都只能經由函式或平台後台改。
revoke insert, update on public.events from fafa_app;
grant insert (org_id, code, name, event_date, starts_at) on public.events to fafa_app;
grant update (name, event_date, starts_at, settings) on public.events to fafa_app;

-- 參加者 ---------------------------------------------------------------------
update public.attendees set employee_no = app.norm_employee_no(employee_no)
  where employee_no is distinct from app.norm_employee_no(employee_no);

alter table public.attendees
  add column lottery_eligible boolean not null default true,
  add column hire_date date,
  add column diet text,
  add column tags text[] not null default '{}',
  add column note text,
  add column import_batch_id uuid,                 -- 是哪一次匯入新增的（復原時只刪這些人）
  add column updated_at timestamptz not null default now(),
  drop constraint attendees_source_check,
  add constraint attendees_source_check check (source in ('import', 'manual', 'walk_in')),
  add constraint attendees_employee_no_check
    check (employee_no is null or (employee_no = app.norm_employee_no(employee_no) and length(employee_no) <= 40)),
  add constraint attendees_text_check
    check (name = btrim(name)
           and coalesce(length(department), 0) <= 60 and coalesce(length(table_label), 0) <= 20
           and coalesce(length(diet), 0) <= 20 and coalesce(length(note), 0) <= 200
           and cardinality(tags) <= 10 and length(array_to_string(tags, ',')) <= 200),
  add constraint attendees_hire_date_check check (hire_date is null or hire_date between date '1940-01-01' and date '2100-01-01'),
  add constraint attendees_no_id_number
    check (not app.contains_tw_id(concat_ws(' | ', employee_no, name, department, table_label, diet, note, array_to_string(tags, ' | '))));

revoke insert, update on public.attendees from fafa_app;

-- 人數上限（AC-PLT-03、P5）：
--   試用（還沒開通）：全部最多 20 人。
--   開通後：名單（匯入＋後台新增）不超過級距；加上現場新增，全部不超過級距的 110%。
create function app.enforce_roster_limit() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  r record;
  v_activated boolean;
  v_limit integer;
  v_roster integer;
  v_total integer;
begin
  for r in select distinct n.event_id from new_rows n order by 1 loop
    -- 同一場活動同時新增時排隊，才不會兩邊各自算到「還沒滿」
    perform pg_advisory_xact_lock(hashtextextended('roster:' || r.event_id::text, 0));
    select e.activated_at is not null, case when e.activated_at is null then 20 else coalesce(e.attendee_limit, 20) end
      into v_activated, v_limit from public.events e where e.id = r.event_id;
    select count(*) filter (where a.source <> 'walk_in'), count(*) into v_roster, v_total
      from public.attendees a where a.event_id = r.event_id;
    if v_roster > v_limit or v_total > (case when v_activated then ceil(v_limit * 1.1) else v_limit end) then
      raise exception 'fafa:roster_limit' using detail = v_limit::text;
    end if;
  end loop;
  return null;
end $$;
create trigger attendees_limit after insert on public.attendees
  referencing new table as new_rows for each statement execute function app.enforce_roster_limit();

-- 給畫面顯示用：這場活動的人數上限與目前人數。
create function app.roster_usage(p_event uuid)
returns table (trial boolean, roster_limit integer, roster integer, total integer)
language sql stable security definer set search_path = public, pg_temp as $$
  select e.activated_at is null,
         case when e.activated_at is null then 20 else coalesce(e.attendee_limit, 20) end,
         (select count(*)::integer from public.attendees a where a.event_id = e.id and a.source <> 'walk_in'),
         (select count(*)::integer from public.attendees a where a.event_id = e.id)
  from public.events e where e.id = p_event and e.org_id = app.authorized_org()
$$;

-- 後台新增一位參加者（之後報到站的現場新增也走這裡）。
create function app.add_attendee(p_event uuid, p_row jsonb, p_source text) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v_short integer;
  v_id uuid;
begin
  if p_source not in ('manual', 'walk_in') then raise exception 'fafa:bad_source'; end if;
  update public.events set short_id_seq = short_id_seq + 1, roster_version = roster_version + 1
    where id = p_event and org_id = v_org and status not in ('ended', 'readonly')
    returning short_id_seq into v_short;
  if not found then
    if exists (select 1 from public.events where id = p_event and org_id = v_org) then
      raise exception 'fafa:event_closed';
    end if;
    raise exception 'fafa:event_not_found';
  end if;
  insert into public.attendees (org_id, event_id, short_id, employee_no, name, department, table_label, category,
                                lottery_eligible, hire_date, diet, tags, note, source)
  values (v_org, p_event, v_short, app.norm_employee_no(p_row->>'employee_no'), btrim(p_row->>'name'),
          nullif(btrim(p_row->>'department'), ''), nullif(btrim(p_row->>'table_label'), ''),
          coalesce(nullif(p_row->>'category', ''), case when p_source = 'walk_in' then 'guest' else 'employee' end),
          coalesce((p_row->>'lottery_eligible')::boolean, p_source <> 'walk_in'), -- 現場新增預設不參加抽獎（P4）
          (p_row->>'hire_date')::date, nullif(btrim(p_row->>'diet'), ''),
          coalesce((select array_agg(t) from jsonb_array_elements_text(case when jsonb_typeof(p_row->'tags') = 'array' then p_row->'tags' else '[]'::jsonb end) t), '{}'),
          nullif(btrim(p_row->>'note'), ''), p_source)
  returning id into v_id;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'attendee.add', jsonb_build_object('source', p_source));
  return v_id;
end $$;

-- 名單匯入 -------------------------------------------------------------------
-- 流程：開始（建立草稿）→ 分批上傳到暫存表 → 預覽（新增、更新、移除各幾筆）→ 套用（先存快照）→ 可復原最近一次。
-- 暫存表與快照都有個資：暫存在套用或取消時刪除；快照每場活動只留最近一次，復原後立刻清掉。
create table public.import_batches (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  event_id uuid not null,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  status text not null default 'draft' check (status in ('draft', 'applied', 'undone')),
  file_name text not null default '' check (length(file_name) <= 200 and not app.contains_tw_id(file_name)),
  expected_rows integer not null check (expected_rows between 1 and 5000),
  rev integer not null default 0,                  -- 草稿內容每上傳一次加一
  previewed jsonb,                                 -- 最近一次預覽是看哪一版草稿、哪一版名單、哪些「同一人」的選擇
  before jsonb,                                    -- 復原用：這次匯入動過的人原本的樣子（只留最近一次）
  summary jsonb not null default '{}'::jsonb,
  applied_at timestamptz,
  undone_at timestamptz,
  foreign key (event_id, org_id) references public.events(id, org_id) on delete cascade
);
create index import_batches_event_idx on public.import_batches(event_id, created_at desc);

create table public.import_rows (
  batch_id uuid not null references public.import_batches(id) on delete cascade,
  org_id uuid not null references public.orgs(id) on delete cascade,
  row_no integer not null check (row_no between 1 and 5000),
  employee_no text,
  name text not null check (name = btrim(name) and length(name) between 1 and 100),
  department text,
  table_label text,
  category text not null default 'employee' check (category in ('employee', 'family', 'vendor', 'guest')),
  lottery_eligible boolean not null default true,
  hire_date date check (hire_date is null or hire_date between date '1940-01-01' and date '2100-01-01'),
  diet text,
  tags text[] not null default '{}',
  note text,
  primary key (batch_id, row_no),
  check (employee_no is null or (employee_no = app.norm_employee_no(employee_no) and length(employee_no) <= 40)),
  check (coalesce(length(department), 0) <= 60 and coalesce(length(table_label), 0) <= 20
         and coalesce(length(diet), 0) <= 20 and coalesce(length(note), 0) <= 200
         and cardinality(tags) <= 10 and length(array_to_string(tags, ',')) <= 200),
  check (not app.contains_tw_id(concat_ws(' | ', employee_no, name, department, table_label, diet, note, array_to_string(tags, ' | '))))
);

alter table public.import_batches enable row level security;
alter table public.import_rows enable row level security;
revoke all on public.import_batches, public.import_rows from anon, authenticated;
-- 應用程式角色不直接讀寫這兩張表，全部經由下面的函式。
insert into public.data_registry (table_name, has_personal_data, retention) values
  ('import_batches', true, '復原用的資料每場活動只留最近一次，復原後立刻清除；草稿放超過 1 天就不能再用，其餘與名單同時刪除（活動日後 90 天）'),
  ('import_rows', true, '套用或取消匯入時刪除；沒做完的最晚 1 天後清掉');

create function app.import_start(p_event uuid, p_file text, p_rows integer)
returns table (batch uuid, roster_version integer)
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v_status text;
  v_version integer;
  v_batch uuid;
begin
  select e.status, e.roster_version into v_status, v_version
    from public.events e where e.id = p_event and e.org_id = v_org for update;
  if not found then raise exception 'fafa:event_not_found'; end if;
  if v_status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  if p_rows is null or p_rows < 1 or p_rows > 5000 then raise exception 'fafa:import_too_many'; end if;
  -- 一場活動同時只有一份草稿；順便清掉這個組織裡放超過一天的草稿
  delete from public.import_batches b
    where b.org_id = v_org and b.status = 'draft'
      and (b.event_id = p_event or b.created_at < now() - interval '1 day');
  insert into public.import_batches (org_id, event_id, created_by, file_name, expected_rows)
    values (v_org, p_event, app.current_user_id(), left(coalesce(p_file, ''), 200), p_rows)
    returning id into v_batch;
  return query select v_batch, v_version;
end $$;

-- 這份草稿是不是我的、還能不能用（放超過一天就不能用）；回傳活動編號。
create function app.import_draft_event(p_batch uuid) returns uuid
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_event uuid;
begin
  select b.event_id into v_event from public.import_batches b
    where b.id = p_batch and b.org_id = app.authorized_org()
      and b.status = 'draft' and b.created_by = app.current_user_id()
      and b.created_at > now() - interval '1 day';
  if not found then raise exception 'fafa:import_not_found'; end if;
  return v_event;
end $$;

-- 鎖住我的草稿再動它：檢查與上鎖是同一個查詢，等鎖的期間草稿被套用或取消了就會查不到。
-- 活動已經結束的話，草稿也不能再用。只給這個檔案裡的函式呼叫。
create function app.import_lock_draft(p_batch uuid, out event_id uuid, out expected_rows integer, out rev integer, out previewed jsonb)
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  select b.event_id, b.expected_rows, b.rev, b.previewed into event_id, expected_rows, rev, previewed
    from public.import_batches b
    where b.id = p_batch and b.org_id = app.authorized_org()
      and b.status = 'draft' and b.created_by = app.current_user_id()
      and b.created_at > now() - interval '1 day'
    for update;
  if not found then raise exception 'fafa:import_not_found'; end if;
  if exists (select 1 from public.events e where e.id = event_id and e.status in ('ended', 'readonly')) then
    raise exception 'fafa:event_closed';
  end if;
end $$;

-- 上傳一批（重送同一批不會重複）。資料列的格式由資料表的檢查把關。
-- 草稿內容一動，先前的預覽就不算數：套用前要重新預覽。
create function app.import_add_rows(p_batch uuid, p_rows jsonb) returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v_expected integer;
  v_count integer;
begin
  select d.expected_rows into v_expected from app.import_lock_draft(p_batch) d;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 500 then raise exception 'fafa:import_bad_rows'; end if;
  if exists (select 1 from jsonb_array_elements(p_rows) x
             where jsonb_typeof(x) <> 'object' or coalesce(x->>'row_no', '') !~ '^[1-9][0-9]{0,3}$'
                or (x->>'row_no')::integer > v_expected) then
    raise exception 'fafa:import_bad_rows';
  end if;
  if (select count(distinct x->>'row_no') from jsonb_array_elements(p_rows) x) <> jsonb_array_length(p_rows) then
    raise exception 'fafa:import_bad_rows';
  end if;
  insert into public.import_rows (batch_id, org_id, row_no, employee_no, name, department, table_label, category,
                                  lottery_eligible, hire_date, diet, tags, note)
  select p_batch, v_org, r.row_no, app.norm_employee_no(r.employee_no), btrim(r.name),
         nullif(btrim(r.department), ''), nullif(btrim(r.table_label), ''), coalesce(nullif(r.category, ''), 'employee'),
         coalesce(r.lottery_eligible, true), r.hire_date, nullif(btrim(r.diet), ''), coalesce(r.tags, '{}'), nullif(btrim(r.note), '')
  from jsonb_to_recordset(p_rows) as r(row_no integer, employee_no text, name text, department text, table_label text,
                                       category text, lottery_eligible boolean, hire_date date, diet text, tags text[], note text)
  on conflict (batch_id, row_no) do update set
    employee_no = excluded.employee_no, name = excluded.name, department = excluded.department,
    table_label = excluded.table_label, category = excluded.category, lottery_eligible = excluded.lottery_eligible,
    hire_date = excluded.hire_date, diet = excluded.diet, tags = excluded.tags, note = excluded.note;
  update public.import_batches set rev = rev + 1, previewed = null where id = p_batch;
  select count(*)::integer into v_count from public.import_rows where batch_id = p_batch;
  return v_count;
end $$;

-- 比對：檔案裡的每一列是名單上的誰。
--   有員工編號的：用員工編號。
--   沒有員工編號的：用「姓名＋身分類別＋部門」（忽略全形半形、大小寫、空白）；同一組有好幾個人就照順序一對一。
--   其餘：主辦指定「和名單上的某人是同一人」（只能選同名、還沒被對到的人），沒指定就當新增。
-- 只給這個檔案裡的函式呼叫，不開放給應用程式角色。
-- 這幾個函式處理的是整份名單對整份名單（幾千列對幾千列），一律用雜湊配對，不讓資料庫選到一列一列對的做法。
create function app.import_match(p_batch uuid, p_choices jsonb)
returns table (row_no integer, attendee_id uuid, kind text)
language sql stable security definer set search_path = public, pg_temp set enable_nestloop = off as $$
  with b as (select id, event_id from public.import_batches where id = p_batch),
  s as (select r.* from public.import_rows r join b on r.batch_id = b.id),
  e as (select a.* from public.attendees a join b on a.event_id = b.event_id),
  by_no as (
    select s.row_no, e.id as attendee_id from s join e on e.employee_no = s.employee_no
  ),
  s_key as (
    select s.row_no, app.norm_key(s.name) as k_name, s.category, app.norm_key(s.department) as k_dept,
           row_number() over (partition by app.norm_key(s.name), s.category, app.norm_key(s.department) order by s.row_no) as rn
    from s where s.employee_no is null
  ),
  e_key as (
    select e.id, app.norm_key(e.name) as k_name, e.category, app.norm_key(e.department) as k_dept,
           row_number() over (partition by app.norm_key(e.name), e.category, app.norm_key(e.department) order by e.short_id) as rn
    from e where e.employee_no is null
  ),
  auto as materialized (
    select row_no, attendee_id from by_no
    union all
    select s_key.row_no, e_key.id from s_key join e_key using (k_name, category, k_dept, rn)
  ),
  chosen as materialized (
    select case when c.key ~ '^[1-9][0-9]{0,3}$' then c.key::integer end as row_no, -- 「01」這種寫法不收：不然同一列能指定兩個人
           case when c.value #>> '{}' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then (c.value #>> '{}')::uuid end as attendee_id
    from jsonb_each(case when jsonb_typeof(p_choices) = 'object' then p_choices else '{}'::jsonb end) c
  ),
  chosen_named as materialized (
    select c.row_no, c.attendee_id, app.norm_key(s.name) as s_name, app.norm_key(e.name) as e_name
    from chosen c
    join s on s.row_no = c.row_no
    join e on e.id = c.attendee_id
  ),
  valid_chosen as (
    select distinct on (c.attendee_id) c.row_no, c.attendee_id
    from chosen_named c
    where c.s_name = c.e_name
      and not exists (select 1 from auto a where a.row_no = c.row_no)
      and not exists (select 1 from auto a where a.attendee_id = c.attendee_id)
    order by c.attendee_id, c.row_no
  )
  select s.row_no, coalesce(a.attendee_id, v.attendee_id),
         case when a.attendee_id is not null then 'auto' when v.attendee_id is not null then 'chosen' else 'new' end
  from s
  left join auto a on a.row_no = s.row_no
  left join valid_chosen v on v.row_no = s.row_no
$$;

-- 預覽：不寫入任何名單資料。只在草稿上記下「這次預覽看的是哪一版草稿、哪一版名單、哪些選擇」，套用時要一模一樣。
-- 名單版本和差異是同一個查詢算出來的，不會一個新一個舊。
create function app.import_preview(p_batch uuid, p_choices jsonb) returns jsonb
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
  pair as (
    select m.row_no, m.kind, e.id,
           (e.employee_no, e.name, e.department, e.table_label, e.category, e.lottery_eligible, e.hire_date, e.diet, e.tags, e.note)
             is distinct from
           (s.employee_no, s.name, s.department, s.table_label, s.category, s.lottery_eligible, s.hire_date, s.diet, s.tags, s.note) as changed
    from m join s on s.row_no = m.row_no left join e on e.id = m.attendee_id
  ),
  gone as (select e.* from e where not exists (select 1 from m where m.attendee_id = e.id)),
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

-- 名單資料的指紋：復原時用來看「這個人在匯入之後有沒有再被改過」。只給這個檔案裡的函式呼叫。
create function app.roster_hash(a public.attendees) returns text
language sql immutable set search_path = pg_catalog as $$
  select md5(jsonb_build_array(a.employee_no, a.name, a.department, a.table_label, a.category, a.lottery_eligible,
                               a.hire_date, a.diet, a.tags, a.note)::text)
$$;

-- 套用。只套用主辦剛剛預覽過的那一份：草稿內容、名單版本、「同一人」的選擇都要和預覽時一樣，
-- 有任何一樣不同就不套用，請主辦重新預覽。
create function app.import_apply(p_batch uuid, p_choices jsonb, p_remove boolean, p_roster_version integer) returns jsonb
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
      returning to_jsonb(a) as row
    ) select count(*), coalesce(jsonb_agg(gone.row), '[]'::jsonb) into v_removed, v_gone from gone;
  end if;

  -- 名單在這裡叫 att：對照表有一欄也叫 a，寫 to_jsonb(a) 會拿到那一欄（一個編號）而不是整列
  select coalesce(jsonb_agg(to_jsonb(att.*)), '[]'::jsonb) into v_old
    from public.attendees att
    join jsonb_to_recordset(v_match) as m(r integer, a uuid, k text) on m.a = att.id
    join public.import_rows s on s.batch_id = p_batch and s.row_no = m.r
    where att.event_id = v_event
      and (att.employee_no, att.name, att.department, att.table_label, att.category, att.lottery_eligible, att.hire_date, att.diet, att.tags, att.note)
            is distinct from
          (s.employee_no, s.name, s.department, s.table_label, s.category, s.lottery_eligible, s.hire_date, s.diet, s.tags, s.note);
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

-- 取消：放太久已經不能用的草稿也可以取消（把暫存的名單刪掉）。
create function app.import_cancel(p_batch uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  delete from public.import_batches b
    where b.id = p_batch and b.org_id = app.authorized_org()
      and b.status = 'draft' and b.created_by = app.current_user_id();
  if not found then raise exception 'fafa:import_not_found'; end if;
end $$;

-- 最近一次匯入（給「復原」按鈕用）。
create function app.import_last(p_event uuid)
returns table (batch uuid, applied_at timestamptz, summary jsonb, can_undo boolean)
language sql stable security definer set search_path = public, pg_temp as $$
  select b.id, b.applied_at, b.summary, b.before is not null
  from public.import_batches b
  where b.event_id = p_event and b.org_id = app.authorized_org() and b.status = 'applied'
  order by b.applied_at desc limit 1
$$;

-- 復原最近一次匯入：這次匯入新增的人刪掉、被移除的人放回來（短編號與個人碼版本不變，原本的 QR 照樣能用）、
-- 被更新的人改回去。只動這次匯入動過的人；匯入之後才用其他方式新增或沒被這次匯入碰到的人不動。
-- p_batch 是主辦在畫面上看到、要復原的那一次：如果最近一次已經不是它，就不復原。
-- 這次新增或更新的人在匯入之後又被改過的話，整個不復原（不然會把後來的修改蓋掉或刪掉）。
create function app.import_undo(p_event uuid, p_batch uuid) returns jsonb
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

  update public.import_batches set status = 'undone', undone_at = now(), before = null where id = v_batch;
  update public.events set roster_version = roster_version + 1 where id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'roster.import_undo',
            jsonb_build_object('removed', v_deleted, 'restored', v_restored, 'reverted', v_reverted));
  return jsonb_build_object('removed', v_deleted, 'restored', v_restored, 'reverted', v_reverted,
                            'total', (select count(*) from public.attendees a where a.event_id = p_event));
end $$;

-- 開放報到：固定分片數（design.md 5.2）。分片數由 API 依人數上限算好傳進來，之後不再變動，
-- 同一個人整場活動都落在同一個分片。
create function app.open_checkin(p_event uuid, p_shards integer) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.authorized_org();
begin
  if p_shards is null or p_shards not between 1 and 32 then raise exception 'fafa:bad_shards'; end if;
  update public.events set status = 'checkin_open', shard_count = p_shards, checkin_opened_at = now()
    where id = p_event and org_id = v_org and status = 'draft';
  if not found then
    if exists (select 1 from public.events where id = p_event and org_id = v_org) then
      raise exception 'fafa:already_open';
    end if;
    raise exception 'fafa:event_not_found';
  end if;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.open_checkin', jsonb_build_object('shards', p_shards));
end $$;

-- 複製活動（AC-PLT-13）：帶走設定（之後的獎項、題庫、主視覺也在這裡一起複製），不含名單與任何紀錄。
-- 新活動是草稿、還沒開通。
create function app.copy_event(p_event uuid, p_code text, p_name text, p_date date) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v_id uuid;
begin
  insert into public.events (org_id, code, name, event_date, settings, copied_from)
  select e.org_id, p_code, p_name, p_date, e.settings, e.id
    from public.events e where e.id = p_event and e.org_id = v_org
  returning id into v_id;
  if v_id is null then raise exception 'fafa:event_not_found'; end if;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, v_id, app.current_user_id(), 'event.copy', jsonb_build_object('from_event', p_event));
  return v_id;
end $$;

-- 參加者換身分時一併回傳固定的分片數（還沒開放報到時是空的，API 改用目前名單人數估算）。
drop function app.attendee_session(text, integer, text);
create function app.attendee_session(p_event_code text, p_short_id integer, p_sig text)
returns table (event_id uuid, event_name text, attendee_id uuid, attendee_name text, table_label text, roster_size integer, shard_count integer)
language sql stable security definer set search_path = public, extensions, pg_temp as $$
  select e.id, e.name, a.id, a.name, a.table_label,
         (select count(*)::integer from public.attendees x where x.event_id = e.id),
         e.shard_count
  from public.events e
  join public.event_secrets s on s.event_id = e.id
  join public.attendees a on a.event_id = e.id and a.short_id = p_short_id
  where e.code = p_event_code
    and digest(p_sig, 'sha256') = digest(
      substr(translate(encode(hmac(convert_to(a.short_id::text || '.' || a.code_version::text, 'UTF8'),
                                    s.secret, 'sha256'), 'base64'), '+/', '-_'), 1, 12),
      'sha256')
$$;

-- 操作紀錄：API 可以直接寫的動作多一個「修改活動」。
create or replace function app.audit_write(p_action text, p_event uuid, p_detail jsonb) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.authorized_org();
begin
  if v_org is null then raise exception 'fafa:not_member'; end if;
  if p_action not in ('event.create', 'event.update', 'audit.export') then raise exception 'fafa:bad_action'; end if;
  if p_event is not null and not exists (select 1 from public.events e where e.id = p_event and e.org_id = v_org) then
    raise exception 'fafa:event_not_found';
  end if;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), p_action, coalesce(p_detail, '{}'::jsonb));
end $$;

-- 權限：每個函式都明確收回公開執行權，只給應用程式角色需要的那些。
revoke all on function
  app.norm_key(text), app.norm_employee_no(text), app.is_tw_id(text), app.contains_tw_id(text),
  app.enforce_roster_limit(), app.roster_usage(uuid), app.add_attendee(uuid, jsonb, text),
  app.import_start(uuid, text, integer), app.import_draft_event(uuid), app.import_add_rows(uuid, jsonb),
  app.import_match(uuid, jsonb), app.import_preview(uuid, jsonb), app.import_apply(uuid, jsonb, boolean, integer),
  app.import_cancel(uuid), app.import_last(uuid), app.import_undo(uuid, uuid),
  app.import_lock_draft(uuid), app.roster_hash(public.attendees),
  app.open_checkin(uuid, integer), app.copy_event(uuid, text, text, date),
  app.attendee_session(text, integer, text)
  from public, anon, authenticated;
grant execute on function
  app.roster_usage(uuid), app.add_attendee(uuid, jsonb, text),
  app.import_start(uuid, text, integer), app.import_add_rows(uuid, jsonb),
  app.import_preview(uuid, jsonb), app.import_apply(uuid, jsonb, boolean, integer),
  app.import_cancel(uuid), app.import_last(uuid), app.import_undo(uuid, uuid),
  app.open_checkin(uuid, integer), app.copy_event(uuid, text, text, date),
  app.attendee_session(text, integer, text), app.import_draft_event(uuid), app.norm_key(text)
  to fafa_app;
