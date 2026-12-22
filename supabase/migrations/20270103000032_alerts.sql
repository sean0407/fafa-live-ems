-- 系統通知：讓每分鐘的排程看得出「錯誤是不是突然變多」與「有沒有活動在進行」。
-- 要不要通知、通知過哪些，記在 AlertBox（Durable Object，apps/api/src/alert-box.ts），不在資料庫：資料庫連不上時也要能通知。
--
-- * error_events 同一種錯誤會一直累加在同一列，算不出「最近 5 分鐘幾筆」。多一張 error_minutes 記每分鐘、每場活動的筆數，
--   由 app.error_record 順便寫；沒有錯誤就沒有任何寫入。排程自己的錯誤不算進去（排程失敗另外通知）。
-- * 每小時最多 500 列的上限只管 error_events；滿了之後的錯誤照樣算進筆數，錯誤風暴時才看得出來。
-- * app.alert_snapshot 只回筆數與活動代碼：沒有組織與活動名稱，沒有個資。
--
-- 上線順序：先套用這個 migration，再部署 API（新版 API 設了通知網址之後會呼叫 app.alert_snapshot）。
--   舊版 API 配新的資料庫可以照常用：app.error_record 的參數與回傳都沒變。
--
-- 回滾：
--   只是不要通知：拿掉部署設定的 ALERT_WEBHOOK_URL 就停了，資料庫不用動。
--   真的要退資料庫（先確認通知已經停用；這張表只有一天的筆數，不用備份）：
--   1. app.error_record、app.error_events_prune 換回 20261223000021 的版本。
--   2. drop function app.alert_snapshot()。
--   3. drop table public.error_minutes; delete from public.data_registry where table_name = 'error_minutes'。

create table public.error_minutes (
  minute timestamptz not null,
  event_id uuid,                     -- 不接外鍵：和 error_events 一樣；分不出是哪一場的是 null
  count integer not null default 1 check (count >= 1),
  unique nulls not distinct (minute, event_id)
);

insert into public.data_registry (table_name, has_personal_data, retention, purge) values
  ('error_minutes', false, '1 天（只有每分鐘的錯誤筆數）', 'short');

alter table public.error_minutes enable row level security;
revoke all on public.error_minutes from public, anon, authenticated, fafa_app;

-- 其餘同 20261223000021，多了 error_minutes 那一段
create or replace function app.error_record(p_source text, p_path text, p_name text, p_code text, p_message text, p_event uuid) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_event uuid := case when exists (select 1 from public.events where id = p_event) then p_event end;
  v_path text := left(coalesce(p_path, ''), 200);
  v_name text := left(coalesce(p_name, 'Error'), 60);
  v_code text := left(p_code, 20);
  v_id bigint;
begin
  perform pg_advisory_xact_lock(hashtextextended('error_events', 0));
  if p_source <> 'scheduled' then
    insert into public.error_minutes as m (minute, event_id) values (date_trunc('minute', now()), v_event)
      on conflict (minute, event_id) do update set count = m.count + 1;
  end if;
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

-- 其餘同 20261223000021：順便清一天前的每分鐘筆數（回傳的還是 error_events 刪了幾列）
create or replace function app.error_events_prune(p_now timestamptz) returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare n integer;
begin
  delete from public.error_minutes where minute < p_now - interval '1 day';
  delete from public.error_events where id in (select id from public.error_events where at < p_now - interval '30 days' limit 20000);
  get diagnostics n = row_count;
  return n;
end $$;

-- 排程每分鐘問一次。進行中的活動：今天（台北時間）的、已開放報到到結束；辦過午夜的到隔天早上 6 點前都算。
create function app.alert_snapshot() returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  with live as (
    select e.code from public.events e
    where e.rehearsal_of is null and e.status in ('checkin_open', 'live')
      and e.event_date between ((now() - interval '6 hours') at time zone 'Asia/Taipei')::date and (now() at time zone 'Asia/Taipei')::date
  ), m as (
    select x.minute, x.event_id, x.count from public.error_minutes x where x.minute > now() - interval '60 minutes'
  ), hit as (
    select e.code, sum(m.count) as n from m join public.events e on e.id = m.event_id
    where m.minute > now() - interval '10 minutes' group by e.code
  )
  select jsonb_build_object(
    'live', coalesce((select jsonb_agg(l.code order by l.code) from (select code from live order by code limit 20) l), '[]'::jsonb),
    'liveTotal', (select count(*) from live),
    'last5', (select coalesce(sum(count), 0) from m where minute > now() - interval '5 minutes'),
    'last10', (select coalesce(sum(count), 0) from m where minute > now() - interval '10 minutes'),
    'prev30', (select coalesce(sum(count), 0) from m where minute <= now() - interval '5 minutes' and minute > now() - interval '35 minutes'),
    'hour', (select coalesce(sum(count), 0) from m),
    'events', coalesce((select jsonb_agg(jsonb_build_object('code', h.code, 'n', h.n) order by h.n desc, h.code)
                        from (select code, n from hit order by n desc, code limit 20) h), '[]'::jsonb))
$$;
revoke all on function app.alert_snapshot() from public, anon, authenticated;
grant execute on function app.alert_snapshot() to fafa_app;
