-- 背景圖遮罩的預設改成比較濃（數字在 packages/core 的 SHADE_DEFAULT），「最淡」也要存得住
--
-- * 以前 0 等於沒設定、會把 settings 的 shade 拿掉；現在沒設定是預設濃度，0 是主辦自己拉到最淡，兩個要分開。
-- * app.look_json 沒設定時給 null，由程式補預設。
--
-- 上線順序：先套用這個 migration，再部署 API。舊版 API 遇到 null 會當成 0，照常能用。
-- 退回：先退回舊版 API，再把兩支函式換回 20270125000054 的版本。

-- 以前拉到 0 只是把 shade 拿掉：最後一次是拉到 0 的，從操作紀錄補回來，不會突然變濃
with last as (
  select distinct on (event_id) event_id, detail->'value' as value from public.audit_log
    where action = 'event.branding' and detail->>'item' = 'shade' order by event_id, id desc)
update public.events e set settings = jsonb_set(e.settings, '{shade}', '0'::jsonb)
  from last where last.event_id = e.id and last.value = '0'::jsonb and not e.settings ? 'shade';

-- 其餘同 20270125000054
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
    'assets', coalesce((select jsonb_object_agg(a.kind, a.hash) from public.event_assets a where a.event_id = e.id), '{}'::jsonb))
  from public.events e where e.id = p_event
$$;

create or replace function app.set_stage_shade(p_event uuid, p_shade integer) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.lock_open_event(p_event);
begin
  if p_shade is null or p_shade not between 0 and 100 then raise exception 'fafa:bad_shade'; end if;
  update public.events
    set settings = jsonb_set(settings, '{shade}', to_jsonb(p_shade))
    where id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.branding', jsonb_build_object('item', 'shade', 'value', p_shade));
end $$;
