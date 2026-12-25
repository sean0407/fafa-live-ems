-- 名單匯入與現場新增：
--
-- * 現場新增：請求帶著 ask 時，名單上已經有同名的人就先列出來（result 是 same_name），什麼都不寫；
--   沒帶 ask（舊版報到站、工作人員選了「另外新增」）照原本的直接新增。同一個編號重送照樣回同一位。
-- * 搜尋結果、同名的清單、離線名單：現場新增的人多帶新增的時間（addedAt；離線名單是 a，epoch 秒），同名時分得出來。
--   離線補傳的用當時記下的時間，不是寫進資料庫的時間。
-- * 重新匯入的預覽：要移除的人裡已經得獎的（揭曉了、沒有作廢）有幾位，並排在名單的最前面。
--
-- 只換函式，沒有改資料表，也沒有新的個資。
--
-- 上線順序：先套用這個 migration，再部署 API 與前端。舊版 API 與前端照常能用（多出來的欄位會被略過）；
-- 新版前端遇到舊版 API 或資料庫時，現場新增就是直接新增。
--
-- 回滾（先回滾前端與 API）：
--   1. app.station_search、app.station_walk_in 換回 20261215000008 的版本；app.station_pack 換回 20261218000016；app.import_preview 換回 20261231000029。
--   2. drop function app.station_row_json(public.attendees), app.walk_in_at(public.attendees)。

-- 現場新增的時間：當時那一筆報到的時間（離線記的也準）；沒有的話用建立的時間。
create function app.walk_in_at(a public.attendees) returns timestamptz
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce((select min(c.occurred_at) from public.checkin_events c
                   where c.attendee_id = a.id and c.method = 'walk_in' and c.kind = 'checkin'), a.created_at)
$$;

-- 報到站清單上的一列：報到了沒；現場新增的再加上新增的時間。
create function app.station_row_json(a public.attendees) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select app.station_attendee_json(a) || jsonb_build_object('checkedInAt', (app.attendee_checkin(a.id)).occurred_at)
    || case when a.source = 'walk_in' then jsonb_build_object('addedAt', app.walk_in_at(a)) else '{}'::jsonb end
$$;

-- 搜尋：和原本相同，每一列改用 station_row_json。
create or replace function app.station_search(p_token text, p_q text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  s public.stations := app.station_auth(p_token);
  v_key text := app.norm_key(left(coalesce(p_q, ''), 50));
  v_like text;
  v jsonb;
begin
  perform app.station_require_open(s.event_id, 'none');
  if v_key = '' then return jsonb_build_object('rows', '[]'::jsonb, 'more', false); end if;
  v_like := '%' || replace(replace(replace(v_key, '\', '\\'), '%', '\%'), '_', '\_') || '%';
  with hit as (
    select app.station_row_json(a) as j,
           row_number() over (order by (app.norm_key(a.employee_no) = v_key) desc, (app.norm_key(a.name) = v_key) desc, a.short_id) as rn
    from public.attendees a
    where a.event_id = s.event_id
      and (app.norm_key(a.name) like v_like or app.norm_key(a.employee_no) like v_like or app.norm_key(a.department) like v_like)
    order by rn
    limit 21
  )
  select jsonb_build_object('rows', coalesce(jsonb_agg(hit.j order by hit.rn) filter (where hit.rn <= 20), '[]'::jsonb), 'more', count(*) > 20)
  into v from hit;
  return v;
end $$;

-- 現場新增：和原本相同，多了同名先問。
create or replace function app.station_walk_in(p_token text, p_id uuid, p_row jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  s public.stations := app.station_auth(p_token);
  prev public.checkin_events;
  v_attendee uuid;
  v_lottery boolean;
  v_key text := app.norm_key(p_row->>'name');
  v jsonb;
begin
  -- 同一場活動的現場新增排隊處理：重送的那一筆要等前一筆寫完才看得到
  perform app.station_require_open(s.event_id, 'update');
  if p_id is null then raise exception 'fafa:bad_checkin_id'; end if;
  select * into prev from public.checkin_events where id = p_id;
  if found then
    -- 重送只認「同一台報到站、同一個名字」：拿別人的編號來，不會換到那個人的個人 QR
    if prev.event_id <> s.event_id or prev.kind <> 'checkin' or prev.method <> 'walk_in' or prev.station_id is distinct from s.id
       or not exists (select 1 from public.attendees a where a.id = prev.attendee_id and a.source = 'walk_in'
                        and app.norm_key(a.name) = v_key) then
      raise exception 'fafa:bad_checkin_id';
    end if;
    v_attendee := prev.attendee_id;
  else
    -- 請求帶著 ask：名單上已經有同名的人就先列出來，什麼都不寫
    if p_row->'ask' = 'true'::jsonb then
      with hit as (
        select app.station_row_json(x.a) as j, x.rn
        from (select a, row_number() over (order by a.short_id) as rn from public.attendees a
              where a.event_id = s.event_id and app.norm_key(a.name) = v_key order by a.short_id limit 21) x
      )
      select jsonb_build_object('result', 'same_name', 'rows', jsonb_agg(hit.j order by hit.rn) filter (where hit.rn <= 20), 'more', count(*) > 20)
        into v from hit having count(*) > 0;
      if v is not null then return v; end if;
    end if;
    select walk_in_lottery into v_lottery from public.events where id = s.event_id;
    v_attendee := app.attendee_insert(s.org_id, s.event_id,
      jsonb_build_object('name', p_row->>'name', 'category', coalesce(nullif(p_row->>'category', ''), 'guest'),
                         'table_label', p_row->>'table_label', 'lottery_eligible', v_lottery),
      'walk_in', null, s.id);
  end if;
  v := app.checkin_record(s.event_id, v_attendee, p_id, 'walk_in', s.id);
  return v || jsonb_build_object(
    'code', (select app.personal_code(a.event_id, a.short_id, a.code_version) from public.attendees a where a.id = v_attendee),
    'eventCode', (select e.code from public.events e where e.id = s.event_id));
end $$;

-- 離線名單：和原本相同，現場新增的人多帶新增的時間。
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
        order by a.short_id)
      from public.attendees a join public.event_secrets k on k.event_id = a.event_id where a.event_id = e.id), '[]'::jsonb),
    'here', app.station_here_json(e.id))
  into v;
  if not exists (select 1 from public.audit_log l where l.event_id = e.id and l.action = 'station.pack' and l.detail->>'station' = s.id::text) then
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (e.org_id, e.id, null, 'station.pack',
              jsonb_build_object('station', s.id, 'link', s.link_id, 'people', jsonb_array_length(v->'roster')));
  end if;
  return v;
end $$;

-- 匯入預覽：和 20261231000029 相同，多了已經得獎的人數。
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

revoke all on function app.walk_in_at(public.attendees), app.station_row_json(public.attendees) from public, anon, authenticated;
