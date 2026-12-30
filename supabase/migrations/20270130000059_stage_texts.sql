-- 大螢幕的標題文字可以自己寫（AC-CUS-01、02）
--
-- * 存在 events.settings 的 texts（只存有改的那幾項；全部改回預設就拿掉這個鍵）。複製活動與彩排分身本來就會帶走 settings。
-- * 主視覺資料（app.look_json）多帶 texts：舞台、控台預覽、離線資料包都從這裡讀。
--
-- 上線順序：先套用這個 migration，再部署 API（新版 API 會呼叫 app.set_stage_texts）。舊版 API 配新的資料庫照常能用（它不讀 texts）。
-- 退回：先退回舊版 API，再執行
--   app.look_json 換回 20270128000057 的版本；drop function app.set_stage_texts(uuid, jsonb)。
--   settings 裡的 texts 與操作紀錄留著沒有影響。

-- 其餘同 20270128000057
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
    'assets', coalesce((select jsonb_object_agg(a.kind, a.hash) from public.event_assets a where a.event_id = e.id), '{}'::jsonb))
  from public.events e where e.id = p_event
$$;

create function app.set_stage_texts(p_event uuid, p_texts jsonb) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.lock_open_event(p_event);
begin
  -- 字數與內容由 API 照 packages/core 檢查；這裡擋形狀不對與離譜的大小
  if p_texts is null or jsonb_typeof(p_texts) <> 'object' or length(p_texts::text) > 2000
     or exists (select 1 from jsonb_each(p_texts) t where t.key not in ('title', 'sub', 'welcome', 'rules', 'winners', 'cheer') or jsonb_typeof(t.value) <> 'string') then
    raise exception 'fafa:bad_stage_texts';
  end if;
  update public.events
    set settings = case when p_texts = '{}'::jsonb then settings - 'texts' else jsonb_set(settings, '{texts}', p_texts) end
    where id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.branding', jsonb_build_object('item', 'texts', 'value', p_texts));
end $$;
revoke all on function app.set_stage_texts(uuid, jsonb) from public, anon, authenticated;
grant execute on function app.set_stage_texts(uuid, jsonb) to fafa_app;
