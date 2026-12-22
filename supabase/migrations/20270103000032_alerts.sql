-- 系統通知：讓每分鐘的排程看得出「錯誤是不是突然變多」與「有沒有活動在進行」。
-- 要不要通知、通知過哪些，記在 AlertBox（Durable Object，apps/api/src/alert-box.ts），不在資料庫：資料庫連不上時也要能通知。
--
-- * error_events 同一種錯誤會一直累加在同一列，算不出「最近 5 分鐘幾筆」。多一張 error_minutes 記每分鐘、每場活動的筆數，
--   由 app.error_count 寫；沒有錯誤就沒有任何寫入。排程自己的錯誤 API 不會算進去（排程失敗另外通知）。
-- * app.error_count 和 app.error_record 是分開的兩句：error_record 整筆交易拿著全域的鎖，錯誤風暴時會排隊；
--   筆數只鎖自己那一列（主鍵衝突就累加），一句只碰一列，不會和別人互等。每小時 500 列的上限也只管 error_events。
-- * app.alert_snapshot 只回筆數與活動代碼：沒有組織與活動名稱，沒有個資。
--
-- 上線順序：先套用這個 migration，再部署 API（新版 API 設了通知網址之後會呼叫 app.alert_snapshot）。
--   舊版 API 配新的資料庫可以照常用：app.error_record 完全沒動。
--
-- 回滾：
--   只是不要通知：拿掉部署設定的 ALERT_WEBHOOK_URL 就停了，資料庫不用動。
--   真的要退資料庫（先確認通知已經停用；這張表只有一天的筆數，不用備份）：
--   1. app.error_events_prune 換回 20261223000021 的版本。
--   2. drop function app.alert_snapshot(), app.error_count(uuid, integer)。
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

-- 這一分鐘多了幾筆錯誤（Worker 用）。p_count 含節流時略過、沒有逐筆寫的。活動不存在就算在「分不出是哪一場」。
create function app.error_count(p_event uuid, p_count integer) returns void
language sql security definer set search_path = public, pg_temp as $$
  insert into public.error_minutes as m (minute, event_id, count)
    values (date_trunc('minute', now()), (select e.id from public.events e where e.id = p_event), least(greatest(p_count, 1), 1000000))
    on conflict (minute, event_id) do update set count = least(m.count::bigint + excluded.count, 2000000000)::integer
$$;
revoke all on function app.error_count(uuid, integer) from public, anon, authenticated;
grant execute on function app.error_count(uuid, integer) to fafa_app;

-- 其餘同 20261223000021：順便清一天前的每分鐘筆數（回傳的還是 error_events 刪了幾列）。
-- 分批刪，一次最多 100,000 列；每小時跑一次，一天清得掉 240 萬列。一天 1,440 分鐘，要同時有一千六百多場活動每分鐘都出錯才會追不上。
create or replace function app.error_events_prune(p_now timestamptz) returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare n integer;
begin
  for i in 1..10 loop
    delete from public.error_minutes where ctid = any (array(
      select ctid from public.error_minutes where minute < p_now - interval '1 day' order by minute limit 10000));
    get diagnostics n = row_count;
    exit when n < 10000;
  end loop;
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
