-- 大螢幕背景圖上的遮罩濃度（T51，AC-CON-10）
--
-- * 存在 events.settings 的 shade（1 到 100 的整數；0 就拿掉這個鍵）：0 是字剛好看得清楚的濃度，由 packages/core 的 photoVars 算。
--   settings 本來就會跟著「複製活動」與「彩排分身」帶走，所以那兩支函式不必為它改。
-- * 主視覺資料（app.look_json）多帶 shade：舞台、控台預覽、離線資料包都從這裡讀。
--
-- 上線順序：先套用這個 migration，再部署 API（新版 API 會呼叫 app.set_stage_shade）。舊版 API 配新的資料庫可以照常用（它不讀 shade）。
-- 退回：先退回舊版 API，再執行
--   app.look_json 換回 20270111000040 的版本；drop function app.set_stage_shade(uuid, integer)。
--   settings 裡的 shade 與操作紀錄留著沒有影響（舊版不讀它）。

-- 其餘同 20270111000040
create or replace function app.look_json(p_event uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'theme', e.theme,
    'flat', coalesce(e.settings->'flat' = 'true'::jsonb, false),
    'shade', case when jsonb_typeof(e.settings->'shade') = 'number' then e.settings->'shade' else '0'::jsonb end,
    'primary', e.primary_color,
    'trial', e.activated_at is null,
    'rehearsal', e.rehearsal_of is not null,
    'winner', coalesce(e.settings->'winner', '{}'::jsonb),
    'rules', e.settings->'draw_rules',
    'claim', e.settings->'claim_note',
    'assets', coalesce((select jsonb_object_agg(a.kind, a.hash) from public.event_assets a where a.event_id = e.id), '{}'::jsonb))
  from public.events e where e.id = p_event
$$;

create function app.set_stage_shade(p_event uuid, p_shade integer) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.lock_open_event(p_event);
begin
  if p_shade is null or p_shade not between 0 and 100 then raise exception 'fafa:bad_shade'; end if;
  update public.events
    set settings = case when p_shade > 0 then jsonb_set(settings, '{shade}', to_jsonb(p_shade)) else settings - 'shade' end
    where id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.branding', jsonb_build_object('item', 'shade', 'value', p_shade));
end $$;
revoke all on function app.set_stage_shade(uuid, integer) from public, anon, authenticated;
grant execute on function app.set_stage_shade(uuid, integer) to fafa_app;
