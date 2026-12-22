-- 部署保護（AC-OPS-03）：活動開始時間，以及「現在有沒有活動在進行或即將開始」的查詢。
alter table public.events add column starts_at timestamptz;

-- 只回傳判斷部署需要的欄位，不含名稱或任何個資。跨組織查詢，所以用 security definer。
create or replace function app.deploy_window_events()
returns table (status text, event_date date, starts_at timestamptz)
language sql stable security definer set search_path = public as $$
  select e.status, e.event_date, e.starts_at
  from public.events e
  where e.status = 'live'
     or e.event_date between current_date - 1 and current_date + 1
$$;
revoke all on function app.deploy_window_events() from public;
grant execute on function app.deploy_window_events() to fafa_app;
