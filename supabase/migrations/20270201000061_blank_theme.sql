-- 空白主題（AC-CUS-09、10）與 4K 圖片（AC-CUS-17）。
--
-- * 主題多一種 blank：沒有圖案與背景動畫，主辦放自己的背景圖。
-- * 空白主題的每個畫面可以單獨換背景：event_assets 多 bg_standby 等 7 種，走原本的上傳與移除函式。
--   移除共用背景（bg）只帶走手機用的小圖，單獨換的留著。複製活動、開始彩排本來就會帶走座位圖以外的每一種。
-- * 背景圖與全螢幕圖片的上限由 600 KB 改成 1.5 MB，放得下最長邊 3840 的 JPEG；出場照片、座位圖、logo 不變。
--
-- 上線順序：先套用這個 migration，再部署 API。舊版 API 不受影響。
--
-- 回滾（先回滾前端與 API，再回滾資料庫）：
--   update public.events set theme = 'broadcast' where theme = 'blank';
--   delete from public.event_assets where kind like 'bg\_%' and kind <> 'bg_small';
--   app.set_event_theme 換回 20270106000035 的版本；app.set_event_asset、app.delete_event_asset 換回 20261215000009 的版本；
--   events_theme_check、event_assets_kind_check 換回舊的清單。
--   大小限制可以留著；要改回 600 KB 時，加 not valid（已經存進來的大圖照樣能用）。

alter table public.events drop constraint events_theme_check;
alter table public.events add constraint events_theme_check check (theme in ('roundtable', 'newspaper', 'broadcast', 'ticket', 'blank'));

alter table public.event_assets drop constraint event_assets_kind_check;
alter table public.event_assets add constraint event_assets_kind_check check (kind in (
  'logo', 'bg', 'bg_small', 'seatmap', 'bg_standby', 'bg_welcome', 'bg_intro', 'bg_draw', 'bg_quiz', 'bg_rules', 'bg_winners'));
alter table public.event_assets drop constraint event_assets_size;
alter table public.event_assets add constraint event_assets_size check (
  octet_length(bytes) between 1 and (case kind when 'logo' then 102400 when 'seatmap' then 614400 when 'bg_small' then 61440 else 1572864 end)
);
alter table public.stage_images drop constraint stage_images_size;
alter table public.stage_images add constraint stage_images_size check (octet_length(bytes) between 1 and 1572864);

-- 其餘同 20270106000035，只多收一個值。
create or replace function app.set_event_theme(p_event uuid, p_theme text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.lock_open_event(p_event);
begin
  if p_theme is null or p_theme not in ('roundtable', 'newspaper', 'broadcast', 'ticket', 'blank') then raise exception 'fafa:bad_theme'; end if;
  update public.events set theme = p_theme where id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.branding', jsonb_build_object('item', 'theme', 'theme', p_theme));
end $$;
revoke all on function app.set_event_theme(uuid, text) from public, anon, authenticated;
grant execute on function app.set_event_theme(uuid, text) to fafa_app;

-- 其餘同 20261215000009，多收各畫面自己的背景。
create or replace function app.set_event_asset(p_event uuid, p_kind text, p_type text, p_bytes bytea) returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.lock_open_event(p_event);
  v_hash text := substr(encode(sha256(p_bytes), 'hex'), 1, 16);
begin
  -- 共用的背景圖（bg、bg_small）走 set_event_background
  if p_kind is null or p_kind not in ('logo', 'seatmap', 'bg_standby', 'bg_welcome', 'bg_intro', 'bg_draw', 'bg_quiz', 'bg_rules', 'bg_winners') then raise exception 'fafa:bad_asset'; end if;
  insert into public.event_assets (event_id, org_id, kind, content_type, bytes, hash)
    values (p_event, v_org, p_kind, p_type, p_bytes, v_hash)
  on conflict (event_id, kind) do update
    set content_type = excluded.content_type, bytes = excluded.bytes, hash = excluded.hash, updated_at = now();
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.branding', jsonb_build_object('item', p_kind));
  return v_hash;
end $$;
revoke all on function app.set_event_asset(uuid, text, text, bytea) from public, anon, authenticated;
grant execute on function app.set_event_asset(uuid, text, text, bytea) to fafa_app;

create or replace function app.delete_event_asset(p_event uuid, p_kind text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.lock_open_event(p_event);
begin
  if p_kind is null or p_kind not in ('logo', 'bg', 'seatmap', 'bg_standby', 'bg_welcome', 'bg_intro', 'bg_draw', 'bg_quiz', 'bg_rules', 'bg_winners') then raise exception 'fafa:bad_asset'; end if;
  delete from public.event_assets where event_id = p_event and (kind = p_kind or (p_kind = 'bg' and kind = 'bg_small'));
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.branding', jsonb_build_object('item', p_kind, 'removed', true));
end $$;
revoke all on function app.delete_event_asset(uuid, text) from public, anon, authenticated;
grant execute on function app.delete_event_asset(uuid, text) to fafa_app;
