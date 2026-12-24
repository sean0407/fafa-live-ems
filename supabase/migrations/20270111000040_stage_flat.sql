-- 大螢幕的立體場景開關：主辦可以改用平面版。
--
-- * 存在 events.settings 的 flat（只有 true 或沒有這個鍵）：沒寫就是演立體場景，場景是哪一個由主題決定（packages/core 的 SCENE_OF）。
--   settings 本來就會跟著「複製活動」與「彩排分身」帶走，所以那兩支函式不必為它改。
-- * 主視覺資料（app.look_json）多帶 flat：舞台、手機、報到站、離線資料包都從這裡讀。
-- * 改設定走跟主題、抽獎規則一樣的檢查（app.lock_open_event）：只有這個組織的成員、活動沒結束才能改；記進操作紀錄。
--
-- 上線順序：先套用這個 migration，再部署 API（新版 API 會呼叫 app.set_stage_flat）。舊版 API 配新的資料庫可以照常用（它不讀 flat）。
--
-- 回滾（先退前端與 API）：一般只退前端與 API 就好，這個 migration 留著不影響舊版。真的要連資料庫一起退：
--   app.look_json 換回 20270102000031 的版本；drop function app.set_stage_flat(uuid, boolean)。
--   settings 裡的 flat 與操作紀錄留著沒有影響（舊版不讀它）。

-- 其餘同 20270102000031
create or replace function app.look_json(p_event uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'theme', e.theme,
    'flat', coalesce(e.settings->'flat' = 'true'::jsonb, false),
    'primary', e.primary_color,
    'trial', e.activated_at is null,
    'rehearsal', e.rehearsal_of is not null,
    'winner', coalesce(e.settings->'winner', '{}'::jsonb),
    'rules', e.settings->'draw_rules',
    'claim', e.settings->'claim_note',
    'assets', coalesce((select jsonb_object_agg(a.kind, a.hash) from public.event_assets a where a.event_id = e.id), '{}'::jsonb))
  from public.events e where e.id = p_event
$$;

-- p_flat：true 用平面版，false 演立體場景。
create function app.set_stage_flat(p_event uuid, p_flat boolean) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.lock_open_event(p_event);
begin
  if p_flat is null then raise exception 'fafa:bad_scene'; end if;
  update public.events
    set settings = case when p_flat then jsonb_set(settings, '{flat}', 'true'::jsonb) else settings - 'flat' end
    where id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.branding', jsonb_build_object('item', 'scene', 'on', not p_flat));
end $$;
revoke all on function app.set_stage_flat(uuid, boolean) from public, anon, authenticated;
grant execute on function app.set_stage_flat(uuid, boolean) to fafa_app;
