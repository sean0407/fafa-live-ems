-- 顧場畫面：一頁看到這場活動的控台、舞台、每個報到站有沒有連著、最近的錯誤。
--
-- * 現場電腦（控台、舞台、報到站）的瀏覽器錯誤寫進 device_errors。只收錯誤種類（例如 TypeError）與自己程式的檔名、行、欄；
--   原始錯誤訊息不收（常把畫面上的姓名帶進去），賓客的手機也不收。同一台、同一種、同一個位置合成一列累加次數；
--   每場最多留 200 列、30 天後由刪除排程清掉；活動刪掉時跟著刪。
-- * 和平台的 error_events 分開：那張表全平台每小時最多 500 列，一台壞掉的現場電腦不能把後端的錯誤擠掉，也不該觸發系統通知。
-- * 看的人是這場活動所屬組織的成員（app.event_watch 自己再確認一次組織）。
--
-- 回滾（先回滾前端與 API）：
--   drop function app.event_watch(uuid), app.live_report(uuid, uuid, uuid, text, text, jsonb), app.station_report(text, jsonb),
--     app.station_device(text, text), app.station_logout(text), app.device_errors_add(uuid, text, text, jsonb), app.device_errors_prune(timestamptz);
--   retention_run_now 換回 20261223000021 的版本；drop table public.device_errors; alter table public.stations drop column device_key;
--   delete from public.data_registry where table_name = 'device_errors';

create table public.device_errors (
  id bigint generated always as identity primary key,
  org_id uuid not null,
  event_id uuid not null,
  kind text not null check (kind in ('console', 'stage', 'station')),
  -- 控台與舞台：裝置編號雜湊的前 8 碼；配對的舞台：配對編號；報到站：報到站編號
  device text not null check (device ~ '^[0-9a-f-]{8,36}$'),
  name text not null check (name ~ '^[A-Za-z][A-Za-z0-9_]{0,59}$'),
  place text not null check (place = '' or place ~ '^[A-Za-z0-9_.-]{1,60}\.js:[0-9]{1,7}:[0-9]{1,7}$'),
  count integer not null default 1 check (count >= 1),
  first_at timestamptz not null default now(),
  last_at timestamptz not null default now(),
  foreign key (event_id, org_id) references public.events(id, org_id) on delete cascade,
  unique (event_id, kind, device, name, place)
);
create index device_errors_last_idx on public.device_errors(last_at);
insert into public.data_registry (table_name, has_personal_data, retention, purge) values
  ('device_errors', false, '30 天（只有錯誤種類與程式位置）', 'short');
alter table public.device_errors enable row level security;
revoke all on public.device_errors from public, anon, authenticated, fafa_app;

-- 寫進去（只給下面兩個函式呼叫，身分由它們確認）。形狀不對的那一筆略過，不影響其他筆。
create function app.device_errors_add(p_event uuid, p_kind text, p_device text, p_errors jsonb) returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid;
  x jsonb;
  v_name text;
  v_place text;
  v_n integer;
  n integer := 0;
begin
  select e.org_id into v_org from public.events e where e.id = p_event;
  if v_org is null or jsonb_typeof(p_errors) is distinct from 'array' then return 0; end if;
  -- 同一場排隊寫：兩台同時寫時，各自清舊資料會漏算對方的，上限就守不住
  perform pg_advisory_xact_lock(hashtextextended('device_errors:' || p_event::text, 0));
  for x in select t.v from jsonb_array_elements(p_errors) with ordinality t(v, i) order by t.i limit 20 loop
    v_name := x->>'name';
    v_place := coalesce(x->>'place', '');
    continue when v_name is null or v_name !~ '^[A-Za-z][A-Za-z0-9_]{0,59}$';
    continue when v_place <> '' and v_place !~ '^[A-Za-z0-9_.-]{1,60}\.js:[0-9]{1,7}:[0-9]{1,7}$';
    v_n := case when x->>'n' ~ '^[0-9]{1,4}$' then greatest(1, (x->>'n')::integer) else 1 end;
    insert into public.device_errors as d (org_id, event_id, kind, device, name, place, count)
      values (v_org, p_event, p_kind, p_device, v_name, v_place, v_n)
      on conflict (event_id, kind, device, name, place) do update
        set count = least(d.count::bigint + excluded.count, 1000000)::integer, last_at = now();
    n := n + 1;
  end loop;
  -- 只留這場最近的 200 種
  delete from public.device_errors where id in (
    select d.id from public.device_errors d where d.event_id = p_event order by d.last_at desc, d.id desc offset 200);
  return n;
end $$;

-- 控台、舞台回報（API 先驗過連線憑證）：成員或配對現在還有效才收。
create function app.live_report(p_event uuid, p_user uuid, p_pairing uuid, p_kind text, p_device text, p_errors jsonb) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_kind not in ('console', 'stage') then return false; end if;
  if p_pairing is not null then
    if p_kind <> 'stage' or not exists (select 1 from app.stage_pairs_valid(p_event, array[p_pairing])) then return false; end if;
    perform app.device_errors_add(p_event, 'stage', p_pairing::text, p_errors);
    return true;
  end if;
  if p_user is null or not exists (select 1 from app.event_members(p_event, array[p_user])) then return false; end if;
  if p_device is null or p_device !~ '^[0-9a-f]{8}$' then return false; end if;
  perform app.device_errors_add(p_event, p_kind, p_device, p_errors);
  return true;
end $$;

-- 報到站回報：憑證與連結都要還有效。不用 station_auth：它會更新「最後一次回應」，畫面壞掉、只剩錯誤送得出來的那台就會一直像是連著。
create function app.station_report(p_token text, p_errors jsonb) returns boolean
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare s public.stations;
begin
  if p_token is null or length(p_token) > 64 then return false; end if;
  select st.* into s from public.stations st join public.staff_links l on l.id = st.link_id
    where st.token_hash = digest(p_token, 'sha256') and l.revoked_at is null and st.expires_at > now();
  if not found then return false; end if;
  perform app.device_errors_add(s.event_id, 'station', s.id::text, p_errors);
  return true;
end $$;

-- 報到站是哪一個瀏覽器（裝置編號雜湊的前 16 碼）：重新登入會多一筆 stations，靠它認出是同一台。舊的紀錄是空的，當成不同台。
alter table public.stations add column device_key text check (device_key ~ '^[0-9a-f]{16}$');
create function app.station_device(p_token text, p_key text) returns void
language sql security definer set search_path = public, extensions, pg_temp as $$
  update public.stations set device_key = p_key where token_hash = digest(p_token, 'sha256') and p_key ~ '^[0-9a-f]{16}$'
$$;

-- 報到站登出：憑證馬上失效（借來的手機），顧場畫面也不會把它當成故障。
create function app.station_logout(p_token text) returns void
language sql security definer set search_path = public, extensions, pg_temp as $$
  update public.stations set expires_at = now() where token_hash = digest(p_token, 'sha256') and expires_at > now()
$$;

create function app.device_errors_prune(p_now timestamptz) returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare n integer;
begin
  delete from public.device_errors where id in (select id from public.device_errors where last_at < p_now - interval '30 days' limit 20000);
  get diagnostics n = row_count;
  return n;
end $$;

create or replace function app.retention_run_now() returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v jsonb; n integer; d integer;
begin
  v := app.retention_run(now());
  begin
    n := app.error_events_prune(now());
  exception when others then
    n := -1;
  end;
  begin
    d := app.device_errors_prune(now());
  exception when others then
    d := -1;
  end;
  return v || jsonb_build_object('errors', n, 'deviceErrors', d);
end $$;

-- 顧場畫面要的資料庫那一半（控台與舞台現在連著沒有，由房間物件回答）。不含賓客的任何資料。
-- 報到站：憑證過期（24 小時）或連結停用的不列。
create function app.event_watch(p_event uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'status', e.status,
    'offline', app.offline_json(e),
    'holder', left(e.control_device_hash, 8),
    'members', coalesce((select jsonb_agg(jsonb_build_object('id', m.user_id, 'email', m.email)) from app.org_member_list() m), '[]'::jsonb),
    'stations', coalesce((
      select jsonb_agg(jsonb_build_object('id', s.id, 'device', s.device_key, 'label', l.label, 'name', s.name, 'createdAt', s.created_at, 'seenAt', s.last_seen_at) order by l.created_at, s.created_at)
      from public.stations s join public.staff_links l on l.id = s.link_id
      where s.event_id = e.id and l.revoked_at is null and s.expires_at > now()), '[]'::jsonb),
    'stages', coalesce((
      select jsonb_agg(jsonb_build_object('id', p.id, 'pairedAt', p.paired_at, 'seenAt', p.last_seen_at) order by p.paired_at, p.id)
      from public.stage_pairings p where p.event_id = e.id and p.paired_at is not null and p.revoked_at is null), '[]'::jsonb),
    'errors', coalesce((
      select jsonb_agg(jsonb_build_object('kind', d.kind, 'device', d.device, 'name', d.name, 'place', d.place, 'count', d.count, 'at', d.last_at) order by d.last_at desc, d.id desc)
      from public.device_errors d where d.event_id = e.id and d.last_at > now() - interval '24 hours'), '[]'::jsonb),
    'server', coalesce((
      select jsonb_agg(jsonb_build_object('path', x.path, 'name', x.name, 'code', x.code, 'message', x.message, 'count', x.count, 'at', x.at) order by x.at desc, x.id desc)
      from (select * from public.error_events v where v.event_id = e.id and v.at > now() - interval '24 hours' order by v.at desc, v.id desc limit 20) x), '[]'::jsonb))
  from public.events e where e.id = p_event and e.org_id = app.authorized_org()
$$;

revoke all on function app.device_errors_add(uuid, text, text, jsonb), app.live_report(uuid, uuid, uuid, text, text, jsonb),
  app.station_report(text, jsonb), app.station_device(text, text), app.station_logout(text), app.device_errors_prune(timestamptz), app.event_watch(uuid) from public, anon, authenticated;
grant execute on function app.live_report(uuid, uuid, uuid, text, text, jsonb), app.station_report(text, jsonb), app.station_device(text, text), app.station_logout(text), app.event_watch(uuid) to fafa_app;
