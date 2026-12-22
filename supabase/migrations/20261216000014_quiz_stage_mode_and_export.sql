-- T13 問答的舞台模式、排行榜人數、問答紀錄與匯出（AC-QUZ-07、08）
--
-- - 舞台模式（mode = 'stage'）：題目只出在大螢幕，控台替各桌或各隊勾選答對、加減分。
--   隊伍在開始時決定（依桌次或自訂隊名），抄在場次上；計分的進度（每題每隊得分、加減分）由房間物件整份寫回 team_state。
-- - 個人模式的排行榜列前 5 名或前 10 名（top），開始時由控台選。
-- - 後台列出這場活動的問答紀錄，可匯出完整名次與每題明細。
--
-- 部署順序：這個 migration 刪掉 5 個參數的 app.quiz_game_start，套用後要馬上部署同一個 commit 的 Worker（活動進行中不部署）。
--
-- 回滾（都還沒有正式資料時），依序：
-- 1. app.live_quiz_board 還原成 20261215000013 的版本（它用到 table_teams），app.audit_write 還原成 20261215000012 的版本。
-- 2. 刪掉這裡新增的函式：quiz_team_save(uuid, uuid, uuid, integer, jsonb, boolean)、quiz_game_list(uuid)、quiz_export(uuid, uuid)、
--    quiz_game_start(uuid, uuid, uuid, integer, uuid, text, jsonb, integer)、quiz_game_json(public.quiz_games, boolean)、table_teams(uuid)。
-- 3. 刪掉舞台模式的場次（delete from quiz_games where mode = 'stage'，不然 mode 的檢查改不回去），
--    再刪 quiz_games 的 quiz_games_stage_teams 限制與 teams、team_state、top 欄位，mode 的檢查改回只有 'solo'。
-- 4. app.quiz_game_start（5 個參數）還原成 20261215000013 的版本，並照那一版 revoke 所有人、grant execute 給 fafa_app。

alter table public.quiz_games drop constraint quiz_games_mode_check;
alter table public.quiz_games add constraint quiz_games_mode_check check (mode in ('solo', 'stage'));
alter table public.quiz_games
  add column top smallint not null default 5 check (top in (5, 10)),
  -- 舞台模式的隊名（開始時抄下來）
  add column teams jsonb check (teams is null or (jsonb_typeof(teams) = 'array' and jsonb_array_length(teams) between 2 and 60)),
  -- 舞台模式的計分進度：{ points: 每題每隊得分（還沒計分是 null）, correct: 每題答對的隊伍, adjust: 每隊加減分 }
  add column team_state jsonb,
  add constraint quiz_games_stage_teams check ((mode = 'stage') = (teams is not null));

-- 依桌次分隊時的隊名：數字桌次顯示成「第 5 桌」（5 和 05 是同一桌），其他照原本的桌名；照桌號排。
-- 隊名一樣的（例如名單裡同時有「5」和「第 5 桌」）、超過 20 字的，回傳 null：控台請主辦改用自訂隊名，不默默合併或截斷。
create function app.table_teams(p_event uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  with raw as (
    select distinct btrim(a.table_label) as label from public.attendees a
    where a.event_id = p_event and coalesce(btrim(a.table_label), '') <> ''
  ), t as (
    select distinct case when label ~ '^[0-9]{1,9}$' then '第 ' || label::integer || ' 桌' else label end as name,
      case when label ~ '^[0-9]{1,9}$' then label::integer end as num
    from raw
  )
  select case
    when (select count(*) from t) <> (select count(distinct name) from t) or exists (select 1 from t where char_length(name) > 20) then null
    else coalesce((select jsonb_agg(name order by num nulls last, name) from t), '[]'::jsonb)
  end
$$;

-- 控台的問答面板：多了「依桌次分隊」會有幾隊。
create or replace function app.live_quiz_board(p_event uuid, p_user uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.live_org(p_event, p_user);
begin
  return (select jsonb_build_object('epoch', e.control_epoch, 'status', e.status,
    'tables', coalesce(jsonb_array_length(app.table_teams(p_event)), 0),
    'tablesClash', app.table_teams(p_event) is null,
    'quizzes', coalesce((select jsonb_agg(jsonb_build_object('id', z.id, 'name', z.name,
        'count', (select count(*) from public.questions q where q.quiz_id = z.id)) order by z.position, z.created_at)
      from public.quizzes z where z.event_id = p_event), '[]'::jsonb))
    from public.events e where e.id = p_event);
end $$;

-- 開始一場問答（個人或舞台模式）。其他規則同 20261215000013 的版本：
-- 只由房間物件在它的佇列裡呼叫；同一個 request 再送一次回傳同一場（status 告訴房間它是不是已經結束了）。
-- p_teams：舞台模式自訂的隊名（API 已經整理、檢查過）；null 是依桌次分隊。
drop function app.quiz_game_start(uuid, uuid, uuid, integer, uuid);
create function app.quiz_game_start(p_event uuid, p_user uuid, p_quiz uuid, p_epoch integer, p_request uuid,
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
  select z.name into v_name from public.quizzes z where z.id = p_quiz and z.event_id = p_event;
  if not found then raise exception 'fafa:quiz_not_found'; end if;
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

create function app.quiz_game_json(g public.quiz_games, p_repeat boolean) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object('game', g.id, 'name', g.quiz_name, 'questions', g.questions, 'repeat', p_repeat, 'status', g.status,
    'mode', g.mode, 'teams', g.teams, 'top', g.top)
$$;

-- 房間物件呼叫：舞台模式的整份進度（含步驟編號）寫回，p_end 是問答結束了。
-- 寫入時再確認一次下指令的人是這場活動的成員、主控權編號沒換、活動沒結束、場次還在進行。
-- 資料庫裡的步驟編號比這次的新或一樣（房間重啟丟了最後一次的狀態、或上一次寫成功但回應沒收到）：不寫，回傳資料庫的進度讓房間接上。
create function app.quiz_team_save(p_event uuid, p_game uuid, p_user uuid, p_epoch integer, p_state jsonb, p_end boolean) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare g public.quiz_games;
begin
  perform app.live_quiz_check(p_event, p_user, p_epoch);
  if jsonb_typeof(p_state) is distinct from 'object' or jsonb_typeof(p_state->'step') is distinct from 'number' then raise exception 'fafa:bad_option'; end if;
  select * into g from public.quiz_games q where q.id = p_game and q.event_id = p_event and q.mode = 'stage' for update;
  if not found then raise exception 'fafa:quiz_not_found'; end if;
  if g.status <> 'running' then raise exception 'fafa:quiz_state'; end if;
  if g.team_state is not null and (g.team_state->>'step')::numeric >= (p_state->>'step')::numeric then
    return jsonb_build_object('state', g.team_state);
  end if;
  update public.quiz_games q set team_state = p_state,
      status = case when p_end then 'ended' else q.status end,
      ended_at = case when p_end then now() else q.ended_at end
    where q.id = p_game;
  return null;
end $$;

-- 後台：這場活動的問答紀錄（新的在前）。players 是個人模式有作答的人數，舞台模式是隊伍數。
create function app.quiz_game_list(p_event uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.authorized_org();
begin
  if not exists (select 1 from public.events e where e.id = p_event and e.org_id = v_org) then raise exception 'fafa:event_not_found'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', g.id, 'name', g.quiz_name, 'mode', g.mode, 'status', g.status,
      'startedAt', g.started_at, 'endedAt', g.ended_at, 'questions', jsonb_array_length(g.questions),
      'players', case when g.mode = 'stage' then jsonb_array_length(g.teams)
        else (select count(distinct a.attendee_id) from public.quiz_answers a where a.game_id = g.id) end)
      order by g.started_at desc)
    from public.quiz_games g where g.event_id = p_event), '[]'::jsonb);
end $$;

-- 後台匯出：一場問答的題目與全部作答紀錄（名次由 API 用 packages/core 排，和舞台上的一致）。
-- 名單上已經刪掉的人姓名是 null。
create function app.quiz_export(p_event uuid, p_game uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v_game public.quiz_games;
begin
  select g.* into v_game from public.quiz_games g join public.events e on e.id = g.event_id
    where g.id = p_game and g.event_id = p_event and e.org_id = v_org;
  if not found then raise exception 'fafa:quiz_not_found'; end if;
  return jsonb_build_object(
    'event', (select jsonb_build_object('name', e.name, 'date', e.event_date) from public.events e where e.id = p_event),
    'name', v_game.quiz_name, 'mode', v_game.mode, 'status', v_game.status, 'startedAt', v_game.started_at,
    'questions', v_game.questions, 'voided', to_jsonb(v_game.voided), 'teams', v_game.teams, 'teamState', v_game.team_state,
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object('a', x.attendee_id, 'name', at.name, 'employeeNo', at.employee_no,
        'department', at.department, 'table', at.table_label, 'answers', x.answers))
      from (
        select a.attendee_id, jsonb_agg(jsonb_build_object('i', a.idx, 'c', a.choice, 'ok', a.correct, 'p', a.points, 't', a.time_ms) order by a.idx) as answers
        from public.quiz_answers a where a.game_id = p_game group by a.attendee_id
      ) x left join public.attendees at on at.id = x.attendee_id and at.event_id = p_event), '[]'::jsonb));
end $$;

-- 匯出問答成績也留紀錄
create or replace function app.audit_write(p_action text, p_event uuid, p_detail jsonb) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.authorized_org();
begin
  if v_org is null then raise exception 'fafa:not_member'; end if;
  if p_action not in ('event.create', 'event.update', 'audit.export', 'roster.export_links', 'checkin.export',
                      'winners.export', 'draw_audit.export', 'quiz.export') then
    raise exception 'fafa:bad_action';
  end if;
  if p_event is not null and not exists (select 1 from public.events e where e.id = p_event and e.org_id = v_org) then
    raise exception 'fafa:event_not_found';
  end if;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), p_action, coalesce(p_detail, '{}'::jsonb));
end $$;

revoke all on function
  app.table_teams(uuid), app.quiz_game_start(uuid, uuid, uuid, integer, uuid, text, jsonb, integer), app.quiz_game_json(public.quiz_games, boolean),
  app.quiz_team_save(uuid, uuid, uuid, integer, jsonb, boolean), app.quiz_game_list(uuid), app.quiz_export(uuid, uuid)
  from public, anon, authenticated;
grant execute on function
  app.quiz_game_start(uuid, uuid, uuid, integer, uuid, text, jsonb, integer), app.quiz_team_save(uuid, uuid, uuid, integer, jsonb, boolean),
  app.quiz_game_list(uuid), app.quiz_export(uuid, uuid)
  to fafa_app;
