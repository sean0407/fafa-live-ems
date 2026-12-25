-- 活動成果與抽獎說明（給老闆、給員工看的一頁）；抽獎序號改成這一場的第幾次；得獎來源標示。
--
-- * app.event_summary：報到、得獎、領獎、問答的統計，與每一次抽獎的經過。只有數字與規則，沒有姓名、員工編號。
--   名單到期刪除之後，報到與問答作答已經不在了，那兩塊回 null，不能回 0。
--   basis：這一輪的獎池用到哪些另外的規則（頒獎不算中過獎、作廢的處理）；改 app.prize_pool 的規則時要一起改。
-- * app.draw_numbers：這一場的第幾次抽獎或頒獎（照開始時間），稽核匯出與抽獎說明共用。draws.seq 是全平台共用的流水號，只給系統內部排先後。
-- * app.draw_audit：抽獎序號改用上面那一個，欄位與順序不變。
-- * app.attendee_prizes、app.stage_board：不是一般抽獎的多帶 kind（bonus 加碼、assigned 指定頒獎、contest 問答頒獎）。
--
-- 上線順序：先套用這個 migration，再部署 API（舊版 API 可以照常運作）。
--
-- 回滾（先回滾前端與 API）：
--   1. drop function app.event_summary(uuid)。
--   2. app.draw_audit、app.attendee_prizes、app.stage_board 換回各自前一次的版本（git log -S 函式名稱）。
--   3. drop function app.draw_numbers(uuid)（draw_audit 用到它，要最後刪）。

create function app.draw_numbers(p_event uuid) returns table (draw_id uuid, n bigint)
language sql stable security definer set search_path to 'public', 'pg_temp' as $$
  select d.id, row_number() over (order by d.started_at, d.seq) from public.draws d where d.event_id = p_event
$$;
revoke all on function app.draw_numbers(uuid) from public;

CREATE OR REPLACE FUNCTION app.draw_audit(p_event uuid)
 RETURNS TABLE(at timestamp with time zone, record text, draw_seq bigint, prize_name text, round integer, draw_kind text, prize_kind text, drawn integer, pool_size integer, pool_hash text, rules jsonb, rng text, name text, employee_no text, reason text, return_to_pool boolean, redraw_for jsonb, actor_user_id uuid, actor_email text, station text, source text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  with ev as (select e.id, e.org_id from public.events e where e.id = p_event and e.org_id = app.authorized_org()),
  rows as (
    select d.started_at as at, 1 as ord, 'draw'::text as record, d.id as draw_id, d.count as drawn, d.pool_size, d.pool_hash, d.rules, d.rng,
           null::text as name, null::text as employee_no, null::text as reason, null::boolean as return_to_pool,
           -- 重抽：這一輪補的是哪幾位被作廢的人的缺額、各自的作廢原因（作廢一定在揭曉之後，名字本來就公開了）
           case when d.kind = 'redraw' then (
             select coalesce(jsonb_agg(jsonb_build_object('name', w.name, 'employeeNo', w.employee_no, 'reason', v.reason) order by f.ord), '[]'::jsonb)
             from jsonb_array_elements_text(d.rules->'redrawFor') with ordinality f(id, ord)
             join public.winners w on w.id = f.id::uuid
             join public.winner_actions v on v.winner_id = w.id and v.action = 'void') end as redraw_for,
           d.actor_user_id, null::text as station, d.source
      from public.draws d join ev on ev.id = d.event_id
    union all
    select x.at, 2, x.action, x.draw_id, null, null, null, null, null, null, null, x.reason, null, null, x.actor_user_id, null, null
      from public.draw_actions x join ev on ev.id = x.event_id
    union all
    select v.at, 3, 'void', w.draw_id, null, null, null, null, null, w.name, w.employee_no, v.reason, v.return_to_pool, null, v.actor_user_id, null, null
      from public.winner_actions v join ev on ev.id = v.event_id join public.winners w on w.id = v.winner_id
      where v.action = 'void'
    union all
    select c.occurred_at, 4, case c.kind when 'claim' then 'claim' else 'unclaim' end, w.draw_id, null, null, null, null, null,
           w.name, w.employee_no, null, null, null, c.actor_user_id, c.station_label, c.source
      from public.prize_claims c join ev on ev.id = c.event_id join public.winners w on w.id = c.winner_id
  )
  select r.at, r.record, no.n, coalesce(d.rules->'prize'->>'name', p.name), d.round, d.kind, p.kind, r.drawn, r.pool_size, r.pool_hash, r.rules, r.rng,
         r.name, r.employee_no, r.reason, r.return_to_pool, r.redraw_for, r.actor_user_id, au.email::text, r.station, coalesce(r.source, d.source)
  from rows r
  join public.draws d on d.id = r.draw_id
  join app.draw_numbers(p_event) no on no.draw_id = d.id
  join public.prizes p on p.id = d.prize_id
  join ev on true
  left join public.org_members m on m.org_id = ev.org_id and m.user_id = r.actor_user_id
  left join auth.users au on au.id = m.user_id
  order by r.at, d.seq, r.ord
$function$;

CREATE OR REPLACE FUNCTION app.attendee_prizes(p_event uuid, p_attendee uuid, p_version integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
declare v_no text; v_name text;
begin
  if not exists (select 1 from public.attendees a
                 where a.id = p_attendee and a.event_id = p_event and a.code_version = p_version) then
    return null;
  end if;
  select app.norm_employee_no(a.employee_no), app.norm_key(a.name) into v_no, v_name from public.attendees a where a.id = p_attendee;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
             'id', t.id, 'prize', t.prize, 'state', t.state, 'claimedAt', t.claimed_at,
             'code', case when t.state = 'won' then 'P.' || t.id::text || '.' || app.redeem_sig(t.secret, t.id) end)
               || case when t.kind <> 'normal' then jsonb_build_object('kind', t.kind) else '{}'::jsonb end
             order by (t.state = 'won') desc, t.seq, t.position), '[]'::jsonb)
    from (
      select x.* from (
        select w.id, coalesce(d.rules->'prize'->>'name', p.name) as prize, p.kind, d.seq, w.position, s.secret,
               case when app.winner_voided(w.id) then 'void' when c.kind = 'claim' then 'claimed' else 'won' end as state,
               case when c.kind = 'claim' and not app.winner_voided(w.id) then c.occurred_at end as claimed_at
        from public.winners w
        join public.draws d on d.id = w.draw_id
        join public.prizes p on p.id = w.prize_id
        join public.event_secrets s on s.event_id = w.event_id
        left join lateral (select x.kind, x.occurred_at from public.prize_claims x where x.winner_id = w.id order by x.seq desc limit 1) c on true
        where w.event_id = p_event and (w.attendee_id = p_attendee
          -- 名單重新匯入過：原本那一筆已經不在，用員工編號接回來。姓名也要一樣：編號可能換了人用，不同人由報到站查姓名處理
          or (v_no is not null and app.norm_employee_no(w.employee_no) = v_no and app.norm_key(w.name) = v_name and not exists (select 1 from public.attendees x where x.id = w.attendee_id))) and app.draw_is_revealed(d.id)
      ) x
      order by (x.state = 'won') desc, x.seq desc, x.position
      limit 50
    ) t);
end $function$;

CREATE OR REPLACE FUNCTION app.stage_board(p_event uuid, p_user uuid, p_pairing uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
      select p.id as prize_id, p.position, p.created_at, p.name as prize, p.kind, d.seq, w.position as pos,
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
      select prize_id, min(position) as position, min(created_at) as created_at, min(prize) as prize, min(kind) as kind,
             jsonb_agg(w order by seq, pos) as list
      from ws group by prize_id
    )
    select jsonb_build_object(
      'rules', e.settings->'draw_rules',
      'claim', e.settings->'claim_note',
      'mask', coalesce(e.settings->'winner'->>'mask', '') = 'true',
      'prizes', coalesce((select jsonb_agg(jsonb_build_object(
                  'name', p.name,
                  'here', coalesce((p.rules->>'requireCheckedIn')::boolean, false),
                  'once', coalesce((p.rules->>'excludeWinners')::boolean, false)) order by p.position, p.created_at, p.id)
                from public.prizes p where p.event_id = p_event and p.kind = 'normal'), '[]'::jsonb),
      'winners', coalesce((select jsonb_agg(jsonb_build_object('prize', g.prize, 'list', g.list)
                    || case when g.kind <> 'normal' then jsonb_build_object('kind', g.kind) else '{}'::jsonb end order by g.position, g.created_at, g.prize_id)
                from groups g), '[]'::jsonb))
    from e);
end $function$;

create function app.event_summary(p_event uuid) returns jsonb
language plpgsql stable security definer set search_path to 'public', 'pg_temp' as $$
declare
  e public.events;
  v_board jsonb;
begin
  select * into e from public.events where id = p_event and org_id = app.authorized_org();
  if e.id is null then return null; end if;
  -- 人數與各部門到場和報到看板是同一個函式。看板的未到名單有姓名，這裡不帶出去
  if e.purged_at is null then v_board := app.checkin_board(p_event, null, 1); end if;
  return (
    with here as materialized (select c.attendee_id, c.occurred_at from app.event_checkins(p_event) c),
    arrivals as (
      -- 每 15 分鐘一段，人最多的那一段（一樣多取早的）
      select to_timestamp(floor(extract(epoch from h.occurred_at) / 900) * 900) as at, count(*) as n from here h group by 1 order by 2 desc, 1 limit 1),
    -- 得獎與領取狀態和得獎清冊是同一個函式；作廢的不算
    won as materialized (
      select r.prize_kind, r.state, w.prize_id from app.winner_roster(p_event) r join public.winners w on w.id = r.winner_id where r.state <> 'void'),
    -- 每一輪還有效的得獎者裡，沒有報到紀錄的、得獎後從名單移除而查不到的
    unseen as materialized (
      select w.draw_id, count(*) filter (where a.id is not null and h.attendee_id is null) as absent, count(*) filter (where a.id is null) as gone
      from public.winners w left join public.attendees a on a.id = w.attendee_id left join here h on h.attendee_id = w.attendee_id
      where w.event_id = p_event and not app.winner_voided(w.id) group by w.draw_id),
    voids as materialized (
      select x.draw_id, jsonb_object_agg(x.reason, x.n) as v from (
        select w.draw_id, v.reason, count(*) as n from public.winner_actions v join public.winners w on w.id = v.winner_id
        where v.event_id = p_event and v.action = 'void' group by 1, 2) x group by 1),
    -- 占過中獎資格又作廢的（指定頒獎不占資格），用來說明後面幾輪的獎池，規則和 app.prize_pool 一樣
    undone as materialized (
      select w.prize_id, v.at, v.return_to_pool as returned, v.return_to_pool and v.reason = 'mistake' as again
      from public.winner_actions v join public.winners w on w.id = v.winner_id join public.draws d on d.id = w.draw_id
      where v.event_id = p_event and v.action = 'void' and d.kind <> 'assigned'),
    -- 離線補傳後發現與資格不符（含不可重複中獎的重複中獎）、超出名額，主辦決定保留、現在還有效的
    accepted as materialized (
      select w.draw_id, count(distinct w.id) filter (where i.kind <> 'over_quota') as n, count(distinct w.id) filter (where i.kind = 'over_quota') as over
      from public.reconcile_items i join public.winners w on w.id = i.winner_id
      where i.event_id = p_event and i.status = 'kept' and i.kind in ('offline_check', 'double_win', 'over_quota') and not app.winner_voided(w.id) group by 1),
    rounds as (
      select no.n, jsonb_build_object(
          'n', no.n, 'at', d.started_at, 'prize', coalesce(d.rules->'prize'->>'name', p.name), 'prizeId', d.prize_id, 'type', p.kind,
          'round', d.round, 'redraw', d.kind = 'redraw', 'count', d.count, 'pool', d.pool_size, 'offline', d.source = 'offline',
          'rules', d.rules->'rules', 'attendance', d.rules->>'attendance',
          'state', case x.action when 'reveal' then 'revealed' when 'cancel' then 'cancelled' else 'pending' end,
          'cancelReason', case when x.action = 'cancel' then x.reason end,
          'voids', coalesce(v.v, '{}'::jsonb),
          -- 揭曉之後才給：在那之前，任何和得獎者有關的數字都不能出去
          'absent', case when x.action = 'reveal' and e.purged_at is null then coalesce(u.absent, 0) end,
          'gone', case when x.action = 'reveal' and e.purged_at is null then coalesce(u.gone, 0) end,
          'accepted', case when x.action = 'reveal' then coalesce(k.n, 0) end,
          'over', case when x.action = 'reveal' then coalesce(k.over, 0) end,
          'basis', case when d.kind <> 'assigned' then (
            select jsonb_build_object(
              'assigned', o.once and exists (select 1 from public.draws a join public.prizes ap on ap.id = a.prize_id
                where a.event_id = p_event and a.kind = 'assigned' and ap.kind = 'assigned' and a.started_at < d.started_at),
              'contest', o.once and exists (select 1 from public.draws a join public.prizes ap on ap.id = a.prize_id
                where a.event_id = p_event and a.kind = 'assigned' and ap.kind = 'contest' and a.started_at < d.started_at),
              'returned', o.once and exists (select 1 from undone t where t.at < d.started_at and t.prize_id <> d.prize_id and t.returned),
              'kept', o.once and exists (select 1 from undone t where t.at < d.started_at and t.prize_id <> d.prize_id and not t.returned),
              'barred', exists (select 1 from undone t where t.at < d.started_at and t.prize_id = d.prize_id and not t.again),
              'mistake', exists (select 1 from undone t where t.at < d.started_at and t.prize_id = d.prize_id and t.again))
            from (select coalesce((d.rules->'rules'->>'excludeWinners')::boolean, false) as once) o) end,
          'quiz', case when d.rules ? 'quiz' then jsonb_build_object(
            'name', d.rules->'quiz'->'name', 'top', d.rules->'quiz'->'top', 'skipped', coalesce(d.rules->'quiz'->'skipped', '[]'::jsonb)) end) as row
      from public.draws d
      join app.draw_numbers(p_event) no on no.draw_id = d.id
      join public.prizes p on p.id = d.prize_id
      left join public.draw_actions x on x.draw_id = d.id
      left join unseen u on u.draw_id = d.id
      left join voids v on v.draw_id = d.id
      left join accepted k on k.draw_id = d.id
      where d.event_id = p_event),
    -- 作廢與不計分的題目不算答對率（和 app.quiz_standings 的答對題數一樣）
    games as materialized (
      select g.*, g.voided || array(select (q.ord - 1)::integer from jsonb_array_elements(g.questions) with ordinality as q(v, ord) where q.v->>'points' = 'none') as skip
      from public.quiz_games g where g.event_id = p_event),
    answers as materialized (
      select a.game_id, a.attendee_id, count(*) filter (where not (a.idx = any(g.skip))) as answers,
             count(*) filter (where a.correct and not (a.idx = any(g.skip))) as correct
      from public.quiz_answers a join games g on g.id = a.game_id where g.mode = 'solo' group by 1, 2)
    select jsonb_build_object(
      'name', e.name, 'date', to_char(e.event_date, 'YYYY-MM-DD'), 'status', e.status, 'rehearsal', e.rehearsal_of is not null, 'purgedAt', e.purged_at,
      -- 還沒處理的離線紀錄：處理完數字可能會變
      'reconcile', (select count(*) from public.reconcile_items r where r.event_id = p_event and r.status = 'open'),
      'checkin', case when v_board is not null then jsonb_build_object(
        'total', v_board->'total', 'checkedIn', v_board->'checkedIn', 'departments', v_board->'departments',
        'walkIns', (select count(*) from public.attendees a where a.event_id = p_event and a.source = 'walk_in'),
        'peak', (select jsonb_build_object('at', x.at, 'n', x.n) from arrivals x)) end,
      'prizes', (select jsonb_build_object('prizes', count(distinct w.prize_id), 'awarded', count(*),
          'assigned', count(*) filter (where w.prize_kind = 'assigned'), 'contest', count(*) filter (where w.prize_kind = 'contest'),
          'claimed', count(*) filter (where w.state = 'claimed'),
          -- 整場都沒有核銷過：是沒有記錄，不是沒有人領
          'tracked', exists (select 1 from public.prize_claims c where c.event_id = p_event)) from won w),
      'draws', coalesce((select jsonb_agg(r.row order by r.n) from rounds r), '[]'::jsonb),
      'quiz', jsonb_build_object(
        'players', case when e.purged_at is null then (select count(distinct a.attendee_id) from answers a) end,
        'games', coalesce((
          select jsonb_agg(jsonb_build_object('name', g.quiz_name, 'mode', g.mode, 'running', g.status = 'running', 'questions', jsonb_array_length(g.questions),
              'teams', case when g.mode = 'stage' then jsonb_array_length(g.teams) end,
              'players', case when g.mode = 'solo' and e.purged_at is null then (select count(*) from answers a where a.game_id = g.id) end,
              'answers', case when g.mode = 'solo' and e.purged_at is null then (select coalesce(sum(a.answers), 0) from answers a where a.game_id = g.id) end,
              'correct', case when g.mode = 'solo' and e.purged_at is null then (select coalesce(sum(a.correct), 0) from answers a where a.game_id = g.id) end)
            order by g.started_at, g.id) from games g), '[]'::jsonb))));
end $$;
revoke all on function app.event_summary(uuid) from public;
grant execute on function app.event_summary(uuid) to fafa_app;
