-- 座位圖：每一桌在會場的哪裡，手機亮起自己那一桌（AC-SEA-01～04、12）
--
-- * events.seats：桌名與位置，沒有任何人的資料；規則在 packages/core/src/seats.ts。null 是還沒排，賓客看到的和以前一樣。
-- * 主辦把它設成「給賓客看」（on）之前，手機讀不到。桌名可能是主辦自己取的，所以只給有個人碼的賓客，不放進公開的外觀資料。
-- * 彩排分身直接用正式活動那一份，彩排裡不能改。複製成新的活動不帶過去（場地和名單都會換）。
-- * 清除個資時一起清掉（桌名可能寫著姓氏）。
--
-- 上線順序：先套用這個 migration，再部署 API。舊版 API 配新的資料庫照常能用。
-- 退回：先退回舊版 API，再執行
--   drop trigger event_seats_purged on public.events; drop function app.drop_purged_seats();
--   drop function app.seats_get(uuid), app.seats_put(uuid, jsonb, jsonb), app.seats_shown(uuid); alter table public.events drop column seats。

do $$ begin perform set_config('lock_timeout', '15s', true); end $$;
alter table public.events add column seats jsonb check (seats is null or (jsonb_typeof(seats) = 'object' and octet_length(seats::text) <= 40000));

-- 後台：現在的圖，與名單上的桌次（寫法與人數，沒填的是空字串）
create function app.seats_get(p_event uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v jsonb;
begin
  select jsonb_build_object(
      'map', s.seats,
      'locked', e.rehearsal_of is not null,
      'labels', coalesce((select jsonb_agg(jsonb_build_object('t', x.t, 'n', x.n) order by x.t)
        from (select coalesce(btrim(a.table_label), '') as t, count(*) as n from public.attendees a where a.event_id = e.id group by 1) x), '[]'::jsonb))
    into v from public.events e join public.events s on s.id = coalesce(e.rehearsal_of, e.id)
    where e.id = p_event and e.org_id = app.authorized_org();
  if v is null then raise exception 'fafa:event_not_found'; end if;
  return v;
end $$;

-- 整份存；p_map 是 null 就是拿掉。p_was 是看到的那一份，和現在的不一樣就不存
create function app.seats_put(p_event uuid, p_map jsonb, p_was jsonb) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.lock_open_event(p_event);
  v_map jsonb := nullif(p_map, 'null'::jsonb);
  e public.events;
begin
  select * into e from public.events where id = p_event;
  if e.rehearsal_of is not null then raise exception 'fafa:seats_in_rehearsal'; end if;
  -- 同一份再送一次：上次其實存好了
  if e.seats is not distinct from v_map then return; end if;
  if e.seats is distinct from nullif(p_was, 'null'::jsonb) then raise exception 'fafa:seats_changed'; end if;
  update public.events set seats = v_map where id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.seats', case when v_map is null then jsonb_build_object('removed', true)
      else jsonb_build_object('tables', jsonb_array_length(v_map->'tables'), 'on', coalesce((v_map->>'on')::boolean, false)) end);
end $$;

-- 給賓客看的那一份；還沒設成給賓客看就是 null。叫的人先確認過個人碼
create function app.seats_shown(p_event uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select s.seats - 'on' from public.events e join public.events s on s.id = coalesce(e.rehearsal_of, e.id)
    where e.id = p_event and s.seats->'on' = 'true'::jsonb
$$;

create function app.drop_purged_seats() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  new.seats := null;
  return new;
end $$;
create trigger event_seats_purged before update of purged_at on public.events
  for each row when (old.purged_at is null and new.purged_at is not null) execute function app.drop_purged_seats();

revoke all on function app.seats_get(uuid), app.seats_put(uuid, jsonb, jsonb), app.seats_shown(uuid), app.drop_purged_seats() from public, anon, authenticated;
grant execute on function app.seats_get(uuid), app.seats_put(uuid, jsonb, jsonb), app.seats_shown(uuid) to fafa_app;
