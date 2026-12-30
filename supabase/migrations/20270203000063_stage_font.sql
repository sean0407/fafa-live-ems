-- 大螢幕的大字可以選字體（AC-CUS-03）
--
-- * 存在 events.settings 的 font；照主題就拿掉這個鍵。複製活動與彩排分身本來就會帶走 settings。
-- * 主視覺資料（app.look_json）多帶 font。
--
-- 上線順序：先套用這個 migration，再部署 API。舊版 API 配新的資料庫照常能用（它不讀 font）。
-- 退回：先退回舊版 API，再執行
--   app.look_json 換回 20270131000060 的版本；drop function app.set_stage_font(uuid, text)。
--   settings 裡的 font 與操作紀錄留著沒有影響。

-- 其餘同 20270131000060
create or replace function app.look_json(p_event uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'theme', e.theme,
    'flat', coalesce(e.settings->'flat' = 'true'::jsonb, false),
    'shade', case when jsonb_typeof(e.settings->'shade') = 'number' then e.settings->'shade' end,
    'primary', e.primary_color,
    'trial', e.activated_at is null,
    'rehearsal', e.rehearsal_of is not null,
    'winner', coalesce(e.settings->'winner', '{}'::jsonb),
    'rules', e.settings->'draw_rules',
    'claim', e.settings->'claim_note',
    'texts', coalesce(e.settings->'texts', '{}'::jsonb),
    'font', e.settings->'font',
    'layout', coalesce(e.settings->'layout', '{}'::jsonb),
    'assets', coalesce((select jsonb_object_agg(a.kind, a.hash) from public.event_assets a where a.event_id = e.id), '{}'::jsonb))
  from public.events e where e.id = p_event
$$;

create function app.set_stage_font(p_event uuid, p_font text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.lock_open_event(p_event);
begin
  if p_font is not null and p_font not in ('sans', 'serif', 'round', 'kai', 'hand', 'poster') then raise exception 'fafa:bad_stage_font'; end if;
  update public.events
    set settings = case when p_font is null then settings - 'font' else jsonb_set(settings, '{font}', to_jsonb(p_font)) end
    where id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.branding', jsonb_build_object('item', 'font', 'value', p_font));
end $$;
revoke all on function app.set_stage_font(uuid, text) from public, anon, authenticated;
grant execute on function app.set_stage_font(uuid, text) to fafa_app;
