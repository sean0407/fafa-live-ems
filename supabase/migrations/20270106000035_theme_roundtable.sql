-- 新主題「圓桌」（roundtable），新活動預設用它。既有活動維持原本的主題，不改資料。
--
-- 回滾（先回滾前端與 API，再回滾資料庫；舊版 API 看到 roundtable 會當成它自己的預設主題，不會壞）：
--   update public.events set theme = 'ticket' where theme = 'roundtable';
--   alter table public.events alter column theme set default 'ticket';
--   alter table public.events drop constraint events_theme_check;
--   alter table public.events add constraint events_theme_check check (theme in ('newspaper', 'broadcast', 'ticket'));
--   app.set_event_theme 換回 20261224000022 的版本。

alter table public.events drop constraint events_theme_check;
alter table public.events add constraint events_theme_check check (theme in ('roundtable', 'newspaper', 'broadcast', 'ticket'));
alter table public.events alter column theme set default 'roundtable';

-- 其餘同 20261224000022，只多收一個值。
create or replace function app.set_event_theme(p_event uuid, p_theme text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.lock_open_event(p_event);
begin
  if p_theme is null or p_theme not in ('roundtable', 'newspaper', 'broadcast', 'ticket') then raise exception 'fafa:bad_theme'; end if;
  update public.events set theme = p_theme where id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.branding', jsonb_build_object('item', 'theme', 'theme', p_theme));
end $$;
revoke all on function app.set_event_theme(uuid, text) from public, anon, authenticated;
grant execute on function app.set_event_theme(uuid, text) to fafa_app;
