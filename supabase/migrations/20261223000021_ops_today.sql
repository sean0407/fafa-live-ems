-- T23：平台的「今日活動」與錯誤紀錄（AC-OPS-04）。
--
-- * 沒被處理的錯誤寫進 error_events（不靠查日誌）。只存來源、路由樣板或固定名稱、錯誤種類與代碼、
--   由代碼決定的固定說明（原始錯誤訊息不存，見 apps/api/src/errors.ts）——不存個資。
--   同一小時同一種錯誤合併成一列、累加次數；每小時最多 500 列；30 天後由刪除排程清掉。
-- * 平台管理員看今天（台北時間）的活動與已開放報到、進行中的活動：狀態、近 24 小時的錯誤數。
--   連線人數由 Worker 向各場的房間物件問（不存資料庫）。
--
-- 回滾（都還沒有正式資料時）：刪掉 platform_today、platform_errors、error_record、error_events_prune 函式與
-- error_events 表、data_registry 那一列；retention_run_now 換回 20261222000020 的版本。

create table public.error_events (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  event_id uuid,                     -- 不接外鍵：活動刪掉了紀錄還在（30 天後清）
  source text not null check (source in ('api', 'room', 'scheduled')),
  path text not null check (length(path) <= 200),
  name text not null check (length(name) <= 60),
  code text check (length(code) <= 20),
  message text not null check (length(message) <= 200),
  count integer not null default 1 check (count >= 1)
);
create index error_events_at_idx on public.error_events(at desc);
create index error_events_event_idx on public.error_events(event_id, at desc) where event_id is not null;

insert into public.data_registry (table_name, has_personal_data, retention, purge) values
  ('error_events', false, '30 天（只有錯誤種類與去掉資料內容的訊息）', 'short');

alter table public.error_events enable row level security;
revoke all on public.error_events from fafa_app;

-- 寫一筆錯誤（Worker 用）。同一小時同一種錯誤（來源、路徑、種類、代碼、活動）累加到同一列；
-- 新的一列每小時最多 500 列，滿了回 false。同時寫入的排隊算，不會一起超過。
create function app.error_record(p_source text, p_path text, p_name text, p_code text, p_message text, p_event uuid) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_event uuid := case when exists (select 1 from public.events where id = p_event) then p_event end;
  v_path text := left(coalesce(p_path, ''), 200);
  v_name text := left(coalesce(p_name, 'Error'), 60);
  v_code text := left(p_code, 20);
  v_id bigint;
begin
  perform pg_advisory_xact_lock(hashtextextended('error_events', 0));
  select id into v_id from public.error_events
   where at > now() - interval '1 hour' and source = p_source and path = v_path and name = v_name
     and code is not distinct from v_code and event_id is not distinct from v_event
   order by at desc limit 1;
  if v_id is not null then
    update public.error_events set count = count + 1, at = now() where id = v_id;
    return true;
  end if;
  if (select count(*) from public.error_events where at > now() - interval '1 hour') >= 500 then return false; end if;
  insert into public.error_events (source, path, name, code, message, event_id)
    values (p_source, v_path, v_name, v_code, left(coalesce(p_message, ''), 200), v_event);
  return true;
end $$;

create function app.error_events_prune(p_now timestamptz) returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare n integer;
begin
  delete from public.error_events where id in (select id from public.error_events where at < p_now - interval '30 days' limit 20000);
  get diagnostics n = row_count;
  return n;
end $$;

-- 排程：刪除到期資料之外，順便清 30 天前的錯誤紀錄。清錯誤紀錄失敗不影響個資刪除（各自的子交易）。
create or replace function app.retention_run_now() returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v jsonb; n integer;
begin
  v := app.retention_run(now());
  begin
    n := app.error_events_prune(now());
  exception when others then
    n := -1;
  end;
  return v || jsonb_build_object('errors', n);
end $$;

-- 今日活動：今天（台北時間）的、已開放報到的、進行中的。不含個資。
create function app.platform_today() returns table (
  id uuid, org_name text, name text, event_date date, starts_at timestamptz, status text, trial boolean,
  shard_count integer, errors_24h integer, last_error_at timestamptz, total integer)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform app.platform_check();
  return query
    select e.id, o.name, e.name, e.event_date, e.starts_at, e.status, e.activated_at is null, coalesce(e.shard_count, 0),
           (select coalesce(sum(x.count), 0)::integer from public.error_events x where x.event_id = e.id and x.at > now() - interval '24 hours'),
           (select max(x.at) from public.error_events x where x.event_id = e.id and x.at > now() - interval '24 hours'),
           (count(*) over ())::integer
    from public.events e join public.orgs o on o.id = e.org_id
    where e.rehearsal_of is null
      and (e.status in ('checkin_open', 'live') or e.event_date = (now() at time zone 'Asia/Taipei')::date)
    -- 進行中、開放報到的排前面：場次多時先少列的是今天還沒開始的
    order by (e.status = 'live') desc, (e.status = 'checkin_open') desc, e.starts_at nulls last, e.name, e.id
    limit 200;
end $$;

-- 最近的錯誤（全平台）
create function app.platform_errors(p_limit integer) returns table (
  at timestamptz, source text, path text, name text, code text, message text, count integer, event_id uuid, event_name text)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform app.platform_check();
  return query
    select x.at, x.source, x.path, x.name, x.code, x.message, x.count, x.event_id, e.name
    from public.error_events x left join public.events e on e.id = x.event_id
    order by x.at desc limit least(greatest(p_limit, 1), 200);
end $$;

revoke all on function app.error_record(text, text, text, text, text, uuid), app.error_events_prune(timestamptz),
  app.platform_today(), app.platform_errors(integer) from public, anon, authenticated;
grant execute on function app.error_record(text, text, text, text, text, uuid), app.platform_today(), app.platform_errors(integer) to fafa_app;
