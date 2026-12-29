-- 問答進行中改「還沒出的題目」：改字、換答案、加題、刪題、換順序（AC-CON-17、18）。
--
-- * app.quiz_game_edit：只改這一場抄下來的那一份，題庫不動。已經出過的題目（前 p_fixed 題）一個字都不能變，
--   作答與計分紀錄用題號對，換掉會對不起來。由房間物件在問答佇列裡呼叫，和「下一題」不會同時發生。
--   執行前在同一筆交易確認主控沒有換人、沒有切到離線（app.room_gate）。
-- * p_before 是房間手上的題目，和資料庫的不一樣就不改。p_settle：上一次送出後沒等到回應，房間再問一次。
--   資料庫其實存好了：就算主控換了人也回「有存」，房間才會跟著換。還沒存：照樣要通過當時那個主控的檢查才寫。
-- * app.prize_order、app.intro_order 多一種：帶上「看到的順序」，和現在的不一樣就不換（離線時換的順序補傳用）。
-- * 舞台模式的進度（team_state）裡也記著總題數，一起換。
--
-- 上線順序：先套用這個 migration，再部署 API 與前端。
-- 回滾（先回滾前端與 API）：drop function app.quiz_game_edit(uuid, integer, uuid, uuid, integer, jsonb, jsonb, jsonb, boolean);
--   drop function app.prize_order(uuid, uuid[], uuid[]); drop function app.intro_order(uuid, uuid[], uuid[]);

create function app.quiz_game_edit(p_event uuid, p_epoch integer, p_user uuid, p_game uuid, p_fixed integer, p_before jsonb, p_questions jsonb, p_state jsonb, p_settle boolean) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  g public.quiz_games;
  i integer;
begin
  begin
    perform app.room_gate(p_event, p_epoch);
  exception when others then
    if p_settle and exists (select 1 from public.quiz_games q where q.id = p_game and q.event_id = p_event and q.questions = p_questions) then return true; end if;
    raise;
  end;
  select * into g from public.quiz_games q where q.id = p_game and q.event_id = p_event for update;
  if not found then raise exception 'fafa:quiz_not_found'; end if;
  if g.status <> 'running' then raise exception 'fafa:quiz_state'; end if;
  -- 同一份再送一次：上次其實存好了
  if g.questions = p_questions then return true; end if;
  -- 晚到的舊請求、或房間手上的不是最新的：不能蓋掉
  if g.questions is distinct from p_before then raise exception 'fafa:quiz_state'; end if;
  if p_fixed is null or p_fixed < 0 or p_fixed > jsonb_array_length(g.questions) or jsonb_typeof(p_questions) is distinct from 'array'
     or jsonb_array_length(p_questions) not between greatest(p_fixed, 1) and 100 then raise exception 'fafa:bad_question'; end if;
  for i in 0 .. p_fixed - 1 loop
    if g.questions->i is distinct from p_questions->i then raise exception 'fafa:quiz_state'; end if;
  end loop;
  -- 資料庫的進度比房間新（房間剛重啟）：不能用舊的蓋掉
  if g.team_state is not null and (p_state is null or (g.team_state->>'step')::numeric > (p_state->>'step')::numeric) then raise exception 'fafa:quiz_state'; end if;
  update public.quiz_games q set questions = p_questions, team_state = case when q.team_state is null then null else p_state end where q.id = p_game;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (g.org_id, p_event, p_user, 'quiz.live_edit', jsonb_build_object('game', p_game, 'fixed', p_fixed, 'count', jsonb_array_length(p_questions)));
  return true;
end $$;

revoke all on function app.quiz_game_edit(uuid, integer, uuid, uuid, integer, jsonb, jsonb, jsonb, boolean) from public, anon, authenticated;
grant execute on function app.quiz_game_edit(uuid, integer, uuid, uuid, integer, jsonb, jsonb, jsonb, boolean) to fafa_app;

create function app.prize_order(p_event uuid, p_ids uuid[], p_was uuid[]) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform app.lock_open_event(p_event);
  if p_was is distinct from (select array_agg(p.id order by p.position, p.created_at, p.id) from public.prizes p where p.event_id = p_event and p.kind in ('normal', 'bonus')) then
    raise exception 'fafa:sort_changed';
  end if;
  perform app.prize_order(p_event, p_ids);
end $$;

create function app.intro_order(p_event uuid, p_ids uuid[], p_was uuid[]) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform app.lock_open_event(p_event);
  if p_was is distinct from (select array_agg(i.id order by i.position, i.created_at, i.id) from public.intros i where i.event_id = p_event) then
    raise exception 'fafa:sort_changed';
  end if;
  perform app.intro_order(p_event, p_ids);
end $$;

revoke all on function app.prize_order(uuid, uuid[], uuid[]), app.intro_order(uuid, uuid[], uuid[]) from public, anon, authenticated;
grant execute on function app.prize_order(uuid, uuid[], uuid[]), app.intro_order(uuid, uuid[], uuid[]) to fafa_app;
