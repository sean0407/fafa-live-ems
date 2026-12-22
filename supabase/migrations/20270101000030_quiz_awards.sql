-- T27a：問答名次直接登記得獎、舞台的各桌與各部門平均分（AC-QUZ-09）。
--
-- * 問答頒獎（app.award_quiz）沿用指定頒獎的資料結構：當場建一個獎項，寫一輪抽獎紀錄並當場揭曉。
--     prizes.kind = 'contest'    清冊與稽核匯出的抽出方式是「競賽」
--     draws.kind  = 'assigned'   不是抽獎：沒有用亂數，也不算「中過獎」（得到的人之後照樣能抽獎），和指定頒獎同一條規則
--   獎池、對帳、離線的規則本來就都看 draws.kind，所以不必改。
-- * 名次由資料庫照已存的成績重算（分數與排行榜同一個 app.quiz_standings）。呼叫端只說哪一場、取前幾名、不頒給誰、什麼獎，
--   另外帶操作者確認時看到的那批人的指紋：只用來比對，和重算出來的不一樣就不頒。
-- * 哪一場問答、頒給第幾名記在 draws.rules 的 quiz（只有編號與名次，沒有姓名），不新增資料表；
--   得獎者的姓名快照照原本的規則保存與清除（winners）。
-- * 平均分（app.quiz_groups）只交出每個人的桌名或部門與總分，不含姓名；平均、門檻、名次由房間用 packages/core 的 groupBoard 算。
-- * app.live_quiz_board 多帶：有幾個部門、最近結束的個人模式場次（控台用來選要頒哪一場）。
--
-- 上線順序：先套用這個檔，再部署同一個 commit 的 Worker（活動進行中不部署）。舊的 Worker 與控台碰到新的欄位不受影響。
-- 回滾：先回滾 Worker，再執行
--   drop function app.award_quiz(uuid, uuid, integer, uuid, uuid, integer, uuid[], text, text, text), app.live_quiz_ranks(uuid, uuid, uuid, integer),
--     app.quiz_ranks(uuid, uuid), app.quiz_groups(uuid, uuid, text), app.table_team_name(text);
--   app.live_quiz_board 換回 20261216000014 的版本。已經頒出的獎是正式的得獎紀錄，留著：
--   舊版清冊與稽核匯出會標成「指定」；舊版控台與舞台會把競賽獎項當成一般抽獎顯示（名單照樣正確）。

-- 名次 -------------------------------------------------------------------------
-- 一場個人模式問答的完整名次。排法和 packages/core 的 rankStandings 相同（測試比對）：
-- 總分、答對題數、答對題目的作答時間合計都一樣才並列，並列之後跳過被佔掉的名次；沒有得分的人沒有名次（和排行榜一樣）。
create function app.quiz_ranks(p_event uuid, p_game uuid) returns table (attendee_id uuid, rank integer, score integer)
language sql stable security definer set search_path = public, pg_temp as $$
  select x.a, (rank() over (order by x.s desc, x.c desc, x.t))::integer, x.s
  from jsonb_to_recordset(app.quiz_standings(p_event, p_game, 0)->'rows') as x(a uuid, s integer, c integer, t integer)
  where x.s > 0 or x.c > 0
$$;

-- 控台：要頒給前幾名時會是哪些人（並列的都列出來，人數可能比 p_top 多）。
-- gone：已經從名單刪掉，不能頒。won：這一場已經給過他的獎（v 是已作廢）。awards：這一場已經頒過的獎。
create function app.live_quiz_ranks(p_event uuid, p_user uuid, p_game uuid, p_top integer) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  v_game public.quiz_games;
begin
  if p_top is null or p_top not between 1 and 50 then raise exception 'fafa:bad_option'; end if;
  select * into v_game from public.quiz_games g where g.id = p_game and g.event_id = p_event and g.mode = 'solo';
  if not found then raise exception 'fafa:quiz_game_not_found'; end if;
  if v_game.status <> 'ended' then raise exception 'fafa:quiz_not_ended'; end if;
  return (
    with got as (
      select w.attendee_id, w.draw_id, coalesce(d.rules->'prize'->>'name', '') as prize, app.winner_voided(w.id) as voided, d.seq
      from public.draws d join public.winners w on w.draw_id = d.id
      where d.event_id = p_event and d.rules->'quiz'->>'game' = p_game::text
    )
    select jsonb_build_object('game', v_game.id, 'name', v_game.quiz_name, 'top', p_top,
      'rows', coalesce((
        select jsonb_agg(jsonb_build_object('id', r.attendee_id, 'rank', r.rank, 'score', r.score,
            'name', a.name, 'department', a.department, 'employeeNo', a.employee_no, 'gone', a.id is null,
            'won', coalesce((select jsonb_agg(jsonb_build_object('prize', g.prize, 'v', g.voided) order by g.seq) from got g where g.attendee_id = r.attendee_id), '[]'::jsonb))
          order by r.rank, r.attendee_id)
        from app.quiz_ranks(p_event, p_game) r
        left join public.attendees a on a.id = r.attendee_id and a.event_id = p_event
        where r.rank <= p_top), '[]'::jsonb),
      'awards', coalesce((
        select jsonb_agg(jsonb_build_object('prize', x.prize_id, 'name', x.rules->'prize'->>'name', 'count', x.count,
            'live', (select count(*) from got g where g.draw_id = x.id and not g.voided)) order by x.seq)
        from public.draws x where x.event_id = p_event and x.rules->'quiz'->>'game' = p_game::text), '[]'::jsonb)));
end $$;

-- 問答頒獎：把一個獎頒給一場個人模式問答的前 p_top 名（並列的都算在內），p_exclude 裡的人不頒。
-- 名次在這裡重算；p_exclude 只能是前 p_top 名裡的人，前 p_top 名裡已經從名單刪掉的人也要在 p_exclude 裡：
-- 對不上表示名單在操作者確認之後變了，整筆不頒，請他重看（不默默漏掉或多頒）。
-- p_confirm 是操作者確認時要頒的那批人的指紋（app.pool_fingerprint，和 packages/core 的 poolFingerprint 相同）：
-- 重算出來的不是同一批人就不頒。它只能讓這次頒獎被拒絕，不能決定頒給誰。
-- 同一場問答可以分幾次頒不同的獎；同一個獎（名稱相同，不分全形半形與空白）同一個人只能得一次，作廢的不算。
create function app.award_quiz(p_event uuid, p_user uuid, p_epoch integer, p_request uuid, p_game uuid, p_top integer, p_exclude uuid[],
  p_name text, p_provider text, p_confirm text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  v_status text;
  v_epoch integer;
  v_game public.quiz_games;
  v_prize public.prizes;
  v_draw public.draws;
  v_name text := btrim(coalesce(p_name, ''));
  v_provider text := nullif(btrim(coalesce(p_provider, '')), '');
  v_exclude uuid[];
  v_body jsonb;
  v_ids uuid[];
  v_ranks integer[];
  v_skipped integer[];
  v_count integer;
begin
  if p_request is null or p_epoch is null or p_game is null or p_top is null or p_top not between 1 and 50
     or p_confirm is null or p_confirm !~ '^[0-9a-f]{64}$' then raise exception 'fafa:bad_option'; end if;
  if char_length(v_name) not between 1 and 60 or char_length(coalesce(v_provider, 'x')) > 60 then raise exception 'fafa:bad_prize'; end if;
  select coalesce(array_agg(distinct x order by x), '{}') into v_exclude from unnest(p_exclude) x where x is not null;
  v_body := jsonb_build_object('name', v_name, 'provider', v_provider, 'game', p_game, 'top', p_top, 'exclude', to_jsonb(v_exclude), 'confirm', p_confirm);
  select e.status, e.control_epoch into v_status, v_epoch from public.events e where e.id = p_event for share;
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_event::text, 0));

  select * into v_draw from public.draws d where d.event_id = p_event and d.request_id = p_request;
  if found then
    -- 同一個編號、內容（哪一場、前幾名、不頒給誰、確認的是哪批人、獎項、提供者）也一樣才是重送
    if v_draw.rules->'quiz' is null
       or (select p.request_body from public.prizes p where p.id = v_draw.prize_id) is distinct from v_body then
      raise exception 'fafa:request_conflict';
    end if;
    -- 那一次頒的已經全部作廢：不能當成「頒好了」回給控台
    if not exists (select 1 from public.winners w where w.draw_id = v_draw.id and not app.winner_voided(w.id)) then raise exception 'fafa:quiz_award_voided'; end if;
    return app.draw_revealed_view(v_draw);
  end if;
  -- 這個編號已經用在加碼
  if exists (select 1 from public.prizes p where p.event_id = p_event and p.request_id = p_request) then raise exception 'fafa:request_conflict'; end if;

  if v_status = 'draft' then raise exception 'fafa:draw_not_open'; end if;
  if v_status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  if v_epoch <> p_epoch then raise exception 'fafa:control_lost'; end if;
  if app.pending_draw(p_event) is not null then raise exception 'fafa:draw_pending'; end if;
  select * into v_game from public.quiz_games g where g.id = p_game and g.event_id = p_event and g.mode = 'solo';
  if not found then raise exception 'fafa:quiz_game_not_found'; end if;
  if v_game.status <> 'ended' then raise exception 'fafa:quiz_not_ended'; end if;
  if (select count(*) from public.prizes p where p.event_id = p_event and p.kind = 'contest') >= 300 then raise exception 'fafa:too_many_prizes'; end if;

  select coalesce(array_agg(r.attendee_id order by r.rank, r.attendee_id) filter (where not (r.attendee_id = any(v_exclude))), '{}'),
         coalesce(array_agg(r.rank order by r.rank, r.attendee_id) filter (where not (r.attendee_id = any(v_exclude))), '{}'),
         coalesce(array_agg(r.rank order by r.rank, r.attendee_id) filter (where r.attendee_id = any(v_exclude)), '{}')
    into v_ids, v_ranks, v_skipped
    from app.quiz_ranks(p_event, p_game) r where r.rank <= p_top;
  v_count := cardinality(v_ids);
  if cardinality(v_skipped) <> cardinality(v_exclude)
     or (select count(*) from public.attendees a where a.event_id = p_event and a.id = any(v_ids)) <> v_count then
    raise exception 'fafa:quiz_award_changed';
  end if;
  if v_count = 0 then raise exception 'fafa:quiz_award_none'; end if;
  if app.pool_fingerprint(v_ids) <> p_confirm then raise exception 'fafa:quiz_award_changed'; end if;
  if v_count > 300 then raise exception 'fafa:quiz_award_many'; end if;
  if exists (
    select 1 from public.draws d join public.winners w on w.draw_id = d.id
    where d.event_id = p_event and d.rules->'quiz'->>'game' = p_game::text
      and app.norm_key(d.rules->'prize'->>'name') = app.norm_key(v_name)
      and w.attendee_id = any(v_ids) and not app.winner_voided(w.id)) then
    raise exception 'fafa:quiz_award_dup';
  end if;

  insert into public.prizes (org_id, event_id, name, quantity, per_draw, provider, kind, animation, rules, position, request_id, request_body)
    values (v_org, p_event, v_name, v_count, v_count, v_provider, 'contest', 'slot',
            jsonb_build_object('requireEligible', false, 'categories', '[]'::jsonb, 'departments', '[]'::jsonb, 'tags', '[]'::jsonb,
                               'hiredOnOrBefore', null, 'requireCheckedIn', false, 'excludeWinners', false),
            (select coalesce(max(p.position), 0) + 1 from public.prizes p where p.event_id = p_event), p_request, v_body)
    returning * into v_prize;
  insert into public.draws (org_id, event_id, prize_id, round, request_id, count, pool_size, pool_hash, rules, rng, actor_user_id, control_epoch, kind)
    values (v_org, p_event, v_prize.id, 1, p_request, v_count, v_count, app.pool_fingerprint(v_ids),
            jsonb_build_object('prize', jsonb_build_object('name', v_prize.name, 'quantity', v_count, 'perDraw', v_count, 'kind', 'contest',
                                                           'provider', v_prize.provider, 'value', null, 'animation', 'slot', 'version', 1, 'image', null),
                               'assigned', true,
                               -- ranks：得獎者各是第幾名（照順位）；skipped：前幾名裡沒有頒的是第幾名
                               'quiz', jsonb_build_object('game', p_game, 'name', v_game.quiz_name, 'top', p_top,
                                                          'ranks', to_jsonb(v_ranks), 'skipped', to_jsonb(v_skipped))),
            'none (assigned)', p_user, v_epoch, 'assigned')
    returning * into v_draw;
  insert into public.winners (draw_id, org_id, event_id, prize_id, attendee_id, position, name, employee_no, department, category)
    select v_draw.id, v_org, p_event, v_prize.id, a.id, o.n, a.name, a.employee_no, a.department, a.category
    from unnest(v_ids) with ordinality as o(id, n) join public.attendees a on a.id = o.id and a.event_id = p_event;
  if (select count(*) from public.winners w where w.draw_id = v_draw.id) <> v_count then raise exception 'fafa:quiz_award_changed'; end if;
  insert into public.draw_actions (draw_id, org_id, event_id, action, actor_user_id, control_epoch)
    values (v_draw.id, v_org, p_event, 'reveal', p_user, v_epoch);
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, p_user, 'award.quiz', jsonb_build_object('draw', v_draw.id, 'prize', v_prize.id, 'game', p_game, 'top', p_top,
      'count', v_count, 'skipped', cardinality(v_skipped)));
  return app.draw_revealed_view(v_draw);
end $$;

-- 平均分 -----------------------------------------------------------------------
-- 一個桌次的顯示名稱：和 app.table_teams 依桌次分隊同一個寫法（5 和 05 都是「第 5 桌」）；沒有桌次是 null。
create function app.table_team_name(p_label text) returns text
language sql immutable set search_path = public, pg_temp as $$
  select case when btrim(p_label) ~ '^[0-9]{1,9}$' then '第 ' || btrim(p_label)::integer || ' 桌' else nullif(btrim(p_label), '') end
$$;

-- 房間物件呼叫：這一場每個作答的人在哪一桌（部門）、總分、答了幾題（作廢的題目都不算）。不含姓名與編號。
-- 桌次轉成顯示名稱後會撞名、或超過 20 字：和依桌次分隊一樣請主辦先統一，不默默合併。
create function app.quiz_groups(p_event uuid, p_game uuid, p_by text) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if p_by is null or p_by not in ('table', 'dept') then raise exception 'fafa:bad_option'; end if;
  if p_by = 'table' and app.table_teams(p_event) is null then raise exception 'fafa:table_clash'; end if;
  return (
    with g as (select * from public.quiz_games where id = p_game and event_id = p_event and mode = 'solo'),
    t as (
      select a.attendee_id,
        coalesce(sum(a.points) filter (where not (a.idx = any(g.voided))), 0)::integer as s,
        count(*) filter (where not (a.idx = any(g.voided)))::integer as n
      from public.quiz_answers a, g where a.game_id = g.id group by a.attendee_id
    )
    select coalesce(jsonb_agg(jsonb_build_object(
      'g', case p_by when 'table' then app.table_team_name(at.table_label) else nullif(btrim(at.department), '') end, 's', t.s, 'n', t.n)), '[]'::jsonb)
    from t join public.attendees at on at.id = t.attendee_id and at.event_id = p_event);
end $$;

-- 控台的問答面板：多了有幾個部門、最近結束的 20 場個人模式問答（有人作答的）。其餘同 20261216000014。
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
      from public.quizzes z where z.event_id = p_event), '[]'::jsonb))
    from public.events e where e.id = p_event);
end $$;

-- 權限 -----------------------------------------------------------------------
revoke all on function
  app.quiz_ranks(uuid, uuid), app.live_quiz_ranks(uuid, uuid, uuid, integer),
  app.award_quiz(uuid, uuid, integer, uuid, uuid, integer, uuid[], text, text, text),
  app.table_team_name(text), app.quiz_groups(uuid, uuid, text), app.live_quiz_board(uuid, uuid)
  from public, anon, authenticated;
grant execute on function
  app.live_quiz_ranks(uuid, uuid, uuid, integer), app.award_quiz(uuid, uuid, integer, uuid, uuid, integer, uuid[], text, text, text),
  app.quiz_groups(uuid, uuid, text), app.live_quiz_board(uuid, uuid)
  to fafa_app;
