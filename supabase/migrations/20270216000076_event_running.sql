-- 正式進行中改外觀，大螢幕不會自己換，要按「更新大螢幕」（AC-ONE-09）：舞台讀外觀時要知道這一場開始了沒。
-- 只新增一個函式，不改資料；舊程式配新資料庫照常能用。
-- 退回：先換回舊版程式，再刪掉 app.event_running。

create function app.event_running(p_event uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select e.status in ('checkin_open', 'live') and e.rehearsal_of is null from public.events e where e.id = p_event
$$;
revoke all on function app.event_running(uuid) from public, anon, authenticated;
grant execute on function app.event_running(uuid) to fafa_app;
