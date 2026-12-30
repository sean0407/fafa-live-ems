-- 名單多三個選填欄：座位號、暱稱、上大螢幕（AC-SEA-05、08、11）
--
-- * seat_no：同一桌的第幾個位子，手機與報到站顯示。沒填就只指到桌。
-- * nickname：大螢幕歡迎時用的稱呼。stage_ok 是 false 的人不上大螢幕歡迎。
-- * 都是名單的一部分：匯入、復原、彩排分身都帶著；到期清除個資時跟著名單一起刪。
-- * roster_hash 只有真的填了新欄位才算進去：上線前匯入的名單照樣可以復原。
--
-- 上線順序：先套用這個 migration，再部署 API。舊版 API 配新的資料庫照常能用（新欄位都是空的）。
-- 退回：先退回舊版 API，再把下面的函式換回原本的版本（attendee_insert、station_attendee_json、station_state：20261215000008／9；import_add_rows、import_apply、import_undo、rehearsal_start：20261231000029；
--   import_preview、station_pack：20270116000045；roster_hash：20261215000006），drop function app.attendee_seat(uuid)，
--   alter table public.attendees drop column seat_no, drop column nickname, drop column stage_ok; public.import_rows 也一樣。

do $$ begin perform set_config('lock_timeout', '15s', true); end $$;
alter table public.attendees
  add column seat_no text, add column nickname text, add column stage_ok boolean not null default true,
  add constraint attendees_seat_check check (coalesce(length(seat_no), 0) <= 10 and coalesce(length(nickname), 0) <= 20
    and not app.contains_tw_id(concat_ws(' | ', seat_no, nickname)));
alter table public.import_rows
  add column seat_no text, add column nickname text, add column stage_ok boolean not null default true,
  add constraint import_rows_seat_check check (coalesce(length(seat_no), 0) <= 10 and coalesce(length(nickname), 0) <= 20
    and not app.contains_tw_id(concat_ws(' | ', seat_no, nickname)));

-- 手機換身分時拿自己的座位號
create function app.attendee_seat(p_attendee uuid) returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select a.seat_no from public.attendees a where a.id = p_attendee
$$;
revoke all on function app.attendee_seat(uuid) from public, anon, authenticated;
grant execute on function app.attendee_seat(uuid) to fafa_app;

create or replace function app.roster_hash(a public.attendees) returns text
language sql immutable set search_path = pg_catalog as $$
  select md5((jsonb_build_array(a.employee_no, a.name, a.department, a.table_label, a.category, a.lottery_eligible,
                               a.hire_date, a.diet, a.tags, a.note)
             || case when a.seat_no is null and a.nickname is null and a.stage_ok then '[]'::jsonb else jsonb_build_array(a.seat_no, a.nickname, a.stage_ok) end)::text)
$$;

create or replace function app.attendee_insert(p_org uuid, p_event uuid, p_row jsonb, p_source text, p_actor uuid, p_station uuid) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_short integer;
  v_id uuid;
begin
  if p_source not in ('manual', 'walk_in') then raise exception 'fafa:bad_source'; end if;
  update public.events set short_id_seq = short_id_seq + 1, roster_version = roster_version + 1
    where id = p_event and org_id = p_org and status not in ('ended', 'readonly')
    returning short_id_seq into v_short;
  if not found then
    if exists (select 1 from public.events where id = p_event and org_id = p_org) then
      raise exception 'fafa:event_closed';
    end if;
    raise exception 'fafa:event_not_found';
  end if;
  insert into public.attendees (org_id, event_id, short_id, employee_no, name, department, table_label, category,
                                lottery_eligible, hire_date, diet, tags, note, source, seat_no, nickname, stage_ok)
  values (p_org, p_event, v_short, app.norm_employee_no(p_row->>'employee_no'), btrim(p_row->>'name'),
          nullif(btrim(p_row->>'department'), ''), nullif(btrim(p_row->>'table_label'), ''),
          coalesce(nullif(p_row->>'category', ''), case when p_source = 'walk_in' then 'guest' else 'employee' end),
          coalesce((p_row->>'lottery_eligible')::boolean, p_source <> 'walk_in'), -- 現場新增預設不參加抽獎（P4）
          (p_row->>'hire_date')::date, nullif(btrim(p_row->>'diet'), ''),
          coalesce((select array_agg(t) from jsonb_array_elements_text(case when jsonb_typeof(p_row->'tags') = 'array' then p_row->'tags' else '[]'::jsonb end) t), '{}'),
          nullif(btrim(p_row->>'note'), ''), p_source,
          nullif(btrim(p_row->>'seat_no'), ''), nullif(btrim(p_row->>'nickname'), ''), coalesce((p_row->>'stage_ok')::boolean, true))
  returning id into v_id;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (p_org, p_event, p_actor, 'attendee.add',
            jsonb_build_object('source', p_source) || case when p_station is null then '{}'::jsonb else jsonb_build_object('station', p_station) end);
  return v_id;
end $$;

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
                                  lottery_eligible, hire_date, diet, tags, note, verify_hash, verify_clear, seat_no, nickname, stage_ok)
  select p_batch, v_org, r.row_no, app.norm_employee_no(r.employee_no), btrim(r.name),
         nullif(btrim(r.department), ''), nullif(btrim(r.table_label), ''), coalesce(nullif(r.category, ''), 'employee'),
         coalesce(r.lottery_eligible, true), r.hire_date, nullif(btrim(r.diet), ''), coalesce(r.tags, '{}'), nullif(btrim(r.note), ''),
         -- 明碼只到這裡：寫進暫存表的是雜湊
         case when app.norm_employee_no(r.verify_code) <> '清除' then app.verify_hash(v_secret, app.norm_employee_no(r.verify_code)) end,
         coalesce(app.norm_employee_no(r.verify_code) = '清除', false),
         nullif(btrim(r.seat_no), ''), nullif(btrim(r.nickname), ''), coalesce(r.stage_ok, true)
  from jsonb_to_recordset(p_rows) as r(row_no integer, employee_no text, name text, department text, table_label text,
                                       category text, lottery_eligible boolean, hire_date date, diet text, tags text[], note text,
                                       verify_code text, seat_no text, nickname text, stage_ok boolean)
  on conflict (batch_id, row_no) do update set
    employee_no = excluded.employee_no, name = excluded.name, department = excluded.department,
    table_label = excluded.table_label, category = excluded.category, lottery_eligible = excluded.lottery_eligible,
    hire_date = excluded.hire_date, diet = excluded.diet, tags = excluded.tags, note = excluded.note,
    verify_hash = excluded.verify_hash, verify_clear = excluded.verify_clear,
    seat_no = excluded.seat_no, nickname = excluded.nickname, stage_ok = excluded.stage_ok;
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
           ((e.employee_no, e.name, e.department, e.table_label, e.category, e.lottery_eligible, e.hire_date, e.diet, e.tags, e.note, e.seat_no, e.nickname, e.stage_ok)
             is distinct from
           (s.employee_no, s.name, s.department, s.table_label, s.category, s.lottery_eligible, s.hire_date, s.diet, s.tags, s.note, s.seat_no, s.nickname, s.stage_ok)
             or (s.verify_clear and c.code_hash is not null)
             or (s.verify_hash is not null and s.verify_hash is distinct from c.code_hash)) as changed
    from m join s on s.row_no = m.row_no left join e on e.id = m.attendee_id left join codes c on c.attendee_id = m.attendee_id
  ),
  gone as (select e.* from e where not exists (select 1 from m where m.attendee_id = e.id)),
  -- 已經揭曉、沒有作廢的得獎者。還沒揭曉的一律不算：從預覽看不出有沒有抽過、抽到誰。
  -- 名單重新匯入過的，和手機、報到站找獎項一樣：原本那一筆已經不在，員工編號與姓名都相同就是同一位
  won as materialized (
    select distinct w.attendee_id, case when x.id is null then app.norm_employee_no(w.employee_no) end as emp, app.norm_key(w.name) as k
    from public.winners w left join public.attendees x on x.id = w.attendee_id
    where w.event_id = v_event and app.draw_is_revealed(w.draw_id) and not app.draw_cancelled(w.draw_id) and not app.winner_voided(w.id)
  ),
  going as materialized (
    select gone.id, gone.name, gone.short_id, app.norm_employee_no(gone.employee_no) as emp, app.norm_key(gone.name) as k from gone where gone.source = 'import'
  ),
  leaving as (
    select g.name, g.short_id, exists (select 1 from won where won.attendee_id = g.id) or exists (select 1 from won where won.emp = g.emp and won.k = g.k) as has_prize
    from going g
  ),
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
    -- 得獎的排最前面：畫面照 removableWinners 的人數標在前幾位後面
    'removableSample', coalesce((select jsonb_agg(x.name order by x.has_prize desc, x.short_id)
                                 from (select * from leaving order by has_prize desc, short_id limit 30) x), '[]'::jsonb),
    'removableWinners', (select count(*) from leaving where has_prize),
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
      and ((att.employee_no, att.name, att.department, att.table_label, att.category, att.lottery_eligible, att.hire_date, att.diet, att.tags, att.note, att.seat_no, att.nickname, att.stage_ok)
            is distinct from
          (s.employee_no, s.name, s.department, s.table_label, s.category, s.lottery_eligible, s.hire_date, s.diet, s.tags, s.note, s.seat_no, s.nickname, s.stage_ok)
           or (s.verify_clear and vc.code_hash is not null)
           or (s.verify_hash is not null and s.verify_hash is distinct from vc.code_hash));
  with upd as (
    update public.attendees a
    set employee_no = s.employee_no, name = s.name, department = s.department, table_label = s.table_label,
        category = s.category, lottery_eligible = s.lottery_eligible, hire_date = s.hire_date, diet = s.diet,
        tags = s.tags, note = s.note, seat_no = s.seat_no, nickname = s.nickname, stage_ok = s.stage_ok, updated_at = now()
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
                                lottery_eligible, hire_date, diet, tags, note, source, import_batch_id, seat_no, nickname, stage_ok)
  select v_org, v_event, v_base + row_number() over (order by s.row_no), s.employee_no, s.name, s.department, s.table_label,
         s.category, s.lottery_eligible, s.hire_date, s.diet, s.tags, s.note, 'import', p_batch, s.seat_no, s.nickname, s.stage_ok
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
        tags = coalesce(b.tags, '{}'), note = b.note,
        seat_no = b.seat_no, nickname = b.nickname, stage_ok = coalesce(b.stage_ok, true), updated_at = now()
    from jsonb_to_recordset(v_before->'updated') as b(id uuid, employee_no text, name text, department text, table_label text, category text,
                                           lottery_eligible boolean, hire_date date, diet text, tags text[], note text, seat_no text, nickname text, stage_ok boolean)
    where a.id = b.id and a.event_id = p_event
    returning 1
  ) select count(*) into v_reverted from upd;

  with back as (
    insert into public.attendees (id, org_id, event_id, short_id, employee_no, name, department, table_label, category,
                                  lottery_eligible, hire_date, diet, tags, note, code_version, source, import_batch_id, created_at, seat_no, nickname, stage_ok)
    select b.id, v_org, p_event, b.short_id, b.employee_no, b.name, b.department, b.table_label, b.category,
           b.lottery_eligible, b.hire_date, b.diet, coalesce(b.tags, '{}'), b.note, b.code_version, b.source, b.import_batch_id, b.created_at,
           b.seat_no, b.nickname, coalesce(b.stage_ok, true)
    from jsonb_to_recordset(v_before->'removed') as b(id uuid, short_id integer, employee_no text, name text, department text, table_label text,
                                           category text, lottery_eligible boolean, hire_date date, diet text, tags text[], note text,
                                           code_version integer, source text, import_batch_id uuid, created_at timestamptz, seat_no text, nickname text, stage_ok boolean)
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
                                lottery_eligible, hire_date, diet, tags, note, seat_no, nickname, stage_ok)
    select a.org_id, v_id, a.short_id, a.employee_no, a.name, a.department, a.table_label, a.category, a.source,
           a.lottery_eligible, a.hire_date, a.diet, a.tags, a.note, a.seat_no, a.nickname, a.stage_ok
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

create or replace function app.station_attendee_json(a public.attendees) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object('id', a.id, 'eventId', a.event_id, 'name', a.name, 'employeeNo', a.employee_no, 'department', a.department,
                            'table', a.table_label, 'seat', a.seat_no, 'diet', a.diet, 'note', a.note, 'category', a.category, 'source', a.source)
$$;

create or replace function app.station_pack(p_token text) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  s public.stations := app.station_auth(p_token);
  e public.events;
  v jsonb;
begin
  select * into e from public.events where id = s.event_id;
  if e.status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  if (now() at time zone 'utc') > (e.event_date + 3)::timestamp then raise exception 'fafa:pack_expired'; end if;
  select jsonb_build_object(
    'v', 1,
    'at', now(),
    'event', jsonb_build_object('id', e.id, 'code', e.code, 'name', e.name, 'date', to_char(e.event_date, 'YYYY-MM-DD'),
                                'status', e.status, 'opensAt', e.checkin_opens_at, 'rosterVersion', e.roster_version, 'codeFloor', e.code_floor),
    'station', jsonb_build_object('id', s.id, 'label', app.station_label(s.id)),
    'look', app.look_json(e.id),
    'syncKey', app.sync_key(e.id),
    'roster', coalesce((select jsonb_agg(jsonb_build_object(
        'i', a.id, 's', a.short_id, 'n', a.name, 'e', a.employee_no, 'd', a.department, 't', a.table_label, 'f', a.diet,
        'h', translate(substr(encode(digest(e.id::text || ':' || a.short_id::text || ':' || app.personal_sig(k.secret, a.short_id, a.code_version), 'sha256'), 'base64'), 1, 22), '+/', '-_'))
        || case when a.source = 'walk_in' then jsonb_build_object('a', floor(extract(epoch from app.walk_in_at(a)))::bigint) else '{}'::jsonb end
        || case when a.seat_no is not null then jsonb_build_object('q', a.seat_no) else '{}'::jsonb end
        order by a.short_id)
      from public.attendees a join public.event_secrets k on k.event_id = a.event_id where a.event_id = e.id), '[]'::jsonb),
    'here', app.station_here_json(e.id),
    'seats', app.seats_shown(e.id))
  into v;
  if not exists (select 1 from public.audit_log l where l.event_id = e.id and l.action = 'station.pack' and l.detail->>'station' = s.id::text) then
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (e.org_id, e.id, null, 'station.pack',
              jsonb_build_object('station', s.id, 'link', s.link_id, 'people', jsonb_array_length(v->'roster')));
  end if;
  return v;
end $$;

create or replace function app.station_state(p_token text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  s public.stations := app.station_auth(p_token);
  v jsonb;
begin
  select jsonb_build_object(
    'station', jsonb_build_object('id', s.id, 'name', s.name, 'label', app.station_label(s.id)),
    'event', jsonb_build_object('id', e.id, 'code', e.code, 'name', e.name, 'status', e.status, 'opensAt', e.checkin_opens_at),
    'counts', app.checkin_counts(e.id),
    'look', app.look_json(e.id),
    'seats', app.seats_shown(e.id))
  into v from public.events e where e.id = s.event_id;
  return v;
end $$;
