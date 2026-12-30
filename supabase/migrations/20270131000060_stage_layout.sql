-- 大螢幕的待機、歡迎牆、出場頁可以自己排位置（AC-CUS-06、07、08）
--
-- * 存在 events.settings 的 layout（只存有自己排的畫面；全部照主題就拿掉這個鍵）。複製活動與彩排分身本來就會帶走 settings。
-- * 主視覺資料（app.look_json）多帶 layout。
--
-- 上線順序：先套用這個 migration，再部署 API。舊版 API 配新的資料庫照常能用（它不讀 layout）。
-- 退回：先退回舊版 API，再執行
--   app.look_json 換回 20270130000059 的版本；drop function app.set_stage_layout(uuid, jsonb)。
--   settings 裡的 layout 與操作紀錄留著沒有影響。

-- 其餘同 20270130000059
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
    'layout', coalesce(e.settings->'layout', '{}'::jsonb),
    'assets', coalesce((select jsonb_object_agg(a.kind, a.hash) from public.event_assets a where a.event_id = e.id), '{}'::jsonb))
  from public.events e where e.id = p_event
$$;

create function app.set_stage_layout(p_event uuid, p_layout jsonb) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.lock_open_event(p_event);
begin
  -- 每一格的範圍由 API 照 packages/core 檢查；這裡擋形狀不對與離譜的大小
  if p_layout is null or jsonb_typeof(p_layout) <> 'object' or length(p_layout::text) > 4000
     or exists (select 1 from jsonb_each(p_layout) v where v.key not in ('standby', 'welcome', 'intro') or jsonb_typeof(v.value) <> 'object') then
    raise exception 'fafa:bad_stage_layout';
  end if;
  update public.events
    set settings = case when p_layout = '{}'::jsonb then settings - 'layout' else jsonb_set(settings, '{layout}', p_layout) end
    where id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.branding', jsonb_build_object('item', 'layout', 'value', p_layout));
end $$;
revoke all on function app.set_stage_layout(uuid, jsonb) from public, anon, authenticated;
grant execute on function app.set_stage_layout(uuid, jsonb) to fafa_app;
