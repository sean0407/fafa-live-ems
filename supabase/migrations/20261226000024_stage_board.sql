-- T11c：舞台的「抽獎規則」與「得獎者總覽」畫面（AC-DRW-13）。
--
-- * 規則文字：主辦可以自訂（存在 events.settings.draw_rules，一行一則）；沒自訂時畫面依獎項設定自動產生。
--   自訂文字也放進 app.look_json（舞台本來就公開顯示這段文字；離線資料包也靠它拿到）。
-- * app.stage_board：舞台與控台讀這兩個畫面要的資料。只有這場活動的成員（控台）或有效配對的舞台拿得到。
--   得獎者只回已揭曉、沒作廢的；員工編號末三碼和揭曉畫面一樣，只有設定要顯示時才帶。
--
-- 回滾：
--   drop function app.stage_board(uuid, uuid, uuid), app.set_draw_rules(uuid, text);
--   app.look_json 換回 20261225000023 的版本；settings 裡的 draw_rules 留著沒有影響（舊版不讀它）。
--   順序：先回滾前端與 API，再回滾資料庫。

create or replace function app.look_json(p_event uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'theme', e.theme,
    'primary', e.primary_color,
    'trial', e.activated_at is null,
    'rehearsal', e.rehearsal_of is not null,
    'winner', coalesce(e.settings->'winner', '{}'::jsonb),
    'rules', e.settings->'draw_rules',
    'assets', coalesce((select jsonb_object_agg(a.kind, a.hash) from public.event_assets a where a.event_id = e.id), '{}'::jsonb))
  from public.events e where e.id = p_event
$$;

-- 自訂規則文字。p_text 是 null 表示改回自動產生。格式（行數、字數、控制字元）由 API 整理過，這裡再擋一次上限。
create function app.set_draw_rules(p_event uuid, p_text text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.lock_open_event(p_event);
begin
  if p_text is not null and (char_length(p_text) > 1000 or btrim(p_text) = '' or array_length(string_to_array(p_text, E'\n'), 1) > 8
                             or p_text ~ '[\x01-\x09\x0b-\x1f\x7f]') then
    raise exception 'fafa:bad_draw_rules';
  end if;
  update public.events
    set settings = case when p_text is null then settings - 'draw_rules' else jsonb_set(settings, '{draw_rules}', to_jsonb(p_text)) end
    where id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.branding', jsonb_build_object('item', 'rules', 'custom', p_text is not null));
end $$;
revoke all on function app.set_draw_rules(uuid, text) from public, anon, authenticated;
grant execute on function app.set_draw_rules(uuid, text) to fafa_app;

-- 舞台的規則與得獎者總覽。p_user：控台（登入的成員）；p_pairing：用配對碼接上的舞台。兩個都不對就回 null。
create function app.stage_board(p_event uuid, p_user uuid, p_pairing uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_ok boolean;
begin
  if p_pairing is not null then
    v_ok := exists (select 1 from app.stage_pairs_valid(p_event, array[p_pairing]));
  else
    v_ok := p_user is not null and exists (select 1 from app.event_members(p_event, array[p_user]));
  end if;
  if not v_ok then return null; end if;
  return (
    with e as (select * from public.events where id = p_event),
    cfg as (select coalesce(e.settings->'winner'->>'show', '') in ('name_no', 'name_dept_no') as with_no from e),
    ws as (
      select p.id as prize_id, p.position, p.created_at, p.name as prize, d.seq, w.position as pos,
             jsonb_build_object('id', w.id, 'n', left(coalesce(w.name, ''), 40), 'd', left(coalesce(w.department, ''), 30))
               || case when (select with_no from cfg) and nullif(btrim(w.employee_no), '') is not null
                       then jsonb_build_object('e', right(btrim(w.employee_no), 3)) else '{}'::jsonb end as w
      from public.winners w
      join public.draws d on d.id = w.draw_id
      join public.prizes p on p.id = d.prize_id
      where d.event_id = p_event
        and exists (select 1 from public.draw_actions x where x.draw_id = d.id and x.action = 'reveal')
        and not app.winner_voided(w.id)
    ),
    groups as (
      select prize_id, min(position) as position, min(created_at) as created_at, min(prize) as prize,
             jsonb_agg(w order by seq, pos) as list
      from ws group by prize_id
    )
    select jsonb_build_object(
      'rules', e.settings->'draw_rules',
      'prizes', coalesce((select jsonb_agg(jsonb_build_object(
                  'name', p.name,
                  'here', coalesce((p.rules->>'requireCheckedIn')::boolean, false),
                  'once', coalesce((p.rules->>'excludeWinners')::boolean, false)) order by p.position, p.created_at, p.id)
                from public.prizes p where p.event_id = p_event and p.kind = 'normal'), '[]'::jsonb),
      'winners', coalesce((select jsonb_agg(jsonb_build_object('prize', g.prize, 'list', g.list) order by g.position, g.created_at, g.prize_id)
                from groups g), '[]'::jsonb))
    from e);
end $$;
revoke all on function app.stage_board(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function app.stage_board(uuid, uuid, uuid) to fafa_app;
