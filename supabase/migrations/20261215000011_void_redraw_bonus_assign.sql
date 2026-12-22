-- T09 作廢與重抽、整輪取消、現場加碼、指定頒獎（AC-DRW-05、06、07）
--
-- 原則和 T08 一樣：紀錄只增不改。
-- - 作廢：只有已經揭曉的得獎者能作廢，寫一筆 winner_actions（原因、要不要放回獎池）；原本的得獎紀錄留著。
-- - 重抽：一次新的抽獎（draws.kind = 'redraw'），補作廢空出來的缺額；沒有任何參數能指定補誰。
-- - 整輪取消：還沒揭曉的抽獎寫一筆 draw_actions 的 cancel；這時沒有人看過名單。
-- - 加碼：控台當場新增一個 kind = 'bonus' 的獎項，之後照一般流程抽。
-- - 指定頒獎：獨立的函式（award_assign），寫入 kind = 'assigned' 的紀錄；它不是抽獎，抽獎的函式仍然沒有能指定人的參數。

alter table public.draws add column kind text not null default 'draw' check (kind in ('draw', 'redraw', 'assigned'));
-- 控台當場新增的獎項（加碼、指定頒獎）帶著那一次按鍵的編號：同一個編號再送一次不會多建一個
alter table public.prizes add column request_id uuid;
-- 那一次按鍵送來的內容：同一個編號再送一次，內容要一模一樣才算重送（獎項之後可以修改，所以另外記）
alter table public.prizes add column request_body jsonb;
create unique index prizes_request_idx on public.prizes(event_id, request_id) where request_id is not null;

-- 得獎者之後發生的事。這一版只有作廢；領取在 T10 加。得獎者目前的狀態由這張表推得。
create table public.winner_actions (
  id bigint generated always as identity primary key,
  winner_id uuid not null references public.winners(id) on delete cascade,
  org_id uuid not null references public.orgs(id) on delete cascade,
  event_id uuid not null,
  action text not null check (action in ('void')),
  reason text check (reason in ('absent', 'declined', 'ineligible', 'mistake')),
  return_to_pool boolean,
  actor_user_id uuid,
  control_epoch integer not null,
  at timestamptz not null default now(),
  constraint winner_actions_void_fields check (action <> 'void' or (reason is not null and return_to_pool is not null))
);
-- 一位得獎者最多作廢一次
create unique index winner_actions_one_void on public.winner_actions(winner_id) where action = 'void';
create index winner_actions_event_idx on public.winner_actions(event_id);

insert into public.data_registry (table_name, has_personal_data, retention) values
  ('winner_actions', false, '長期保留（不含個資）');
alter table public.winner_actions enable row level security;
create trigger winner_actions_append_only before update or delete on public.winner_actions
  for each row execute function app.forbid_change();
revoke truncate on public.winner_actions from fafa_app;

-- 狀態的判斷 -------------------------------------------------------------------
create function app.draw_cancelled(p_draw uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from public.draw_actions x where x.draw_id = p_draw and x.action = 'cancel')
$$;

create function app.winner_voided(p_winner uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from public.winner_actions v where v.winner_id = p_winner and v.action = 'void')
$$;

-- 目前算數的得獎紀錄（佔著獎項名額的）：所屬的抽獎沒有被取消，本人也沒有被作廢。
create or replace function app.valid_winners(p_event uuid) returns table (attendee_id uuid, prize_id uuid, draw_id uuid)
language sql stable security definer set search_path = public, pg_temp as $$
  select w.attendee_id, w.prize_id, w.draw_id from public.winners w
  where w.event_id = p_event and not app.draw_cancelled(w.draw_id) and not app.winner_voided(w.id)
$$;

-- 這個獎項還有幾個作廢空出來、還沒重抽補上的缺額。
-- 不會超過獎項還剩的名額：作廢之後後台把數量改小，多出來的缺額就不存在了（不然畫面會一直顯示補不了的缺額）。
create function app.prize_vacancies(p_prize uuid) returns integer
language sql stable security definer set search_path = public, pg_temp as $$
  select greatest(0, least(
    (select count(*) from public.winners w where w.prize_id = p_prize and app.winner_voided(w.id) and not app.draw_cancelled(w.draw_id))
      - coalesce((select sum(d.count) from public.draws d where d.prize_id = p_prize and d.kind = 'redraw' and not app.draw_cancelled(d.id)), 0),
    (select p.quantity from public.prizes p where p.id = p_prize)
      - (select count(*) from public.winners w where w.prize_id = p_prize and not app.winner_voided(w.id) and not app.draw_cancelled(w.draw_id))))::integer
$$;

-- 獎池 -------------------------------------------------------------------------
-- 和 T08 相同的資格規則，多了作廢的處理：
-- - 「中過獎的不再抽」看的是「佔過名額的人」：抽獎沒取消、不是指定頒獎；作廢時選了「放回獎池」的不算。
-- - 在這個獎項被作廢過的人，不管這個獎項准不准重複中獎、有沒有放回獎池，都不會再被這個獎項抽到（重抽不會又抽到剛作廢的人）。
--   唯一的例外是原因為「操作錯誤」而且放回獎池：那是把這次抽獎當成沒發生過，他對這個獎項的資格完全恢復。
drop function app.prize_pool(uuid, jsonb);
create function app.prize_pool(p_event uuid, p_rules jsonb, p_prize uuid) returns setof uuid
language sql stable security definer set search_path = public, pg_temp as $$
  with here as materialized (select c.attendee_id from app.event_checkins(p_event) c),
       taken as materialized (
         select w.attendee_id, app.norm_employee_no(w.employee_no) as no, w.prize_id,
                v.id is not null as voided, coalesce(v.return_to_pool, false) as returned, v.reason
         from public.winners w join public.draws d on d.id = w.draw_id
           left join public.winner_actions v on v.winner_id = w.id and v.action = 'void'
         where w.event_id = p_event and d.kind <> 'assigned' and not app.draw_cancelled(w.draw_id)),
       -- 在這個獎項被作廢過、不能再被它抽到的人（通常只有幾筆）
       barred as materialized (
         select t.attendee_id, t.no from taken t
         where t.prize_id = p_prize and t.voided and not (t.returned and t.reason = 'mistake'))
  select a.id from public.attendees a
  where a.event_id = p_event
    and (not (p_rules->>'requireEligible')::boolean or a.lottery_eligible)
    and (jsonb_array_length(p_rules->'categories') = 0 or p_rules->'categories' ? a.category)
    and (jsonb_array_length(p_rules->'departments') = 0 or p_rules->'departments' ? coalesce(a.department, ''))
    and (jsonb_array_length(p_rules->'tags') = 0
         or exists (select 1 from jsonb_array_elements_text(p_rules->'tags') t where t = any(a.tags)))
    and (p_rules->>'hiredOnOrBefore' is null
         or (a.hire_date is not null and a.hire_date <= (p_rules->>'hiredOnOrBefore')::date))
    and (not (p_rules->>'requireCheckedIn')::boolean or a.id in (select h.attendee_id from here h))
    and (not (p_rules->>'excludeWinners')::boolean
         or (a.id not in (select t.attendee_id from taken t where not t.returned)
             and (a.employee_no is null or app.norm_employee_no(a.employee_no) not in (select t.no from taken t where t.no is not null and not t.returned))))
    and a.id not in (select b.attendee_id from barred b)
    and (a.employee_no is null or app.norm_employee_no(a.employee_no) not in (select b.no from barred b where b.no is not null))
$$;

-- 獎項的樣子 -------------------------------------------------------------------
create or replace function app.prize_public(p public.prizes) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object('id', p.id, 'name', p.name, 'animation', p.animation, 'kind', p.kind, 'provider', p.provider,
    'image', (select i.hash from public.prize_images i where i.prize_id = p.id))
$$;

create or replace function app.prize_view(p public.prizes, p_with_eligible boolean) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_left integer := p.quantity - (select count(*) from app.valid_winners(p.event_id) v where v.prize_id = p.id);
  v_eligible integer := case when p_with_eligible then (select count(*) from app.prize_pool(p.event_id, p.rules, p.id)) end;
  v_vacant integer := app.prize_vacancies(p.id);
begin
  return app.prize_public(p) || jsonb_build_object(
    'quantity', p.quantity, 'left', v_left, 'perDraw', p.per_draw, 'version', p.version, 'vacant', v_vacant,
    'rounds', (select count(*) from public.draws d where d.prize_id = p.id),
    'eligible', v_eligible,
    -- 一般的一輪不會用到作廢空出來的缺額：那些名額留給重抽（舞台與清冊要標明是重抽）
    'next', greatest(0, case when v_eligible is null then least(p.per_draw, v_left - v_vacant) else least(p.per_draw, v_left - v_vacant, v_eligible) end),
    -- 重抽時這一輪會抽幾位：缺額、剩餘數量、符合資格的人數裡最小的
    -- 一輪最多 300 位（和一般的一輪相同），其餘的缺額留給下一次重抽
    'nextRedraw', case when v_eligible is null then least(v_vacant, v_left, 300) else least(v_vacant, v_left, 300, v_eligible) end);
end $$;

-- 一次抽獎要顯示的獎項：名稱、動畫、類型、提供者用開始當下記下來的那一份。
-- p_base 是這個獎項現在的 app.prize_view（一個獎項很多輪時，呼叫端算一次、每一輪共用）。
create function app.draw_prize_snapshot(d public.draws, p_base jsonb) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select p_base || jsonb_build_object(
    'name', d.rules->'prize'->>'name',
    'animation', coalesce(d.rules->'prize'->>'animation', p_base->>'animation'),
    'kind', coalesce(d.rules->'prize'->>'kind', p_base->>'kind'),
    'provider', d.rules->'prize'->>'provider',
    'image', (select i.hash from public.prize_images i where i.prize_id = d.prize_id and i.hash = d.rules->'prize'->>'image'))
$$;
create or replace function app.draw_prize_view(d public.draws) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select app.draw_prize_snapshot(d, app.prize_view(p, false)) from public.prizes p where p.id = d.prize_id
$$;

-- 一輪已經揭曉的抽獎：獎項、得獎者（被作廢的有標記）。
create function app.draw_revealed_rows(d public.draws, p_prize jsonb) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object('draw', d.id, 'seq', d.seq, 'round', d.round, 'count', d.count, 'pool', d.pool_size, 'kind', d.kind,
    'prize', p_prize,
    'winners', (select coalesce(jsonb_agg(jsonb_build_object(
                    'id', w.id, 'n', left(coalesce(w.name, ''), 40), 'd', left(coalesce(w.department, ''), 30), 'v', app.winner_voided(w.id)) order by w.position), '[]'::jsonb)
                from public.winners w where w.draw_id = d.id))
$$;
create function app.draw_revealed_view(d public.draws) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select app.draw_revealed_rows(d, app.draw_prize_view(d))
$$;

-- 後台的獎項清單：一般獎項與加碼（指定頒獎是一筆一筆的紀錄，不在這裡設定）。
create or replace function app.prize_list(p_event uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v_pending boolean;
begin
  if not exists (select 1 from public.events e where e.id = p_event and e.org_id = v_org) then raise exception 'fafa:event_not_found'; end if;
  v_pending := app.pending_draw(p_event) is not null;
  return jsonb_build_object(
    'pending', v_pending,
    'departments', coalesce((select jsonb_agg(d order by d) from (select distinct a.department as d from public.attendees a
                              where a.event_id = p_event and a.department is not null and a.department <> '' order by 1 limit 500) x), '[]'::jsonb),
    'tags', coalesce((select jsonb_agg(t order by t) from (select distinct unnest(a.tags) as t from public.attendees a
                       where a.event_id = p_event order by 1 limit 200) x), '[]'::jsonb),
    'prizes', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', p.id, 'name', p.name, 'quantity', p.quantity, 'perDraw', p.per_draw, 'provider', p.provider, 'value', p.value,
        'kind', p.kind, 'animation', p.animation, 'rules', p.rules, 'version', p.version,
        'image', (select i.hash from public.prize_images i where i.prize_id = p.id),
        'drawn', (select count(*) from app.valid_winners(p_event) v where v.prize_id = p.id),
        'rounds', (select count(*) from public.draws d where d.prize_id = p.id),
        -- 有抽獎還沒揭曉時不算符合人數：人數的變化會讓人猜出誰已經被抽中
        'eligible', case when v_pending then null else (select count(*) from app.prize_pool(p_event, p.rules, p.id)) end
      ) order by p.position, p.created_at, p.id)
      from public.prizes p where p.event_id = p_event and p.kind in ('normal', 'bonus')), '[]'::jsonb));
end $$;

-- 加碼的獎項也可以在後台修改（類型不變）。其餘和 T08 相同。
create or replace function app.prize_save(p_event uuid, p_id uuid, p_name text, p_quantity integer, p_per_draw integer,
                               p_provider text, p_value integer, p_animation text, p_rules jsonb, p_version integer) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.lock_open_event(p_event);
  v_id uuid;
  v_name text := btrim(coalesce(p_name, ''));
  v_provider text := nullif(btrim(coalesce(p_provider, '')), '');
begin
  if char_length(v_name) not between 1 and 60 or p_quantity is null or p_quantity not between 1 and 5000
     or p_per_draw is null or p_per_draw not between 1 and 300 or p_per_draw > p_quantity
     or char_length(coalesce(v_provider, 'x')) > 60 or coalesce(p_value, 0) not between 0 and 100000000
     or p_animation is null or p_animation not in ('slot', 'cards', 'balls') or not app.rules_ok(p_rules) then
    raise exception 'fafa:bad_prize';
  end if;
  if p_id is null then
    if (select count(*) from public.prizes p where p.event_id = p_event and p.kind in ('normal', 'bonus')) >= 100 then raise exception 'fafa:too_many_prizes'; end if;
    insert into public.prizes (org_id, event_id, name, quantity, per_draw, provider, value, animation, rules, position)
      values (v_org, p_event, v_name, p_quantity, p_per_draw, v_provider, p_value, p_animation, p_rules,
              (select coalesce(max(p.position), 0) + 1 from public.prizes p where p.event_id = p_event))
      returning id into v_id;
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (v_org, p_event, app.current_user_id(), 'prize.create', jsonb_build_object('prize', v_id, 'quantity', p_quantity));
  else
    -- 抽獎交易也會鎖這場活動的抽獎鎖：改數量和抽獎不會交錯
    perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_event::text, 0));
    if not exists (select 1 from public.prizes p where p.id = p_id and p.event_id = p_event and p.kind in ('normal', 'bonus')) then raise exception 'fafa:prize_not_found'; end if;
    if app.prize_busy(p_event, p_id) then raise exception 'fafa:draw_pending'; end if;
    if p_version is null or p_version <> (select p.version from public.prizes p where p.id = p_id) then raise exception 'fafa:prize_changed'; end if;
    if p_quantity < (select count(*) from app.valid_winners(p_event) v where v.prize_id = p_id) then raise exception 'fafa:prize_quantity_low'; end if;
    update public.prizes p
      set name = v_name, quantity = p_quantity, per_draw = p_per_draw, provider = v_provider, value = p_value,
          animation = p_animation, rules = p_rules, version = p.version + 1, updated_at = now()
      where p.id = p_id and p.event_id = p_event and p.kind in ('normal', 'bonus')
      returning p.id into v_id;
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (v_org, p_event, app.current_user_id(), 'prize.update', jsonb_build_object('prize', v_id, 'quantity', p_quantity));
  end if;
  return v_id;
end $$;

-- 調整順序：p_ids 是後台清單上全部獎項（一般與加碼）的新順序。
create or replace function app.prize_order(p_event uuid, p_ids uuid[]) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.lock_open_event(p_event);
begin
  if (select count(*) from public.prizes p where p.event_id = p_event and p.kind in ('normal', 'bonus')) <> coalesce(cardinality(p_ids), 0)
     or (select count(distinct x) from unnest(p_ids) x) <> coalesce(cardinality(p_ids), 0)
     or exists (select 1 from unnest(p_ids) x where not exists (select 1 from public.prizes p where p.id = x and p.event_id = p_event and p.kind in ('normal', 'bonus'))) then
    raise exception 'fafa:prize_not_found';
  end if;
  update public.prizes p set position = o.n
    from unnest(p_ids) with ordinality as o(id, n) where p.id = o.id and p.event_id = p_event;
end $$;

-- 控台 -------------------------------------------------------------------------
create or replace function app.live_draw_board(p_event uuid, p_user uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
begin
  perform app.auto_open_checkin(p_event);
  return (select jsonb_build_object(
    'epoch', e.control_epoch, 'status', e.status, 'pending', app.pending_draw(p_event),
    'prizes', coalesce((select jsonb_agg(app.prize_view(p, false) order by p.position, p.created_at, p.id)
                        from public.prizes p where p.event_id = p_event and p.kind in ('normal', 'bonus')), '[]'::jsonb))
    from public.events e where e.id = p_event);
end $$;

-- 選一個獎項準備抽。p_redraw：這一輪是補作廢空出來的缺額。
drop function app.live_draw_select(uuid, uuid, uuid);
create function app.live_draw_select(p_event uuid, p_user uuid, p_prize uuid, p_redraw boolean) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  v_prize public.prizes;
  v jsonb;
begin
  if app.pending_draw(p_event) is not null then raise exception 'fafa:draw_pending'; end if;
  select * into v_prize from public.prizes p where p.id = p_prize and p.event_id = p_event and p.kind in ('normal', 'bonus');
  if not found then raise exception 'fafa:prize_not_found'; end if;
  v := app.prize_view(v_prize, true);
  if coalesce(p_redraw, false) then
    if (v->>'vacant')::integer < 1 then raise exception 'fafa:no_vacancy'; end if;
    v := v || jsonb_build_object('next', v->'nextRedraw');
  end if;
  return v || jsonb_build_object('base', app.last_draw_seq(p_event), 'redraw', coalesce(p_redraw, false));
end $$;

-- 開始抽獎（一般的一輪，或重抽）。和 T08 相同：獎池、抽選、寫入都在這一筆交易裡，回傳的內容不含得獎者。
-- p_redraw 只決定「這一輪補的是缺額」（抽幾位、畫面與清冊怎麼標示），不能影響抽到誰。
drop function app.draw_start(uuid, uuid, uuid, integer, uuid, integer, integer);
create function app.draw_start(p_event uuid, p_user uuid, p_prize uuid, p_epoch integer, p_request uuid, p_version integer, p_expect integer, p_redraw boolean) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  v_redraw boolean := coalesce(p_redraw, false);
  v_status text;
  v_epoch integer;
  v_prize public.prizes;
  v_draw public.draws;
  v_left integer;
  v_vacant integer;
  v_count integer;
  v_pool uuid[];
  v_picked uuid[];
  v_sample jsonb;
begin
  if p_request is null or p_epoch is null then raise exception 'fafa:bad_option'; end if;
  -- 鎖的順序固定是「活動 → 抽獎鎖」
  select e.status, e.control_epoch into v_status, v_epoch from public.events e where e.id = p_event for share;
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_event::text, 0));

  select * into v_draw from public.draws d where d.event_id = p_event and d.request_id = p_request;
  if found then
    -- 同一個編號只能是同一個獎項的那一次
    -- 同一個編號只能是同一個獎項、同一種（一般或重抽）的那一次
    if v_draw.prize_id is distinct from p_prize or v_draw.kind <> (case when v_redraw then 'redraw' else 'draw' end) then raise exception 'fafa:request_conflict'; end if;
    return jsonb_build_object('draw', v_draw.id, 'seq', v_draw.seq, 'round', v_draw.round, 'count', v_draw.count,
      'pool', v_draw.pool_size, 'prize', app.draw_prize_view(v_draw), 'sample', '[]'::jsonb, 'repeat', true, 'redraw', v_draw.kind = 'redraw',
      'state', (select x.action from public.draw_actions x where x.draw_id = v_draw.id));
  end if;

  -- 這個編號已經用在加碼或指定頒獎
  if exists (select 1 from public.prizes p where p.event_id = p_event and p.request_id = p_request) then raise exception 'fafa:request_conflict'; end if;
  if v_status = 'draft' then raise exception 'fafa:draw_not_open'; end if;
  if v_status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  if v_epoch <> p_epoch then raise exception 'fafa:control_lost'; end if;
  if app.pending_draw(p_event) is not null then raise exception 'fafa:draw_pending'; end if;

  select * into v_prize from public.prizes p where p.id = p_prize and p.event_id = p_event and p.kind in ('normal', 'bonus');
  if not found then raise exception 'fafa:prize_not_found'; end if;
  v_left := v_prize.quantity - (select count(*) from app.valid_winners(p_event) v where v.prize_id = p_prize);
  v_vacant := app.prize_vacancies(p_prize);
  if v_redraw and v_vacant < 1 then raise exception 'fafa:no_vacancy'; end if;
  if v_left <= 0 then raise exception 'fafa:prize_exhausted'; end if;
  -- 作廢空出來的缺額只能用重抽補（才會標明是重抽）
  if not v_redraw and v_left - v_vacant <= 0 then raise exception 'fafa:redraw_needed'; end if;

  select coalesce(array_agg(x order by x), '{}') into v_pool from app.prize_pool(p_event, v_prize.rules, p_prize) x;
  if cardinality(v_pool) = 0 then raise exception 'fafa:pool_empty'; end if;
  v_count := least(case when v_redraw then least(v_vacant, v_left, 300) else least(v_prize.per_draw, v_left - v_vacant) end, cardinality(v_pool));
  if p_version is null or p_expect is null or v_prize.version <> p_version or v_count <> p_expect then raise exception 'fafa:draw_changed'; end if;

  v_picked := app.pick_random(v_pool, v_count);

  insert into public.draws (org_id, event_id, prize_id, round, request_id, count, pool_size, pool_hash, rules, rng, actor_user_id, control_epoch, kind)
    values (v_org, p_event, p_prize,
            (select coalesce(max(d.round), 0) + 1 from public.draws d where d.prize_id = p_prize),
            p_request, v_count, cardinality(v_pool), app.pool_fingerprint(v_pool),
            jsonb_build_object('prize', jsonb_build_object('name', v_prize.name, 'quantity', v_prize.quantity, 'perDraw', v_prize.per_draw,
                                                           'kind', v_prize.kind, 'provider', v_prize.provider, 'value', v_prize.value,
                                                           'animation', v_prize.animation, 'version', v_prize.version,
                                                           'image', (select i.hash from public.prize_images i where i.prize_id = p_prize)),
                               'rules', v_prize.rules)
              -- 重抽：記下這一輪補的是哪幾位被作廢的得獎者空出來的缺額（照作廢的先後，前面補過的不算）
              || case when v_redraw then jsonb_build_object('redrawFor', (
                   select coalesce(jsonb_agg(q.winner_id order by q.id), '[]'::jsonb) from (
                     select v.winner_id, v.id from public.winner_actions v join public.winners w on w.id = v.winner_id
                     where w.prize_id = p_prize and v.action = 'void' and not app.draw_cancelled(w.draw_id)
                     order by v.id
                     offset (select coalesce(sum(d.count), 0) from public.draws d where d.prize_id = p_prize and d.kind = 'redraw' and not app.draw_cancelled(d.id))
                     limit v_count) q)) else '{}'::jsonb end,
            'pgcrypto.gen_random_bytes', p_user, v_epoch, case when v_redraw then 'redraw' else 'draw' end)
    returning * into v_draw;
  insert into public.winners (draw_id, org_id, event_id, prize_id, attendee_id, position, name, employee_no, department, category)
    select v_draw.id, v_org, p_event, p_prize, a.id, o.n, a.name, a.employee_no, a.department, a.category
    from unnest(v_picked) with ordinality as o(id, n) join public.attendees a on a.id = o.id;
  if (select count(*) from public.winners w where w.draw_id = v_draw.id) <> v_count then raise exception 'fafa:draw_failed'; end if;

  -- 給動畫用的名字：從獎池另外隨機取（最多 60 個），和抽出的結果無關
  select coalesce(jsonb_agg(left(s.name, 20)), '[]'::jsonb) into v_sample
    from (select a.name from public.attendees a where a.id = any(v_pool) order by random() limit 60) s;

  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, p_user, case when v_redraw then 'draw.redraw' else 'draw.start' end,
            jsonb_build_object('draw', v_draw.id, 'prize', p_prize, 'round', v_draw.round, 'count', v_count, 'pool', cardinality(v_pool)));

  return jsonb_build_object('draw', v_draw.id, 'seq', v_draw.seq, 'round', v_draw.round, 'count', v_count,
    'pool', cardinality(v_pool), 'prize', app.draw_prize_view(v_draw), 'sample', v_sample, 'repeat', false, 'redraw', v_redraw, 'state', null);
end $$;

-- 揭曉：多寫一筆紀錄，這時才把得獎者交出去。重複揭曉回傳同樣的內容（含之後的作廢標記）。
create or replace function app.draw_reveal(p_event uuid, p_user uuid, p_draw uuid, p_epoch integer) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  v_epoch integer;
  v_draw public.draws;
  v_action text;
begin
  select e.control_epoch into v_epoch from public.events e where e.id = p_event for share;
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_event::text, 0));
  select * into v_draw from public.draws d where d.id = p_draw and d.event_id = p_event;
  if not found then raise exception 'fafa:draw_not_found'; end if;
  select x.action into v_action from public.draw_actions x where x.draw_id = p_draw;
  if v_action = 'cancel' then raise exception 'fafa:draw_cancelled'; end if;
  if v_action is null then
    if p_epoch is null or v_epoch <> p_epoch then raise exception 'fafa:control_lost'; end if;
    insert into public.draw_actions (draw_id, org_id, event_id, action, actor_user_id, control_epoch)
      values (p_draw, v_org, p_event, 'reveal', p_user, v_epoch);
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (v_org, p_event, p_user, 'draw.reveal', jsonb_build_object('draw', p_draw, 'prize', v_draw.prize_id, 'round', v_draw.round));
  end if;
  return app.draw_revealed_view(v_draw);
end $$;

-- 整輪取消：只有還沒揭曉的抽獎能取消。這時沒有人看過名單，取消的回應也不含名單。
-- 回傳這個獎項現在的樣子（讓控台與舞台回到「準備抽」；取消的是重抽，就回到重抽的準備畫面）。取消過的再取消一次，回傳同樣的內容。
create function app.draw_cancel(p_event uuid, p_user uuid, p_draw uuid, p_epoch integer) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  v_epoch integer;
  v_draw public.draws;
  v_action text;
  v_prize public.prizes;
  v jsonb;
  v_redraw boolean;
  v_repeat boolean;
begin
  select e.control_epoch into v_epoch from public.events e where e.id = p_event for share;
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_event::text, 0));
  select * into v_draw from public.draws d where d.id = p_draw and d.event_id = p_event;
  if not found then raise exception 'fafa:draw_not_found'; end if;
  select x.action into v_action from public.draw_actions x where x.draw_id = p_draw;
  if v_action = 'reveal' then raise exception 'fafa:draw_revealed'; end if;
  -- repeat：這一輪之前就取消了，這次是重送
  v_repeat := v_action is not null;
  if v_action is null then
    if p_epoch is null or v_epoch <> p_epoch then raise exception 'fafa:control_lost'; end if;
    insert into public.draw_actions (draw_id, org_id, event_id, action, actor_user_id, control_epoch)
      values (p_draw, v_org, p_event, 'cancel', p_user, v_epoch);
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (v_org, p_event, p_user, 'draw.cancel', jsonb_build_object('draw', p_draw, 'prize', v_draw.prize_id, 'round', v_draw.round, 'count', v_draw.count));
  end if;
  select * into v_prize from public.prizes p where p.id = v_draw.prize_id;
  -- 另外有別的抽獎還沒揭曉時不算符合人數（理由同 prize_list）
  -- stale：這是很久以前那次取消的重送，之後已經有別的抽獎了；呼叫端不該再動舞台
  v := app.prize_view(v_prize, app.pending_draw(p_event) is null);
  v_redraw := v_draw.kind = 'redraw' and (v->>'vacant')::integer > 0;
  if v_redraw then v := v || jsonb_build_object('next', v->'nextRedraw'); end if;
  return v
    || jsonb_build_object('base', v_draw.seq, 'draw', p_draw, 'redraw', v_redraw, 'repeat', v_repeat,
                          'stale', app.pending_draw(p_event) is not null or app.last_draw_seq(p_event) > v_draw.seq);
end $$;

-- 作廢一位已經揭曉的得獎者。原本的得獎紀錄不動，多寫一筆。
-- 還沒揭曉的抽獎不能挑人作廢（這時連控台都不知道是誰），只能整輪取消。
create function app.winner_void(p_event uuid, p_user uuid, p_winner uuid, p_epoch integer, p_reason text, p_return boolean) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  v_status text;
  v_epoch integer;
  v_winner public.winners;
  v_draw public.draws;
begin
  if p_reason is null or p_reason not in ('absent', 'declined', 'ineligible', 'mistake') or p_return is null then raise exception 'fafa:bad_option'; end if;
  select e.status, e.control_epoch into v_status, v_epoch from public.events e where e.id = p_event for share;
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_event::text, 0));
  select * into v_winner from public.winners w where w.id = p_winner and w.event_id = p_event;
  if not found then raise exception 'fafa:winner_not_found'; end if;
  select * into v_draw from public.draws d where d.id = v_winner.draw_id;
  -- 沒揭曉、或已經整輪取消的抽獎：對外都當成「沒有這位得獎者」，不透露這個編號存不存在
  if not exists (select 1 from public.draw_actions x where x.draw_id = v_draw.id and x.action = 'reveal') then raise exception 'fafa:winner_not_found'; end if;
  if not app.winner_voided(p_winner) then
    if v_status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
    if p_epoch is null or v_epoch <> p_epoch then raise exception 'fafa:control_lost'; end if;
    insert into public.winner_actions (winner_id, org_id, event_id, action, reason, return_to_pool, actor_user_id, control_epoch)
      values (p_winner, v_org, p_event, 'void', p_reason, p_return, p_user, v_epoch);
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (v_org, p_event, p_user, 'winner.void',
              jsonb_build_object('winner', p_winner, 'draw', v_draw.id, 'prize', v_draw.prize_id, 'reason', p_reason, 'returnToPool', p_return));
  end if;
  return app.draw_revealed_view(v_draw);
end $$;

-- 一個獎項已經揭曉的各輪與得獎者（控台用來找要作廢的人）。還沒揭曉、已取消的不在裡面。
create function app.live_prize_winners(p_event uuid, p_user uuid, p_prize uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  v_base jsonb;
begin
  -- 獎項現在的樣子只算一次，每一輪共用（一個獎項可能有幾百輪）
  select app.prize_view(p, false) into v_base from public.prizes p where p.id = p_prize and p.event_id = p_event;
  if v_base is null then raise exception 'fafa:prize_not_found'; end if;
  return jsonb_build_object('rounds', coalesce((
    select jsonb_agg(app.draw_revealed_rows(d, app.draw_prize_snapshot(d, v_base)) order by d.seq)
    from public.draws d where d.prize_id = p_prize and d.event_id = p_event
      and exists (select 1 from public.draw_actions x where x.draw_id = d.id and x.action = 'reveal')), '[]'::jsonb));
end $$;

-- 現場加碼：控台當場新增一個獎項，馬上可以抽。p_repeat：中過獎的人也可以抽。
-- 同一個 p_request 再送一次回傳同一個獎項，不會多建。
create function app.live_bonus_create(p_event uuid, p_user uuid, p_epoch integer, p_request uuid, p_name text, p_quantity integer, p_provider text, p_repeat boolean) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  v_status text;
  v_epoch integer;
  v_prize public.prizes;
  v_name text := btrim(coalesce(p_name, ''));
  v_provider text := nullif(btrim(coalesce(p_provider, '')), '');
  v_body jsonb;
  v_stale boolean := false;
begin
  if p_request is null or p_epoch is null then raise exception 'fafa:bad_option'; end if;
  if char_length(v_name) not between 1 and 60 or p_quantity is null or p_quantity not between 1 and 5000
     or char_length(coalesce(v_provider, 'x')) > 60 then raise exception 'fafa:bad_prize'; end if;
  v_body := jsonb_build_object('name', v_name, 'quantity', p_quantity, 'provider', v_provider, 'repeat', coalesce(p_repeat, false));
  select e.status, e.control_epoch into v_status, v_epoch from public.events e where e.id = p_event for share;
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_event::text, 0));
  select * into v_prize from public.prizes p where p.event_id = p_event and p.request_id = p_request;
  if found then
    -- 同一個編號、內容也一樣才是重送
    if v_prize.kind <> 'bonus' or v_prize.request_body is distinct from v_body then raise exception 'fafa:request_conflict'; end if;
    -- 重送到的時候已經有抽獎在進行、或這個獎項建立之後已經抽過別的：不該再把舞台換回這個獎項的準備畫面
    v_stale := app.pending_draw(p_event) is not null
      or exists (select 1 from public.draws d where d.event_id = p_event and d.started_at > v_prize.created_at);
  else
    if exists (select 1 from public.draws d where d.event_id = p_event and d.request_id = p_request) then raise exception 'fafa:request_conflict'; end if;
    if v_status = 'draft' then raise exception 'fafa:draw_not_open'; end if;
    if v_status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
    if v_epoch <> p_epoch then raise exception 'fafa:control_lost'; end if;
    if app.pending_draw(p_event) is not null then raise exception 'fafa:draw_pending'; end if;
    if (select count(*) from public.prizes p where p.event_id = p_event and p.kind in ('normal', 'bonus')) >= 100 then raise exception 'fafa:too_many_prizes'; end if;
    insert into public.prizes (org_id, event_id, name, quantity, per_draw, provider, kind, animation, rules, position, request_id, request_body)
      values (v_org, p_event, v_name, p_quantity, least(p_quantity, 300), v_provider, 'bonus', 'slot',
              jsonb_build_object('requireEligible', true, 'categories', '[]'::jsonb, 'departments', '[]'::jsonb, 'tags', '[]'::jsonb,
                                 'hiredOnOrBefore', null, 'requireCheckedIn', true, 'excludeWinners', not coalesce(p_repeat, false)),
              (select coalesce(max(p.position), 0) + 1 from public.prizes p where p.event_id = p_event), p_request, v_body)
      returning * into v_prize;
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (v_org, p_event, p_user, 'prize.bonus', jsonb_build_object('prize', v_prize.id, 'quantity', p_quantity));
  end if;
  return app.prize_view(v_prize, app.pending_draw(p_event) is null) || jsonb_build_object('base', app.last_draw_seq(p_event), 'redraw', false, 'stale', v_stale);
end $$;

-- 指定頒獎 ---------------------------------------------------------------------
-- 找人（姓名、員工編號、部門）。只給控台用來選指定頒獎的對象。
create function app.live_attendee_search(p_event uuid, p_user uuid, p_q text) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  v_key text := app.norm_key(left(coalesce(p_q, ''), 50));
  v_like text;
begin
  if v_key = '' then return jsonb_build_object('rows', '[]'::jsonb, 'more', false); end if;
  v_like := '%' || replace(replace(replace(v_key, '\', '\\'), '%', '\%'), '_', '\_') || '%';
  return (
    with hit as (
      select a.id, a.name, a.department, a.employee_no,
             row_number() over (order by (app.norm_key(a.employee_no) = v_key) desc, (app.norm_key(a.name) = v_key) desc, a.short_id) as rn
      from public.attendees a
      where a.event_id = p_event
        and (app.norm_key(a.name) like v_like or app.norm_key(a.employee_no) like v_like or app.norm_key(a.department) like v_like)
      order by rn limit 11)
    select jsonb_build_object(
      'rows', coalesce(jsonb_agg(jsonb_build_object('id', hit.id, 'name', hit.name, 'department', hit.department, 'employeeNo', hit.employee_no) order by hit.rn)
                       filter (where hit.rn <= 10), '[]'::jsonb),
      'more', count(*) > 10)
    from hit);
end $$;

-- 指定頒獎：把一個獎直接頒給指定的人。這不是抽獎：紀錄的類型是「指定」（draws.kind、prizes.kind 都是 assigned），
-- 亂數來源欄位寫明沒有使用亂數；舞台與清冊都標明「指定」。
-- 指定頒獎不算「中過獎」：得到的人之後仍然可以參加抽獎。
create function app.award_assign(p_event uuid, p_user uuid, p_epoch integer, p_request uuid, p_name text, p_provider text, p_value integer, p_attendee uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  v_status text;
  v_epoch integer;
  v_prize public.prizes;
  v_draw public.draws;
  v_name text := btrim(coalesce(p_name, ''));
  v_provider text := nullif(btrim(coalesce(p_provider, '')), '');
  v_body jsonb;
begin
  if p_request is null or p_epoch is null or p_attendee is null then raise exception 'fafa:bad_option'; end if;
  if char_length(v_name) not between 1 and 60 or char_length(coalesce(v_provider, 'x')) > 60
     or coalesce(p_value, 0) not between 0 and 100000000 then raise exception 'fafa:bad_prize'; end if;
  v_body := jsonb_build_object('name', v_name, 'provider', v_provider, 'value', p_value, 'attendee', p_attendee);
  select e.status, e.control_epoch into v_status, v_epoch from public.events e where e.id = p_event for share;
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_event::text, 0));

  select * into v_draw from public.draws d where d.event_id = p_event and d.request_id = p_request;
  if found then
    -- 同一個編號、內容（獎項、提供者、價值、頒給誰）也一樣才是重送
    if v_draw.kind <> 'assigned'
       or (select p.request_body from public.prizes p where p.id = v_draw.prize_id) is distinct from v_body then
      raise exception 'fafa:request_conflict';
    end if;
    return app.draw_revealed_view(v_draw);
  end if;
  -- 這個編號已經用在加碼
  if exists (select 1 from public.prizes p where p.event_id = p_event and p.request_id = p_request) then raise exception 'fafa:request_conflict'; end if;

  if v_status = 'draft' then raise exception 'fafa:draw_not_open'; end if;
  if v_status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  if v_epoch <> p_epoch then raise exception 'fafa:control_lost'; end if;
  if app.pending_draw(p_event) is not null then raise exception 'fafa:draw_pending'; end if;
  if not exists (select 1 from public.attendees a where a.id = p_attendee and a.event_id = p_event) then raise exception 'fafa:attendee_not_found'; end if;
  if (select count(*) from public.prizes p where p.event_id = p_event and p.kind = 'assigned') >= 300 then raise exception 'fafa:too_many_prizes'; end if;

  insert into public.prizes (org_id, event_id, name, quantity, per_draw, provider, value, kind, animation, rules, position, request_id, request_body)
    values (v_org, p_event, v_name, 1, 1, v_provider, p_value, 'assigned', 'slot',
            jsonb_build_object('requireEligible', false, 'categories', '[]'::jsonb, 'departments', '[]'::jsonb, 'tags', '[]'::jsonb,
                               'hiredOnOrBefore', null, 'requireCheckedIn', false, 'excludeWinners', false),
            (select coalesce(max(p.position), 0) + 1 from public.prizes p where p.event_id = p_event), p_request, v_body)
    returning * into v_prize;
  insert into public.draws (org_id, event_id, prize_id, round, request_id, count, pool_size, pool_hash, rules, rng, actor_user_id, control_epoch, kind)
    values (v_org, p_event, v_prize.id, 1, p_request, 1, 1, app.pool_fingerprint(array[p_attendee]),
            jsonb_build_object('prize', jsonb_build_object('name', v_prize.name, 'quantity', 1, 'perDraw', 1, 'kind', 'assigned',
                                                           'provider', v_prize.provider, 'value', v_prize.value, 'animation', 'slot', 'version', 1, 'image', null),
                               'assigned', true),
            'none (assigned)', p_user, v_epoch, 'assigned')
    returning * into v_draw;
  insert into public.winners (draw_id, org_id, event_id, prize_id, attendee_id, position, name, employee_no, department, category)
    select v_draw.id, v_org, p_event, v_prize.id, a.id, 1, a.name, a.employee_no, a.department, a.category
    from public.attendees a where a.id = p_attendee;
  insert into public.draw_actions (draw_id, org_id, event_id, action, actor_user_id, control_epoch)
    values (v_draw.id, v_org, p_event, 'reveal', p_user, v_epoch);
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, p_user, 'award.assign', jsonb_build_object('draw', v_draw.id, 'prize', v_prize.id, 'attendee', p_attendee));
  return app.draw_revealed_view(v_draw);
end $$;

-- 權限 -----------------------------------------------------------------------
revoke all on function
  app.draw_cancelled(uuid), app.winner_voided(uuid), app.prize_vacancies(uuid), app.prize_pool(uuid, jsonb, uuid),
  app.draw_revealed_view(public.draws), app.draw_revealed_rows(public.draws, jsonb), app.draw_prize_snapshot(public.draws, jsonb),
  app.live_draw_select(uuid, uuid, uuid, boolean),
  app.draw_start(uuid, uuid, uuid, integer, uuid, integer, integer, boolean), app.draw_cancel(uuid, uuid, uuid, integer),
  app.winner_void(uuid, uuid, uuid, integer, text, boolean), app.live_prize_winners(uuid, uuid, uuid),
  app.live_bonus_create(uuid, uuid, integer, uuid, text, integer, text, boolean), app.live_attendee_search(uuid, uuid, text),
  app.award_assign(uuid, uuid, integer, uuid, text, text, integer, uuid)
  from public, anon, authenticated;
grant execute on function
  app.live_draw_select(uuid, uuid, uuid, boolean), app.draw_start(uuid, uuid, uuid, integer, uuid, integer, integer, boolean),
  app.draw_cancel(uuid, uuid, uuid, integer), app.winner_void(uuid, uuid, uuid, integer, text, boolean), app.live_prize_winners(uuid, uuid, uuid),
  app.live_bonus_create(uuid, uuid, integer, uuid, text, integer, text, boolean), app.live_attendee_search(uuid, uuid, text),
  app.award_assign(uuid, uuid, integer, uuid, text, text, integer, uuid)
  to fafa_app;
