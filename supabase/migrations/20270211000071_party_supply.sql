-- 支援前線（AC-GAM-07）與之後不用手機的團康遊戲：清單和題庫放在一起，用舞台模式問答的計分，所以斷線也能玩、能補傳
--
-- * quizzes.game：這份是哪個遊戲的清單；空的是一般題庫。一般題庫的列表、控台、節目流程都看不到遊戲的清單。
-- * questions.kind 多一種 task（一句話的任務，沒有選項也沒有正解）。哪種清單放哪種題目，由資料庫把關。
-- * 打開團康遊戲時放一份可以改的清單；已經有的不動。彩排與複製活動時跟著帶過去。
--
-- 上線順序：先套用這個 migration，再部署 API。舊版 API 配新的資料庫照常能用。
-- 退回：先退回舊版 API，再執行
--   delete from public.quizzes where game is not null; 再把這裡重建的函式換回前一版（各函式上一次出現的 migration），最後
--   drop trigger question_fits_bank on public.questions; drop function app.question_fits_bank(), app.party_seed(uuid);
--   alter table public.questions drop constraint questions_shape, add check (kind in ('single', 'truefalse')); alter table public.quizzes drop column game;

do $$ begin perform set_config('lock_timeout', '15s', true); end $$;
alter table public.quizzes add column game text check (game in ('supply'));
create unique index quizzes_one_per_game on public.quizzes(event_id, game) where game is not null;

-- 題型、選項、正解的檢查換成一條看得到題型的
do $$
declare r record;
begin
  for r in select conname from pg_constraint where conrelid = 'public.questions'::regclass and contype = 'c'
      and (pg_get_constraintdef(oid) ~ '\mkind\M' or pg_get_constraintdef(oid) ~ '\moptions\M') loop
    execute format('alter table public.questions drop constraint %I', r.conname);
  end loop;
end $$;
alter table public.questions add constraint questions_shape check (
  jsonb_typeof(options) = 'array' and answer >= 0 and case kind
    when 'task' then jsonb_array_length(options) = 0 and answer = 0
    when 'single' then jsonb_array_length(options) between 2 and 4 and answer < jsonb_array_length(options)
    when 'truefalse' then jsonb_array_length(options) between 2 and 4 and answer < jsonb_array_length(options)
    else false end);

create function app.question_fits_bank() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if (select case z.game when 'supply' then new.kind = 'task' else new.kind in ('single', 'truefalse') end from public.quizzes z where z.id = new.quiz_id) is not true then
    raise exception 'fafa:bad_question';
  end if;
  return new;
end $$;
create trigger question_fits_bank before insert or update of kind, quiz_id on public.questions for each row execute function app.question_fits_bank();

-- 還沒有清單的放一份常見的（只借東西，不收貴重物品）
create function app.party_seed(p_event uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare e public.events; v_id uuid;
begin
  select * into e from public.events where id = p_event;
  if e.id is null or e.status = 'readonly' or e.purged_at is not null or exists (select 1 from public.quizzes z where z.event_id = p_event and z.game = 'supply') then return; end if;
  insert into public.quizzes (org_id, event_id, name, position, game) values (e.org_id, p_event, '支援前線', 0, 'supply') returning id into v_id;
  insert into public.questions (org_id, event_id, quiz_id, position, kind, text, options, answer, time_limit, points)
    select e.org_id, p_event, v_id, x.n, 'task', x.t, '[]'::jsonb, 0, 60, 'standard'
    from unnest(array['一支口紅', '一張一百元鈔票', '三樣有公司 Logo 的東西', '五張不同的名片', '兩副眼鏡', '四支不同顏色的筆', '三張今年的發票', '一把雨傘', '兩條髮圈', '六條鞋帶']) with ordinality x(t, n);
end $$;

create or replace function app.quiz_list(p_event uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.authorized_org();
begin
  if not exists (select 1 from public.events e where e.id = p_event and e.org_id = v_org) then raise exception 'fafa:event_not_found'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', z.id, 'name', z.name, 'version', z.version,
      'questions', coalesce((select jsonb_agg(app.question_json(q) order by q.position) from public.questions q where q.quiz_id = z.id), '[]'::jsonb))
      order by z.position, z.created_at)
    from public.quizzes z where z.event_id = p_event and z.game is null), '[]'::jsonb);
end $$;

create or replace function app.quiz_save(p_event uuid, p_id uuid, p_name text, p_version integer) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.lock_open_event(p_event);
  v_name text := btrim(coalesce(p_name, ''));
  v_id uuid;
begin
  if char_length(v_name) not between 1 and 40 then raise exception 'fafa:bad_quiz'; end if;
  if p_id is null then
    if (select count(*) from public.quizzes z where z.event_id = p_event and z.game is null) >= 30 then raise exception 'fafa:too_many_quizzes'; end if;
    insert into public.quizzes (org_id, event_id, name, position)
      values (v_org, p_event, v_name, (select coalesce(max(z.position), 0) + 1 from public.quizzes z where z.event_id = p_event))
      returning id into v_id;
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (v_org, p_event, app.current_user_id(), 'quiz.create', jsonb_build_object('quiz', v_id));
    return v_id;
  end if;
  update public.quizzes z set name = v_name, version = z.version + 1, updated_at = now()
    where z.id = p_id and z.event_id = p_event and z.version = p_version
    returning z.id into v_id;
  if v_id is null then
    if exists (select 1 from public.quizzes z where z.id = p_id and z.event_id = p_event) then raise exception 'fafa:quiz_changed'; end if;
    raise exception 'fafa:quiz_not_found';
  end if;
  return v_id;
end $$;

create or replace function app.quiz_copy(p_event uuid, p_quiz uuid, p_to_event uuid) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v_name text;
  v_new uuid;
  r record;
  v_q uuid;
begin
  if not exists (select 1 from public.events e where e.id = p_event and e.org_id = v_org) then raise exception 'fafa:event_not_found'; end if;
  perform app.lock_open_event(p_to_event);
  select z.name into v_name from public.quizzes z where z.id = p_quiz and z.event_id = p_event and z.game is null;
  if not found then raise exception 'fafa:quiz_not_found'; end if;
  if (select count(*) from public.quizzes z where z.event_id = p_to_event and z.game is null) >= 30 then raise exception 'fafa:too_many_quizzes'; end if;
  if p_to_event = p_event then v_name := left(v_name, 36) || '（複本）'; end if;
  insert into public.quizzes (org_id, event_id, name, position)
    values (v_org, p_to_event, v_name, (select coalesce(max(z.position), 0) + 1 from public.quizzes z where z.event_id = p_to_event))
    returning id into v_new;
  for r in select * from public.questions q where q.quiz_id = p_quiz order by q.position loop
    insert into public.questions (org_id, event_id, quiz_id, position, kind, text, options, answer, time_limit, points)
      values (v_org, p_to_event, v_new, r.position, r.kind, r.text, r.options, r.answer, r.time_limit, r.points)
      returning id into v_q;
    insert into public.question_images (question_id, org_id, event_id, content_type, bytes, hash)
      select v_q, v_org, p_to_event, i.content_type, i.bytes, i.hash from public.question_images i where i.question_id = r.id;
  end loop;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_to_event, app.current_user_id(), 'quiz.copy', jsonb_build_object('quiz', v_new, 'from', p_quiz));
  return v_new;
end $$;

create or replace function app.live_quiz_board(p_event uuid, p_user uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.live_org(p_event, p_user);
begin
  return (select jsonb_build_object('epoch', e.control_epoch, 'status', e.status,
    'tables', coalesce(jsonb_array_length(app.table_teams(p_event)), 0),
    'tablesClash', app.table_teams(p_event) is null,
    'depts', (select count(distinct btrim(a.department)) from public.attendees a where a.event_id = p_event and btrim(a.department) <> ''),
    'games', coalesce((select jsonb_agg(jsonb_build_object('id', x.id, 'name', x.quiz_name, 'at', x.started_at) order by x.started_at desc)
      from (select g.id, g.quiz_name, g.started_at from public.quiz_games g
            where g.event_id = p_event and g.mode = 'solo' and g.status = 'ended'
              and exists (select 1 from public.quiz_answers a where a.game_id = g.id)
            order by g.started_at desc limit 20) x), '[]'::jsonb),
    'quizzes', coalesce((select jsonb_agg(jsonb_build_object('id', z.id, 'name', z.name,
        'count', (select count(*) from public.questions q where q.quiz_id = z.id)) order by z.position, z.created_at)
      from public.quizzes z where z.event_id = p_event and z.game is null), '[]'::jsonb))
    from public.events e where e.id = p_event);
end $$;

create or replace function app.flow_get(p_event uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v jsonb;
begin
  select jsonb_build_object(
    'items', case when jsonb_typeof(e.settings->'flow') = 'array' then e.settings->'flow' end,
    'intros', coalesce((select jsonb_agg(jsonb_build_object('id', i.id, 'kind', i.kind, 'name', i.name) order by i.position, i.created_at, i.id) from public.intros i where i.event_id = e.id), '[]'::jsonb),
    'prizes', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name, 'quantity', p.quantity,
      'left', p.quantity - (select count(*) from app.valid_winners(e.id) w where w.prize_id = p.id)) order by p.position, p.created_at, p.id) from public.prizes p where p.event_id = e.id and p.kind in ('normal', 'bonus')), '[]'::jsonb),
    'quizzes', coalesce((select jsonb_agg(jsonb_build_object('id', z.id, 'name', z.name, 'count', (select count(*) from public.questions x where x.quiz_id = z.id)) order by z.position, z.created_at, z.id) from public.quizzes z where z.event_id = e.id and z.game is null), '[]'::jsonb),
    'images', coalesce((select jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name) order by s.position, s.created_at, s.id) from public.stage_images s where s.event_id = e.id), '[]'::jsonb))
    into v from public.events e where e.id = p_event and e.org_id = app.authorized_org();
  if v is null then raise exception 'fafa:event_not_found'; end if;
  return v;
end $$;

create or replace function app.flow_put(p_event uuid, p_items jsonb, p_was jsonb) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.lock_open_event(p_event);
  v_now jsonb;
begin
  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) > 200 then raise exception 'fafa:bad_flow'; end if;
  -- 指到的一定是這場活動自己的東西
  if exists (select 1 from jsonb_array_elements(p_items) x where case x->>'k'
      when 'prize' then not exists (select 1 from public.prizes p where p.event_id = p_event and p.id::text = x->>'ref')
      when 'quiz' then not exists (select 1 from public.quizzes z where z.event_id = p_event and z.game is null and z.id::text = x->>'ref')
      when 'intro' then not exists (select 1 from public.intros i where i.event_id = p_event and i.id::text = x->>'ref')
      when 'image' then not exists (select 1 from public.stage_images s where s.event_id = p_event and s.id::text = x->>'ref')
      else x ? 'ref' or coalesce(x->>'k', '') not in ('welcome', 'standby', 'rules', 'winners') end) then raise exception 'fafa:flow_changed'; end if;
  select coalesce(nullif(e.settings->'flow', 'null'::jsonb), 'null'::jsonb) into v_now from public.events e where e.id = p_event;
  -- 同一份再送一次：上次其實存好了
  if v_now = p_items then return; end if;
  if v_now is distinct from coalesce(p_was, 'null'::jsonb) then raise exception 'fafa:flow_changed'; end if;
  update public.events set settings = jsonb_set(settings, '{flow}', p_items) where id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.flow', jsonb_build_object('count', jsonb_array_length(p_items)));
end $$;

create or replace function app.copy_setup(p_from uuid, p_to uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_new uuid;
  -- 原本的編號 → 複製出來的編號（節目流程表要指到新的那一份）
  v_map jsonb := '{}'::jsonb;
  v_flow jsonb;
  -- 彩排分身要記得是從哪一張來的，正式活動之後改了才跟得上；複製成新的活動不用
  v_twin boolean := exists (select 1 from public.events x where x.id = p_to and x.rehearsal_of = p_from);
  r record;
  q record;
begin
  -- 獎項：只複製後台設定的；現場加碼、指定頒獎、問答名次的獎是那一場現場產生的，不帶過去
  for r in select * from public.prizes p where p.event_id = p_from and p.kind = 'normal' order by p.position, p.created_at, p.id loop
    insert into public.prizes (org_id, event_id, name, quantity, per_draw, position, provider, value, kind, animation, rules, prize_type, value_basis, auto_reveal)
      values (r.org_id, p_to, r.name, r.quantity, r.per_draw, r.position, r.provider, r.value, r.kind, r.animation, r.rules, r.prize_type, r.value_basis, r.auto_reveal)
      returning id into v_new;
    v_map := v_map || jsonb_build_object(r.id, v_new);
    insert into public.prize_images (prize_id, org_id, event_id, content_type, bytes, hash)
      select v_new, i.org_id, p_to, i.content_type, i.bytes, i.hash from public.prize_images i where i.prize_id = r.id;
  end loop;

  for r in select * from public.quizzes z where z.event_id = p_from order by z.position, z.created_at, z.id loop
    insert into public.quizzes (org_id, event_id, name, position, game) values (r.org_id, p_to, r.name, r.position, r.game) returning id into v_new;
    v_map := v_map || jsonb_build_object(r.id, v_new);
    for q in select * from public.questions x where x.quiz_id = r.id order by x.position loop
      with made as (
        insert into public.questions (org_id, event_id, quiz_id, position, kind, text, options, answer, time_limit, points)
          values (q.org_id, p_to, v_new, q.position, q.kind, q.text, q.options, q.answer, q.time_limit, q.points)
          returning id)
      insert into public.question_images (question_id, org_id, event_id, content_type, bytes, hash)
        select made.id, i.org_id, p_to, i.content_type, i.bytes, i.hash from made join public.question_images i on i.question_id = q.id;
    end loop;
  end loop;

  v_map := v_map || coalesce((select jsonb_object_agg(s.id, gen_random_uuid()) from public.stage_images s where s.event_id = p_from), '{}'::jsonb)
                 || coalesce((select jsonb_object_agg(i.id, gen_random_uuid()) from public.intros i where i.event_id = p_from), '{}'::jsonb);

  -- 舞台圖片（名稱、順序、圖片都帶）
  insert into public.stage_images (id, org_id, event_id, name, position, content_type, bytes, hash, source_id)
    select (v_map->>s.id::text)::uuid, s.org_id, p_to, s.name, s.position, s.content_type, s.bytes, s.hash, case when v_twin then s.id end
    from public.stage_images s where s.event_id = p_from;

  -- 出場頁（文字、照片、順序都帶；影片存在舞台電腦，不在資料庫裡）
  insert into public.intros (id, org_id, event_id, kind, name, title, line, position, content_type, bytes, hash, music, source_id)
    select (v_map->>i.id::text)::uuid, i.org_id, p_to, i.kind, i.name, i.title, i.line, i.position, i.content_type, i.bytes, i.hash, i.music, case when v_twin then i.id end
    from public.intros i where i.event_id = p_from;

  -- 背景音樂的設定
  update public.events e set music = f.music from public.events f where e.id = p_to and f.id = p_from;

  -- 節目流程表：指到複製出來的獎項、題庫、出場頁、圖片；沒有帶過去的（例如現場加碼）拿掉
  select f.settings->'flow' into v_flow from public.events f where f.id = p_from;
  update public.events e
    set settings = case when jsonb_typeof(v_flow) = 'array' then jsonb_set(e.settings, '{flow}', coalesce((
          select jsonb_agg(case when x.i ? 'ref' then jsonb_set(x.i, '{ref}', v_map->(x.i->>'ref')) else x.i end order by x.n)
          from jsonb_array_elements(v_flow) with ordinality x(i, n) where not x.i ? 'ref' or v_map ? (x.i->>'ref')), '[]'::jsonb))
        else e.settings - 'flow' end
    where e.id = p_to;
end $$;

create or replace function app.quiz_game_start(p_event uuid, p_user uuid, p_quiz uuid, p_epoch integer, p_request uuid,
  p_mode text, p_teams jsonb, p_top integer) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  v_status text;
  v_epoch integer;
  v_game public.quiz_games;
  v_name text;
  v_questions jsonb;
  v_teams jsonb;
  v_bank text;
begin
  if p_request is null or p_epoch is null or p_mode not in ('solo', 'stage') or p_top not in (5, 10) then raise exception 'fafa:bad_option'; end if;
  select e.status, e.control_epoch into v_status, v_epoch from public.events e where e.id = p_event for update;
  if v_status = 'draft' then raise exception 'fafa:quiz_not_open'; end if;
  if v_status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  if v_epoch <> p_epoch then raise exception 'fafa:control_lost'; end if;
  select * into v_game from public.quiz_games g where g.event_id = p_event and g.request_id = p_request;
  if found then
    if v_game.quiz_id is distinct from p_quiz or v_game.mode <> p_mode then raise exception 'fafa:request_conflict'; end if;
    return app.quiz_game_json(v_game, true);
  end if;
  select z.name, z.game into v_name, v_bank from public.quizzes z where z.id = p_quiz and z.event_id = p_event;
  if not found then raise exception 'fafa:quiz_not_found'; end if;
  -- 遊戲的清單：團康遊戲打開著才能開始，而且只有分桌計分這一種玩法。和關掉開關排隊，不會關著卻還在玩
  if v_bank is not null then
    if p_mode <> 'stage' then raise exception 'fafa:bad_option'; end if;
    perform pg_advisory_xact_lock(hashtextextended('party:' || coalesce((select e.rehearsal_of from public.events e where e.id = p_event), p_event)::text, 0));
    if not app.party_is_on(p_event) then raise exception 'fafa:party_off'; end if;
  end if;
  select jsonb_agg(jsonb_build_object('id', q.id, 'kind', q.kind, 'text', q.text, 'options', q.options, 'answer', q.answer,
      'limit', q.time_limit, 'points', q.points, 'image', (select i.hash from public.question_images i where i.question_id = q.id))
      order by q.position)
    into v_questions from public.questions q where q.quiz_id = p_quiz;
  if v_questions is null then raise exception 'fafa:quiz_empty'; end if;
  if p_mode = 'stage' then
    v_teams := coalesce(p_teams, app.table_teams(p_event));
    if v_teams is null then raise exception 'fafa:team_clash'; end if;
    if jsonb_typeof(v_teams) <> 'array' or jsonb_array_length(v_teams) < 2 then
      raise exception '%', case when p_teams is null then 'fafa:team_tables' else 'fafa:bad_option' end;
    end if;
    if jsonb_array_length(v_teams) > 60 then raise exception 'fafa:team_too_many'; end if;
  end if;
  update public.quiz_games g set status = 'ended', ended_at = now() where g.event_id = p_event and g.status = 'running';
  insert into public.quiz_games (org_id, event_id, quiz_id, quiz_name, mode, questions, request_id, actor_user_id, control_epoch, top, teams)
    values (v_org, p_event, p_quiz, v_name, p_mode, v_questions, p_request, p_user, v_epoch, p_top, v_teams)
    returning * into v_game;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, p_user, 'quiz.start', jsonb_build_object('game', v_game.id, 'quiz', p_quiz, 'mode', p_mode,
      'count', jsonb_array_length(v_questions), 'teams', coalesce(jsonb_array_length(v_teams), 0)));
  return app.quiz_game_json(v_game, false);
end $$;

create or replace function app.offline_pack(p_event uuid, p_user uuid, p_device text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_epoch integer := app.live_holder(p_event, p_user, p_device, true);
  v_org uuid;
  v_pack jsonb;
  v_date date;
  v_pending uuid;
begin
  select e.org_id, e.event_date into v_org, v_date from public.events e where e.id = p_event;
  -- 活動日過了就不再給名單：裝置上的那一份在活動日結束後 24 小時會自己清掉（用那台電腦的當地時間算），
  -- 這裡是伺服器這邊的最後一道（用世界協調時間算、多留一天，任何時區都不會比裝置早）。
  if v_date is not null and (now() at time zone 'utc') > (v_date + 3)::timestamp then raise exception 'fafa:pack_expired'; end if;
  -- 和開始抽獎、揭曉、取消、作廢用同一把鎖：整份資料包是同一個時間點的樣子
  -- （不然下載到一半剛好揭曉，同一輪會同時出現在「已揭曉」和「還沒揭曉」裡）。
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_event::text, 0));
  v_pending := app.pending_draw(p_event);
  select jsonb_build_object(
    'v', 2,
    'at', now(),
    'event', jsonb_build_object('id', e.id, 'code', e.code, 'name', e.name, 'date', to_char(e.event_date, 'YYYY-MM-DD'), 'status', e.status,
                                'epoch', e.control_epoch, 'rosterVersion', e.roster_version, 'walkInLottery', e.walk_in_lottery,
                                'offline', app.offline_json(e)),
    'look', app.look_json(e.id),
    'roster', coalesce((select jsonb_agg(jsonb_build_object(
        'id', a.id, 's', a.short_id, 'n', a.name, 'e', a.employee_no, 'd', a.department, 't', a.table_label, 'c', a.category,
        'l', a.lottery_eligible, 'h', a.hire_date, 'g', a.tags, 'w', a.source = 'walk_in') order by a.short_id)
      from public.attendees a where a.event_id = e.id), '[]'::jsonb),
    'here', coalesce((select jsonb_agg(jsonb_build_object('a', c.attendee_id, 'at', c.occurred_at) order by c.occurred_at, c.seq)
      from app.event_checkins(e.id) c), '[]'::jsonb),
    'prizes', coalesce((select jsonb_agg(jsonb_build_object(
        'id', p.id, 'name', p.name, 'quantity', p.quantity, 'perDraw', p.per_draw, 'position', p.position, 'provider', p.provider,
        'kind', p.kind, 'animation', p.animation, 'rules', p.rules, 'version', p.version, 'autoReveal', p.auto_reveal,
        'round', (select coalesce(max(d.round), 0) from public.draws d where d.prize_id = p.id),
        'image', (select i.hash from public.prize_images i where i.prize_id = p.id)) order by p.position, p.created_at, p.id)
      from public.prizes p where p.event_id = e.id), '[]'::jsonb),
    -- 已揭曉的有效得獎者。還沒揭曉的那一輪不給：揭曉前只有伺服器知道結果，主控的控台也不例外。
    'won', coalesce((select jsonb_agg(jsonb_build_object('a', w.attendee_id, 'p', w.prize_id, 'd', w.draw_id))
      from app.valid_winners(e.id) w where exists (select 1 from public.draw_actions x where x.draw_id = w.draw_id)), '[]'::jsonb),
    'pending', v_pending is not null,
    'pendingDraw', (select jsonb_build_object('id', d.id, 'p', d.prize_id, 'seq', d.seq, 'round', d.round, 'count', d.count, 'kind', d.kind,
                                             'name', d.rules->'prize'->>'name')
                    from public.draws d where d.id = v_pending),
    'lastSeq', app.last_draw_seq(e.id),
    'draws', coalesce((select jsonb_agg(jsonb_build_object(
        'id', d.id, 'p', d.prize_id, 'seq', d.seq, 'round', d.round, 'count', d.count, 'kind', d.kind,
        'pz', jsonb_build_object('name', d.rules->'prize'->>'name', 'animation', d.rules->'prize'->>'animation',
                                 'kind', d.rules->'prize'->>'kind', 'provider', d.rules->'prize'->>'provider'),
        'w', coalesce((select jsonb_agg(jsonb_build_object(
                 'id', w.id, 'a', w.attendee_id, 'n', w.name, 'd', w.department, 'e', w.employee_no,
                 'v', (select jsonb_build_object('r', v.reason, 'ret', v.return_to_pool)
                       from public.winner_actions v where v.winner_id = w.id and v.action = 'void'),
                 'c', (app.winner_claim(w.id)).id) order by w.position)
               from public.winners w where w.draw_id = d.id), '[]'::jsonb)) order by d.seq)
      from public.draws d
      where d.event_id = e.id and exists (select 1 from public.draw_actions x where x.draw_id = d.id and x.action = 'reveal')), '[]'::jsonb),
    'quizzes', coalesce((select jsonb_agg(jsonb_build_object('id', z.id, 'name', z.name, 'version', z.version,
        'questions', coalesce((select jsonb_agg(app.question_json(q) order by q.position) from public.questions q where q.quiz_id = z.id), '[]'::jsonb))
        order by z.position, z.created_at)
      from public.quizzes z where z.event_id = e.id and z.game is null), '[]'::jsonb),
    -- 不用手機的團康遊戲（打開了才給）
    'party', app.party_is_on(e.id),
    'banks', case when app.party_is_on(e.id) then coalesce((select jsonb_agg(jsonb_build_object('id', z.id, 'name', z.name, 'version', z.version, 'game', z.game,
        'questions', coalesce((select jsonb_agg(app.question_json(q) order by q.position) from public.questions q where q.quiz_id = z.id), '[]'::jsonb)) order by z.game)
      from public.quizzes z where z.event_id = e.id and z.game is not null), '[]'::jsonb) else '[]'::jsonb end)
    into v_pack from public.events e where e.id = p_event;
  -- 名單下載到裝置上：每個主控世代記一次（之後定期更新不重複記）
  if not exists (select 1 from public.audit_log l where l.event_id = p_event and l.action = 'offline.pack' and (l.detail->>'epoch')::integer = v_epoch) then
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (v_org, p_event, p_user, 'offline.pack', jsonb_build_object('epoch', v_epoch, 'people', jsonb_array_length(v_pack->'roster')));
  end if;
  return v_pack;
end $$;

create or replace function app.party_get(p_event uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v jsonb;
begin
  select jsonb_build_object('on', app.party_is_on(e.id), 'locked', e.rehearsal_of is not null,
    'banks', case when app.party_is_on(e.id) then coalesce((select jsonb_agg(jsonb_build_object('id', z.id, 'game', z.game, 'version', z.version,
        'questions', coalesce((select jsonb_agg(app.question_json(q) order by q.position) from public.questions q where q.quiz_id = z.id), '[]'::jsonb)) order by z.game)
      from public.quizzes z where z.event_id = e.id and z.game is not null), '[]'::jsonb) else '[]'::jsonb end) into v
    from public.events e where e.id = p_event and e.org_id = app.authorized_org();
  if v is null then raise exception 'fafa:event_not_found'; end if;
  return v;
end $$;

create or replace function app.party_set(p_event uuid, p_on boolean) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.lock_open_event(p_event);
  e public.events;
begin
  if p_on is null then raise exception 'fafa:bad_option'; end if;
  select * into e from public.events where id = p_event;
  if e.rehearsal_of is not null then raise exception 'fafa:party_in_rehearsal'; end if;
  if e.party_on = p_on then return; end if;
  -- 和開始一場排隊：不然彩排剛好在開始，兩邊都看不到對方，會變成關著卻還在玩
  perform pg_advisory_xact_lock(hashtextextended('party:' || p_event::text, 0));
  -- 玩到一半不能關（彩排正在玩的也算）
  if not p_on and exists (select 1 from public.party_games g join public.events x on x.id = g.event_id
      where g.status = 'running' and (x.id = p_event or x.rehearsal_of = p_event))
    or not p_on and exists (select 1 from public.quiz_games g join public.quizzes z on z.id = g.quiz_id join public.events x on x.id = g.event_id
      where g.status = 'running' and z.game is not null and (x.id = p_event or x.rehearsal_of = p_event)) then raise exception 'fafa:party_running'; end if;
  update public.events set party_on = p_on where id = p_event;
  if p_on then perform app.party_seed(x.id) from public.events x where x.id = p_event or x.rehearsal_of = p_event; end if;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.party', jsonb_build_object('on', p_on));
end $$;

create or replace function app.live_party(p_event uuid, p_user uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.live_org(p_event, p_user);
begin
  return (select jsonb_build_object('epoch', e.control_epoch, 'status', e.status, 'on', app.party_is_on(e.id),
    'tables', coalesce(jsonb_array_length(app.table_teams(p_event)), 0),
    'banks', coalesce((select jsonb_agg(jsonb_build_object('id', z.id, 'game', z.game, 'name', z.name,
      'count', (select count(*) from public.questions q where q.quiz_id = z.id)) order by z.game) from public.quizzes z where z.event_id = p_event and z.game is not null), '[]'::jsonb),
    'here', (select count(*) from app.event_checkins(p_event)),
    'total', (select count(*) from public.attendees a where a.event_id = p_event))
    from public.events e where e.id = p_event);
end $$;

-- 準備進度的題數不算遊戲的清單
create or replace function app.event_ready(p_event uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'status', e.status,
    'roster', (select count(*) from public.attendees a where a.event_id = e.id and a.source <> 'walk_in'),
    'checkin', app.checkin_counts(e.id),
    -- 控台現場加碼的不算準備好的獎項
    'prizes', (select count(*) from public.prizes p where p.event_id = e.id and p.kind = 'normal'),
    'questions', (select count(*) from public.questions q where q.event_id = e.id and q.kind <> 'task'),
    'stations', (select count(*) from public.staff_links l where l.event_id = e.id and l.revoked_at is null),
    'selfCheckin', e.self_checkin,
    -- 個資刪除後報到與名單都清空了，那時的 0 不是到場人數
    'purged', e.purged_at is not null,
    -- 還有幾筆離線紀錄要主辦決定
    'reconcile', (select count(*) from public.reconcile_items r where r.event_id = e.id and r.status = 'open'),
    'rehearsing', exists (select 1 from public.events c where c.rehearsal_of = e.id),
    'rehearsed', exists (select 1 from public.audit_log a where a.org_id = e.org_id and a.event_id = e.id and a.action = 'rehearsal.start'),
    -- 主控的那台電腦（代號的前 8 碼，和房間記的一樣）；null 是還沒有人開場。只給 API 對照，不送到畫面
    'holder', left(e.control_device_hash, 8),
    'clone', (select jsonb_build_object('id', c.id, 'holder', left(c.control_device_hash, 8)) from public.events c where c.rehearsal_of = e.id limit 1))
  from public.events e where e.id = p_event and e.org_id = app.authorized_org()
$$;

revoke all on function app.question_fits_bank(), app.party_seed(uuid) from public, anon, authenticated;
-- 已經打開的補一份
select app.party_seed(e.id) from public.events e where app.party_is_on(e.id);
