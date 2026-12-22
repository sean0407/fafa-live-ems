-- 審查修正（T11）：
-- 1. 舞台的得獎者總覽多帶「要不要遮名」：API 送出前遮好，未遮的姓名不會到舞台那台電腦（AC-DRW-12）。
-- 2. 獎項只認同一場活動的（多一層保險）。
-- 3. 自訂規則的上限和 API 一樣：不算換行 300 字；C1 控制字元也擋。

create or replace function app.set_draw_rules(p_event uuid, p_text text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.lock_open_event(p_event);
begin
  if p_text is not null and (char_length(replace(p_text, E'\n', '')) > 300 or btrim(p_text) = '' or array_length(string_to_array(p_text, E'\n'), 1) > 8
                             or p_text ~ '[\x01-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029]') then
    raise exception 'fafa:bad_draw_rules';
  end if;
  update public.events
    set settings = case when p_text is null then settings - 'draw_rules' else jsonb_set(settings, '{draw_rules}', to_jsonb(p_text)) end
    where id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.branding', jsonb_build_object('item', 'rules', 'custom', p_text is not null));
end $$;

create or replace function app.stage_board(p_event uuid, p_user uuid, p_pairing uuid) returns jsonb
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
      join public.prizes p on p.id = d.prize_id and p.event_id = d.event_id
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
      'mask', coalesce(e.settings->'winner'->>'mask', '') = 'true',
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
revoke all on function app.set_draw_rules(uuid, text) from public, anon, authenticated;
grant execute on function app.set_draw_rules(uuid, text) to fafa_app;
