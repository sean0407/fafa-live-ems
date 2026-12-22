-- T11b：舞台上得獎者怎麼顯示（AC-DRW-12）。
--
-- * 設定放在 events.settings 的 winner：{"show": "name_dept" | "name" | "name_no" | "name_dept_no", "mask": true/false}。
--   settings 本來就會跟著「複製活動」與「彩排分身」帶走，所以那兩支函式不必改。
-- * 主視覺資料（app.look_json）多帶 winner；舞台、離線包都從這裡讀。
-- * 改設定走跟主題、主色一樣的檢查（app.lock_open_event）：只有這個組織的成員、活動沒結束才能改；記進操作紀錄。
-- * 揭曉的得獎者（app.draw_revealed_rows，只給控台與舞台）多帶 e＝員工編號末三碼，
--   而且只有設定成要顯示末三碼時才帶；沒設定的活動不會多送任何編號出去。
--
-- 回滾：
--   drop function app.set_winner_display(uuid, text, boolean);
--   app.look_json 換回 20261224000022 的版本、app.draw_revealed_rows 換回 20261215000011 的版本；
--   settings 裡的 winner 留著沒有影響（舊版不讀它）。
--   順序：先回滾前端與 API，再回滾資料庫（新版 API 改設定時會呼叫 app.set_winner_display）。

create or replace function app.look_json(p_event uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'theme', e.theme,
    'primary', e.primary_color,
    'trial', e.activated_at is null,
    'rehearsal', e.rehearsal_of is not null,
    'winner', coalesce(e.settings->'winner', '{}'::jsonb),
    'assets', coalesce((select jsonb_object_agg(a.kind, a.hash) from public.event_assets a where a.event_id = e.id), '{}'::jsonb))
  from public.events e where e.id = p_event
$$;

create function app.set_winner_display(p_event uuid, p_show text, p_mask boolean) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.lock_open_event(p_event);
begin
  if p_show is null or p_show not in ('name_dept', 'name', 'name_no', 'name_dept_no') or p_mask is null then
    raise exception 'fafa:bad_winner_display';
  end if;
  update public.events
    set settings = jsonb_set(settings, '{winner}', jsonb_build_object('show', p_show, 'mask', p_mask))
    where id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.branding', jsonb_build_object('item', 'winner', 'show', p_show, 'mask', p_mask));
end $$;
revoke all on function app.set_winner_display(uuid, text, boolean) from public, anon, authenticated;
grant execute on function app.set_winner_display(uuid, text, boolean) to fafa_app;

-- 一輪已經揭曉的抽獎：多帶員工編號末三碼（只有設定要顯示時）。其餘同 20261215000011。
create or replace function app.draw_revealed_rows(d public.draws, p_prize jsonb) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  with cfg as (
    select coalesce(e.settings->'winner'->>'show', '') in ('name_no', 'name_dept_no') as with_no
    from public.events e where e.id = d.event_id
  )
  select jsonb_build_object('draw', d.id, 'seq', d.seq, 'round', d.round, 'count', d.count, 'pool', d.pool_size, 'kind', d.kind,
    'prize', p_prize,
    'winners', (select coalesce(jsonb_agg(jsonb_build_object(
                    'id', w.id, 'n', left(coalesce(w.name, ''), 40), 'd', left(coalesce(w.department, ''), 30), 'v', app.winner_voided(w.id))
                    || case when (select with_no from cfg) and nullif(btrim(w.employee_no), '') is not null
                            then jsonb_build_object('e', right(btrim(w.employee_no), 3)) else '{}'::jsonb end
                    order by w.position), '[]'::jsonb)
                from public.winners w where w.draw_id = d.id))
$$;
