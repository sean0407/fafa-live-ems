-- 驗收對照補的缺口（2026-12-22）：
-- 1. 複製活動要帶獎項與題庫（AC-PLT-13）：原本只帶設定與主視覺。做法和彩排分身相同，抽成 app.copy_setup 共用。
-- 2. 離線期間選「全部名單都算已到」要記進規則快照（AC-OFF-02）：draws.rules 多一個 attendance（all／synced）。
--    只影響之後補傳的紀錄；以前補傳的可以從 control_records.data 的 source 查到。
-- 3. 控台要看得到目前連線人數（AC-LIV-04）：app.live_shards 回傳這場有幾個連線分片，人數由 API 問各分片。
-- 回滾：把 copy_event、rehearsal_start 換回 20261224000022 的版本、control_apply 換回 20261220000018 的版本，再 drop function app.copy_setup(uuid, uuid), app.live_shards(uuid, uuid)。

-- 把一場活動後台設定的獎項與題庫（含圖片）帶到同公司的另一場。複製活動與開始彩排共用；只在伺服器函式裡呼叫。
create function app.copy_setup(p_from uuid, p_to uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_new uuid;
  r record;
  q record;
begin
  -- 獎項：只複製後台設定的；現場加碼、指定頒獎、問答名次的獎是那一場現場產生的，不帶過去
  for r in select * from public.prizes p where p.event_id = p_from and p.kind = 'normal' order by p.position, p.created_at, p.id loop
    insert into public.prizes (org_id, event_id, name, quantity, per_draw, position, provider, value, kind, animation, rules, prize_type, value_basis)
      values (r.org_id, p_to, r.name, r.quantity, r.per_draw, r.position, r.provider, r.value, r.kind, r.animation, r.rules, r.prize_type, r.value_basis)
      returning id into v_new;
    insert into public.prize_images (prize_id, org_id, event_id, content_type, bytes, hash)
      select v_new, i.org_id, p_to, i.content_type, i.bytes, i.hash from public.prize_images i where i.prize_id = r.id;
  end loop;

  for r in select * from public.quizzes z where z.event_id = p_from order by z.position, z.created_at, z.id loop
    insert into public.quizzes (org_id, event_id, name, position) values (r.org_id, p_to, r.name, r.position) returning id into v_new;
    for q in select * from public.questions x where x.quiz_id = r.id order by x.position loop
      with made as (
        insert into public.questions (org_id, event_id, quiz_id, position, kind, text, options, answer, time_limit, points)
          values (q.org_id, p_to, v_new, q.position, q.kind, q.text, q.options, q.answer, q.time_limit, q.points)
          returning id)
      insert into public.question_images (question_id, org_id, event_id, content_type, bytes, hash)
        select made.id, i.org_id, p_to, i.content_type, i.bytes, i.hash from made join public.question_images i on i.question_id = q.id;
    end loop;
  end loop;
end $$;
revoke all on function app.copy_setup(uuid, uuid) from public, anon, authenticated, fafa_app;

create or replace function app.copy_event(p_event uuid, p_code text, p_name text, p_date date) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v_id uuid;
begin
  insert into public.events (org_id, code, name, event_date, settings, primary_color, theme, walk_in_lottery, self_checkin, welcome_names, copied_from)
  select e.org_id, p_code, p_name, p_date, e.settings, e.primary_color, e.theme, e.walk_in_lottery, e.self_checkin, e.welcome_names, e.id
    from public.events e where e.id = p_event and e.org_id = v_org
  returning id into v_id;
  if v_id is null then raise exception 'fafa:event_not_found'; end if;
  insert into public.event_assets (event_id, org_id, kind, content_type, bytes, hash)
    select v_id, a.org_id, a.kind, a.content_type, a.bytes, a.hash
    from public.event_assets a where a.event_id = p_event and a.org_id = v_org and a.kind <> 'seatmap';
  perform app.copy_setup(p_event, v_id);
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, v_id, app.current_user_id(), 'event.copy', jsonb_build_object('from_event', p_event));
  return v_id;
end $$;

create or replace function app.rehearsal_start(p_event uuid, p_code text, p_all_here boolean) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  e public.events;
  v_id uuid;
begin
  if v_org is null then raise exception 'fafa:not_member'; end if;
  select * into e from public.events where id = p_event and org_id = v_org for update;
  if e.id is null then raise exception 'fafa:event_not_found'; end if;
  if e.rehearsal_of is not null then raise exception 'fafa:is_rehearsal'; end if;
  if e.status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  select x.id into v_id from public.events x where x.rehearsal_of = p_event;
  if v_id is not null then return jsonb_build_object('id', v_id, 'created', false); end if;

  insert into public.events (org_id, code, name, event_date, starts_at, activated_at, attendee_limit, settings, primary_color, theme,
                             walk_in_lottery, self_checkin, welcome_names, short_id_seq, rehearsal_of)
    -- 名稱加上「【彩排】」：匯出的清冊、手機頁、報到站、後台標題都用活動名稱，這樣每個地方都看得出是彩排
    values (e.org_id, p_code, left('【彩排】' || e.name, 100), e.event_date, e.starts_at, e.activated_at, e.attendee_limit, e.settings, e.primary_color, e.theme,
            e.walk_in_lottery, e.self_checkin, e.welcome_names, e.short_id_seq, e.id)
    returning id into v_id;

  insert into public.attendees (org_id, event_id, short_id, employee_no, name, department, table_label, category, source,
                                lottery_eligible, hire_date, diet, tags, note)
    select a.org_id, v_id, a.short_id, a.employee_no, a.name, a.department, a.table_label, a.category, a.source,
           a.lottery_eligible, a.hire_date, a.diet, a.tags, a.note
    from public.attendees a where a.event_id = p_event;

  insert into public.event_assets (event_id, org_id, kind, content_type, bytes, hash)
    select v_id, s.org_id, s.kind, s.content_type, s.bytes, s.hash from public.event_assets s where s.event_id = p_event;

  perform app.copy_setup(p_event, v_id);

  -- 彩排一開始就開放報到（分片數和正式的同一個算法）
  perform app.open_checkin(v_id);
  if coalesce(p_all_here, false) then
    insert into public.checkin_events (id, org_id, event_id, attendee_id, kind, method, station_id, occurred_at)
      select gen_random_uuid(), a.org_id, v_id, a.id, 'checkin', 'search', null, clock_timestamp()
      from public.attendees a where a.event_id = v_id;
  end if;

  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'rehearsal.start', jsonb_build_object('all_here', coalesce(p_all_here, false)));
  return jsonb_build_object('id', v_id, 'created', true);
end $$;

-- 和 20261220000018 相同，只多了 attendance
create or replace function app.control_apply(p_org uuid, p_event uuid, p_user uuid, p_device text, p_kind text, p_epoch integer,
  p_at timestamptz, d jsonb, p_trusted boolean) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_prize public.prizes;
  v_draw public.draws;
  v_action text;
  v_winner public.winners;
  v_claim public.prize_claims;
  v_round integer;
  v_name text;
  v_provider text;
  w jsonb;
  i integer := 0;
begin
  if p_kind = 'draw' then
    -- 同一筆已經入帳過（同活動、同一台離線抽的）就略過；編號在別的地方用過是假的或撞號，不收
    if exists (select 1 from public.draws x where x.id = (d->>'draw')::uuid) then
      if exists (select 1 from public.draws x where x.id = (d->>'draw')::uuid and x.event_id = p_event and x.source = 'offline' and x.device = p_device) then return; end if;
      raise exception 'id_conflict';
    end if;
    select * into v_prize from public.prizes p where p.id = (d->>'prize')::uuid and p.event_id = p_event;
    if not found then raise exception 'no_prize'; end if;
    if jsonb_typeof(d->'winners') is distinct from 'array' or jsonb_array_length(d->'winners') <> (d->>'count')::integer
       or (d->>'count')::integer not between 1 and 300 then raise exception 'bad_draw'; end if;
    if exists (select 1 from public.draws x where x.event_id = p_event and x.request_id = (d->>'request')::uuid) then raise exception 'request_used'; end if;
    -- 輪次：當時記的那一輪如果線上已經用掉了，排到後面（名額有沒有超出另外對帳）
    v_round := (d->>'round')::integer;
    if v_round is null or v_round < 1 or exists (select 1 from public.draws x where x.prize_id = v_prize.id and x.round = v_round) then
      select coalesce(max(x.round), 0) + 1 into v_round from public.draws x where x.prize_id = v_prize.id;
    end if;
    insert into public.draws (id, org_id, event_id, prize_id, round, request_id, count, pool_size, pool_hash, rules, rng, source, device,
                              actor_user_id, control_epoch, started_at, kind)
      values ((d->>'draw')::uuid, p_org, p_event, v_prize.id, v_round, (d->>'request')::uuid, (d->>'count')::integer,
              greatest((d->>'pool')::integer, (d->>'count')::integer), d->>'poolHash',
              -- 和線上抽獎同一個格式：當時的獎項快照、規則；重抽記下補的是哪幾位被作廢的人（照作廢的先後，前面補過的不算）
              jsonb_build_object('prize', jsonb_build_object('name', coalesce(d->'snap'->>'name', v_prize.name), 'quantity', v_prize.quantity,
                                   'perDraw', v_prize.per_draw, 'kind', v_prize.kind, 'provider', v_prize.provider, 'value', v_prize.value,
                                   'animation', coalesce(d->'snap'->>'animation', v_prize.animation), 'version', v_prize.version,
                                   'image', (select i.hash from public.prize_images i where i.prize_id = v_prize.id)),
                                 -- 規則只收格式正確的，不然用獎項現在的
                                 'rules', case when app.rules_ok(d->'rules') then d->'rules' else v_prize.rules end)
                -- 離線期間抽獎用的報到資料：all＝全部名單都算已到（放寬了「已報到才抽得到」），synced＝已同步的報到
                || case when d->>'source' in ('all', 'synced') then jsonb_build_object('attendance', d->>'source') else '{}'::jsonb end
                || case when (d->>'redraw')::boolean then jsonb_build_object('redrawFor', (
                     select coalesce(jsonb_agg(q.winner_id order by q.id), '[]'::jsonb) from (
                       select v.winner_id, v.id from public.winner_actions v join public.winners w on w.id = v.winner_id
                       where w.prize_id = v_prize.id and v.action = 'void' and not app.draw_cancelled(w.draw_id)
                       order by v.id
                       offset (select coalesce(sum(x.count), 0) from public.draws x where x.prize_id = v_prize.id and x.kind = 'redraw' and not app.draw_cancelled(x.id))
                       limit (d->>'count')::integer) q)) else '{}'::jsonb end,
              left(coalesce(d->>'rng', 'crypto.getRandomValues'), 60), 'offline', p_device, p_user, p_epoch, p_at,
              case when (d->>'redraw')::boolean then 'redraw' else 'draw' end);
    for w in select * from jsonb_array_elements(d->'winners') loop
      i := i + 1;
      insert into public.winners (id, draw_id, org_id, event_id, prize_id, attendee_id, position, name, employee_no, department, category, created_at)
        values ((w->>'id')::uuid, (d->>'draw')::uuid, p_org, p_event, v_prize.id, (w->>'a')::uuid, i,
                left(w->>'n', 100), left(w->>'e', 60), nullif(left(w->>'d', 60), ''),
                (select a.category from public.attendees a where a.id = (w->>'a')::uuid and a.event_id = p_event), p_at);
    end loop;

  elsif p_kind in ('reveal', 'cancel') then
    select * into v_draw from public.draws x where x.id = (d->>'draw')::uuid and x.event_id = p_event;
    if not found then raise exception 'no_draw'; end if;
    -- 離線只能揭曉、取消這台自己離線抽的（線上抽的、別台抽的不動）
    if v_draw.source <> 'offline' or v_draw.device is distinct from p_device then raise exception 'not_own'; end if;
    select a.action into v_action from public.draw_actions a where a.draw_id = v_draw.id;
    if found then
      if v_action = p_kind then return; end if;
      raise exception 'draw_settled';
    end if;
    insert into public.draw_actions (draw_id, org_id, event_id, action, actor_user_id, control_epoch, at, reason)
      values (v_draw.id, p_org, p_event, p_kind, p_user, p_epoch, p_at,
              case when p_kind = 'cancel' then case when d->>'reason' in ('mistake', 'rehearsal', 'host', 'other') then d->>'reason' else 'other' end end);

  elsif p_kind = 'void' then
    select * into v_winner from public.winners x where x.id = (d->>'winner')::uuid and x.event_id = p_event;
    if not found then raise exception 'no_winner'; end if;
    if not app.draw_is_revealed(v_winner.draw_id) then raise exception 'not_revealed'; end if;
    if not p_trusted and not app.control_own_winner(v_winner.id, p_device) then raise exception 'stale'; end if;
    if app.winner_voided(v_winner.id) then return; end if;
    if d->>'reason' not in ('absent', 'declined', 'ineligible', 'mistake') then raise exception 'bad_reason'; end if;
    insert into public.winner_actions (winner_id, org_id, event_id, action, reason, return_to_pool, actor_user_id, control_epoch, at)
      values (v_winner.id, p_org, p_event, 'void', d->>'reason', coalesce((d->>'returnToPool')::boolean, false), p_user, p_epoch, p_at);

  elsif p_kind = 'bonus' then
    if exists (select 1 from public.prizes p where p.id = (d->>'prize')::uuid) then
      if exists (select 1 from public.prizes p where p.id = (d->>'prize')::uuid and p.event_id = p_event and p.kind = 'bonus') then return; end if;
      raise exception 'id_conflict';
    end if;
    v_name := btrim(coalesce(d->>'name', ''));
    v_provider := nullif(btrim(coalesce(d->>'provider', '')), '');
    if exists (select 1 from public.prizes p where p.event_id = p_event and p.request_id = (d->>'request')::uuid) then raise exception 'request_used'; end if;
    insert into public.prizes (id, org_id, event_id, name, quantity, per_draw, provider, kind, animation, rules, position, request_id, request_body, created_at)
      values ((d->>'prize')::uuid, p_org, p_event, v_name, (d->>'quantity')::integer, least((d->>'quantity')::integer, 300), v_provider, 'bonus', 'slot',
              jsonb_build_object('requireEligible', true, 'categories', '[]'::jsonb, 'departments', '[]'::jsonb, 'tags', '[]'::jsonb,
                                 'hiredOnOrBefore', null, 'requireCheckedIn', true, 'excludeWinners', not coalesce((d->>'repeat')::boolean, false)),
              (select coalesce(max(p.position), 0) + 1 from public.prizes p where p.event_id = p_event), (d->>'request')::uuid,
              jsonb_build_object('name', v_name, 'quantity', (d->>'quantity')::integer, 'provider', v_provider, 'repeat', coalesce((d->>'repeat')::boolean, false)),
              p_at);

  elsif p_kind = 'claim' then
    if exists (select 1 from public.prize_claims c where c.id = (d->>'claim')::uuid) then
      if exists (select 1 from public.prize_claims c where c.id = (d->>'claim')::uuid and c.event_id = p_event and c.winner_id = (d->>'winner')::uuid) then return; end if;
      raise exception 'id_conflict';
    end if;
    select * into v_winner from public.winners x where x.id = (d->>'winner')::uuid and x.event_id = p_event;
    if not found then raise exception 'no_winner'; end if;
    if not p_trusted and not app.control_own_winner(v_winner.id, p_device) then raise exception 'stale'; end if;
    if app.winner_voided(v_winner.id) then raise exception 'winner_void'; end if;
    v_claim := app.winner_claim(v_winner.id);
    if v_claim.id is not null then raise exception 'already_claimed'; end if;
    insert into public.prize_claims (id, winner_id, org_id, event_id, kind, method, source, actor_user_id, occurred_at)
      values ((d->>'claim')::uuid, v_winner.id, p_org, p_event, 'claim', 'search', 'offline', p_user, p_at);

  elsif p_kind = 'unclaim' then
    if coalesce(d->>'claim', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then raise exception 'bad_claim'; end if;
    if exists (select 1 from public.prize_claims c where c.id = (d->>'id')::uuid) then
      if exists (select 1 from public.prize_claims c where c.id = (d->>'id')::uuid and c.event_id = p_event and c.winner_id = (d->>'winner')::uuid) then return; end if;
      raise exception 'id_conflict';
    end if;
    select * into v_winner from public.winners x where x.id = (d->>'winner')::uuid and x.event_id = p_event;
    if not found then raise exception 'no_winner'; end if;
    if not p_trusted and not app.control_own_winner(v_winner.id, p_device) then raise exception 'stale'; end if;
    v_claim := app.winner_claim(v_winner.id);
    -- 要取消的就是當時那一筆領取（之後又有別的領取就不動）
    if v_claim.id is distinct from (d->>'claim')::uuid then raise exception 'claim_changed'; end if;
    insert into public.prize_claims (id, winner_id, org_id, event_id, kind, method, source, actor_user_id, occurred_at)
      values ((d->>'id')::uuid, v_winner.id, p_org, p_event, 'cancel', 'search', 'offline', p_user, p_at);

  elsif p_kind = 'team_start' then
    if exists (select 1 from public.quiz_games g where g.id = (d->>'game')::uuid) then
      if exists (select 1 from public.quiz_games g where g.id = (d->>'game')::uuid and g.event_id = p_event and g.source = 'offline') then return; end if;
      raise exception 'id_conflict';
    end if;
    -- 離線的場次入帳時就是結束的（線上同時只能有一場進行中）；分數由 API 照每一步重算後寫入
    insert into public.quiz_games (id, org_id, event_id, quiz_id, quiz_name, mode, questions, request_id, status, actor_user_id,
                                   control_epoch, started_at, ended_at, teams, source)
      values ((d->>'game')::uuid, p_org, p_event,
              (select z.id from public.quizzes z where z.id = (d->>'quiz')::uuid and z.event_id = p_event),
              left(coalesce(nullif(d->>'name', ''), '離線問答'), 200), 'stage', d->'questions', (d->>'game')::uuid, 'ended', p_user,
              p_epoch, p_at, p_at, d->'teams', 'offline');

  elsif p_kind = 'team' then
    if not exists (select 1 from public.quiz_games g where g.id = (d->>'game')::uuid and g.event_id = p_event and g.source = 'offline') then
      raise exception 'no_game';
    end if;
  end if;
end $$;

-- 控台問連線人數用：這位使用者還能操作這場活動才回（live_org 會擋下別家公司、已移除的成員）。還沒開放報到時照目前名單人數算，和手機連線用的同一個算法。
create function app.live_shards(p_event uuid, p_user uuid) returns integer
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform app.live_org(p_event, p_user);
  return (select coalesce(e.shard_count, app.checkin_shards(e.id)) from public.events e where e.id = p_event);
end $$;
revoke all on function app.live_shards(uuid, uuid) from public, anon, authenticated;
grant execute on function app.live_shards(uuid, uuid) to fafa_app;
