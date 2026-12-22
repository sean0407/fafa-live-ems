-- 審查修正：security definer 函式的 search_path 加上 pg_temp（放最後），避免暫存物件搶先被解析。
-- 部署保護的候選活動也納入「開始時間在附近」的活動（開始時間可能和活動日對不上）。
alter function app.create_org(text) set search_path = public, pg_temp;
alter function app.event_secret_in_org(uuid) set search_path = public, pg_temp;
alter function app.event_by_code(text) set search_path = public, pg_temp;
alter function app.create_event_secret() set search_path = public, pg_temp;
alter function app.attendee_session(text, integer, text) set search_path = public, extensions, pg_temp;

create or replace function app.deploy_window_events()
returns table (status text, event_date date, starts_at timestamptz)
language sql stable security definer set search_path = public, pg_temp as $$
  select e.status, e.event_date, e.starts_at
  from public.events e
  where e.status = 'live'
     or e.event_date between current_date - 2 and current_date + 2
     or e.starts_at between now() - interval '12 hours' and now() + interval '4 hours'
$$;
revoke all on function app.deploy_window_events() from public, anon, authenticated;
grant execute on function app.deploy_window_events() to fafa_app;
