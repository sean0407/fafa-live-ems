-- G07：團康遊戲的贏家直接帶進「指定頒獎」（AC-GAM-10）。
--
-- * 贏家由房間在遊戲結束時記進 party_games（app.party_finish）；提早結束的沒有贏家，winners 會清空。
-- * 頒獎（app.award_party）沿用指定頒獎的資料結構：prizes.kind、draws.kind 都是 'assigned'，不是抽獎，得到的人照樣能抽獎。
--   呼叫端只能說哪一場、不頒給誰、什麼獎，不能說頒給誰；另外帶操作者確認時看到的那批人的指紋，和資料庫的不一樣就不頒。
-- * 頒獎當下已經取消報到或從名單刪掉的人不頒。
-- * 哪一場遊戲記在 draws.rules 的 party（編號與遊戲種類，沒有姓名）。
--
-- 上線順序：先套用這個檔，再部署同一個 commit 的 Worker。舊的 Worker 用 app.party_end，照常能用（那幾場不能帶贏家頒獎）。
-- 回滾：先回滾 Worker，再執行
--   drop function app.award_party(uuid, uuid, integer, uuid, uuid, uuid[], text, text, text), app.live_party_winners(uuid, uuid),
--     app.party_finish(uuid, uuid, uuid[]);
--   alter table public.party_games drop column finished;
--   已經頒出的獎是正式的得獎紀錄，留著（和一般的指定頒獎一樣顯示）。

alter table public.party_games add column finished boolean not null default false;

-- 房間呼叫：遊戲結束，記下最後的贏家。已經記過的不改（再送一次是同一份）
create function app.party_finish(p_event uuid, p_game uuid, p_winners uuid[]) returns void
language sql security definer set search_path = public, pg_temp as $$
  update public.party_games set status = 'ended', ended_at = coalesce(ended_at, now()), winners = coalesce(p_winners, '{}'), finished = true
  where id = p_game and event_id = p_event and not finished
$$;

-- 控台：最近結束、有贏家的 50 場，各是哪些人。saved：最近結束而且結果存好的（含沒有贏家的），控台靠它知道剛結束的那一場存好了沒。gone：已經取消報到或從名單刪掉，不能頒；won：這一場已經給過他的獎（v 是已作廢）
create function app.live_party_winners(p_event uuid, p_user uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.live_org(p_event, p_user);
begin
  return (
    with here as materialized (select c.attendee_id from app.event_checkins(p_event) c),
    g as (select * from public.party_games x where x.event_id = p_event and x.finished and cardinality(x.winners) > 0 order by x.ended_at desc, x.id limit 50)
    select jsonb_build_object('saved', coalesce((select jsonb_agg(s.id) from (select x.id from public.party_games x where x.event_id = p_event and x.finished order by x.ended_at desc, x.id limit 50) s), '[]'::jsonb),
      'games', coalesce(jsonb_agg(jsonb_build_object('id', g.id, 'kind', g.kind, 'at', g.ended_at,
      'rows', (select jsonb_agg(jsonb_build_object('id', w.id, 'name', a.name, 'department', a.department, 'employeeNo', a.employee_no,
          'gone', a.id is null or not exists (select 1 from here h where h.attendee_id = w.id),
          'won', coalesce((select jsonb_agg(jsonb_build_object('prize', d.rules->'prize'->>'name', 'v', app.winner_voided(x.id)) order by d.seq)
            from public.draws d join public.winners x on x.draw_id = d.id
            where d.event_id = p_event and d.rules->'party'->>'game' = g.id::text and x.attendee_id = w.id), '[]'::jsonb)) order by a.name, w.id)
        from unnest(g.winners) as w(id) left join public.attendees a on a.id = w.id and a.event_id = p_event)) order by g.ended_at desc, g.id), '[]'::jsonb))
    from g);
end $$;

create function app.award_party(p_event uuid, p_user uuid, p_epoch integer, p_request uuid, p_game uuid, p_exclude uuid[],
  p_name text, p_provider text, p_confirm text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  v_status text;
  v_epoch integer;
  v_game public.party_games;
  v_prize public.prizes;
  v_draw public.draws;
  v_name text := btrim(coalesce(p_name, ''));
  v_provider text := nullif(btrim(coalesce(p_provider, '')), '');
  v_exclude uuid[];
  v_body jsonb;
  v_ids uuid[];
  v_count integer;
begin
  if p_request is null or p_epoch is null or p_game is null or p_confirm is null or p_confirm !~ '^[0-9a-f]{64}$' then raise exception 'fafa:bad_option'; end if;
  if char_length(v_name) not between 1 and 60 or char_length(coalesce(v_provider, 'x')) > 60 then raise exception 'fafa:bad_prize'; end if;
  select coalesce(array_agg(distinct x order by x), '{}') into v_exclude from unnest(p_exclude) x where x is not null;
  v_body := jsonb_build_object('name', v_name, 'provider', v_provider, 'party', p_game, 'exclude', to_jsonb(v_exclude), 'confirm', p_confirm);
  select e.status, e.control_epoch into v_status, v_epoch from public.events e where e.id = p_event for share;
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_event::text, 0));

  select * into v_draw from public.draws d where d.event_id = p_event and d.request_id = p_request;
  if found then
    if v_draw.rules->'party' is null
       or (select p.request_body from public.prizes p where p.id = v_draw.prize_id) is distinct from v_body then
      raise exception 'fafa:request_conflict';
    end if;
    if not exists (select 1 from public.winners w where w.draw_id = v_draw.id and not app.winner_voided(w.id)) then raise exception 'fafa:quiz_award_voided'; end if;
    return app.draw_revealed_view(v_draw);
  end if;
  if exists (select 1 from public.prizes p where p.event_id = p_event and p.request_id = p_request) then raise exception 'fafa:request_conflict'; end if;

  if v_status = 'draft' then raise exception 'fafa:draw_not_open'; end if;
  if v_status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  if v_epoch <> p_epoch then raise exception 'fafa:control_lost'; end if;
  if app.pending_draw(p_event) is not null then raise exception 'fafa:draw_pending'; end if;
  select * into v_game from public.party_games g where g.id = p_game and g.event_id = p_event and g.finished;
  if not found then raise exception 'fafa:party_no_winners'; end if;
  if (select count(*) from public.prizes p where p.event_id = p_event and p.kind = 'assigned') >= 300 then raise exception 'fafa:too_many_prizes'; end if;

  if exists (select 1 from unnest(v_exclude) x where not (x = any(v_game.winners))) then raise exception 'fafa:party_award_changed'; end if;
  select coalesce(array_agg(a.id order by a.name, a.id), '{}') into v_ids from public.attendees a
    where a.event_id = p_event and a.id = any(v_game.winners) and not (a.id = any(v_exclude))
      and exists (select 1 from app.event_checkins(p_event) c where c.attendee_id = a.id);
  v_count := cardinality(v_ids);
  if v_count = 0 then raise exception 'fafa:quiz_award_none'; end if;
  -- 確認之後有人被取消報到、被刪掉：和確認的不是同一批人，不頒，請操作者重看
  if app.pool_fingerprint(v_ids) <> p_confirm then raise exception 'fafa:party_award_changed'; end if;
  if v_count > 300 then raise exception 'fafa:quiz_award_many'; end if;
  if exists (
    select 1 from public.draws d join public.winners w on w.draw_id = d.id
    where d.event_id = p_event and d.rules->'party'->>'game' = p_game::text
      and app.norm_key(d.rules->'prize'->>'name') = app.norm_key(v_name)
      and w.attendee_id = any(v_ids) and not app.winner_voided(w.id)) then
    raise exception 'fafa:party_award_dup';
  end if;

  insert into public.prizes (org_id, event_id, name, quantity, per_draw, provider, kind, animation, rules, position, request_id, request_body)
    values (v_org, p_event, v_name, v_count, v_count, v_provider, 'assigned', 'slot',
            jsonb_build_object('requireEligible', false, 'categories', '[]'::jsonb, 'departments', '[]'::jsonb, 'tags', '[]'::jsonb,
                               'hiredOnOrBefore', null, 'requireCheckedIn', false, 'excludeWinners', false),
            (select coalesce(max(p.position), 0) + 1 from public.prizes p where p.event_id = p_event), p_request, v_body)
    returning * into v_prize;
  insert into public.draws (org_id, event_id, prize_id, round, request_id, count, pool_size, pool_hash, rules, rng, actor_user_id, control_epoch, kind)
    values (v_org, p_event, v_prize.id, 1, p_request, v_count, v_count, app.pool_fingerprint(v_ids),
            jsonb_build_object('prize', jsonb_build_object('name', v_prize.name, 'quantity', v_count, 'perDraw', v_count, 'kind', 'assigned',
                                                           'provider', v_prize.provider, 'value', null, 'animation', 'slot', 'version', 1, 'image', null),
                               'assigned', true, 'party', jsonb_build_object('game', p_game, 'kind', v_game.kind)),
            'none (assigned)', p_user, v_epoch, 'assigned')
    returning * into v_draw;
  insert into public.winners (draw_id, org_id, event_id, prize_id, attendee_id, position, name, employee_no, department, category)
    select v_draw.id, v_org, p_event, v_prize.id, a.id, o.n, a.name, a.employee_no, a.department, a.category
    from unnest(v_ids) with ordinality as o(id, n) join public.attendees a on a.id = o.id and a.event_id = p_event;
  if (select count(*) from public.winners w where w.draw_id = v_draw.id) <> v_count then raise exception 'fafa:party_award_changed'; end if;
  insert into public.draw_actions (draw_id, org_id, event_id, action, actor_user_id, control_epoch)
    values (v_draw.id, v_org, p_event, 'reveal', p_user, v_epoch);
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, p_user, 'award.party', jsonb_build_object('draw', v_draw.id, 'prize', v_prize.id, 'game', p_game, 'kind', v_game.kind, 'count', v_count));
  return app.draw_revealed_view(v_draw);
end $$;

revoke all on function app.party_finish(uuid, uuid, uuid[]), app.live_party_winners(uuid, uuid),
  app.award_party(uuid, uuid, integer, uuid, uuid, uuid[], text, text, text) from public, anon, authenticated;
grant execute on function app.party_finish(uuid, uuid, uuid[]), app.live_party_winners(uuid, uuid),
  app.award_party(uuid, uuid, integer, uuid, uuid, uuid[], text, text, text) to fafa_app;
