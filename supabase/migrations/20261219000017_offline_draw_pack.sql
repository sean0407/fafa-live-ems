-- T16：離線抽獎要用的資料放進離線資料包（只有主控的控台拿得到）。
-- 不新增資料表；只改 app.offline_pack 的內容：
--   draws      已揭曉、沒被整輪取消的每一輪：獎項快照、得獎者（含作廢狀態與領取狀態）。
--              離線時算獎項剩餘、缺額、獎池（「中過獎的不再抽」「在這個獎項被作廢過的不再抽到」）都要用。
--   lastSeq    最後一輪抽獎的序號（離線產生的接著往下編）。
--   pendingDraw 還沒揭曉的那一輪（只有編號、獎項、人數、種類；得獎者不給，揭曉前只有伺服器知道）。離線時只能整輪取消它。
--   prizes[].round 這個獎項已經用到第幾輪（含取消的）。
-- 回滾：把 app.offline_pack 換回 20261217000015 的版本（重新執行該檔的 create function 那一段，先 drop）。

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
        'kind', p.kind, 'animation', p.animation, 'rules', p.rules, 'version', p.version,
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
      from public.quizzes z where z.event_id = e.id), '[]'::jsonb))
    into v_pack from public.events e where e.id = p_event;
  -- 名單下載到裝置上：每個主控世代記一次（之後定期更新不重複記）
  if not exists (select 1 from public.audit_log l where l.event_id = p_event and l.action = 'offline.pack' and (l.detail->>'epoch')::integer = v_epoch) then
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (v_org, p_event, p_user, 'offline.pack', jsonb_build_object('epoch', v_epoch, 'people', jsonb_array_length(v_pack->'roster')));
  end if;
  return v_pack;
end $$;
