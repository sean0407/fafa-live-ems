-- 官網的風格：平台管理員在平台後台切換，官網每一頁照這個設定輸出。
--
-- * 整個平台只有一列設定；內容、價格都不在這裡，這裡只有「用哪一種外觀」。
-- * 讀：官網（沒有登入的人）經由 app.site_style()。寫：只有平台管理員，每次換都記在 platform_audit。
--
-- 回滾（先回滾前端與 API）：
--   drop function app.platform_site_style_set(text), app.platform_site(), app.site_style();
--   drop table public.site_settings; delete from public.data_registry where table_name = 'site_settings';

create table public.site_settings (
  only_row boolean primary key default true check (only_row),
  style text not null default 'hall' check (style in ('hall', 'box', 'wall')),
  changed_by uuid,
  changed_at timestamptz
);
insert into public.site_settings default values;
insert into public.data_registry (table_name, has_personal_data, retention, purge) values
  ('site_settings', false, '系統設定', 'system');
alter table public.site_settings enable row level security;
revoke all on public.site_settings from public, anon, authenticated, fafa_app;

create function app.site_style() returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select s.style from public.site_settings s
$$;

create function app.platform_site() returns table (style text, changed_at timestamptz)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform app.platform_check();
  return query select s.style, s.changed_at from public.site_settings s;
end $$;

create function app.platform_site_style_set(p_style text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_user uuid := app.platform_check();
  v_old text;
begin
  if p_style is null or p_style not in ('hall', 'box', 'wall') then raise exception 'fafa:bad_site_style'; end if;
  select s.style into v_old from public.site_settings s for update;
  if v_old = p_style then return; end if;
  update public.site_settings set style = p_style, changed_by = v_user, changed_at = now();
  perform app.platform_log('site.style', null, p_style, jsonb_build_object('from', v_old, 'to', p_style));
end $$;

revoke all on function app.site_style(), app.platform_site(), app.platform_site_style_set(text) from public, anon, authenticated;
grant execute on function app.site_style(), app.platform_site(), app.platform_site_style_set(text) to fafa_app;
