-- O04：設定與彩排隨時切換（AC-ONE-07、08）。進彩排時，把正式活動後來改的名單、獎項、題庫、流程、報到設定帶到彩排分身。
--
-- * 進彩排（app.rehearsal_start）才帶，不是每改一次就帶：彩排到一半，名單和獎項不會突然換掉。外觀與素材照舊馬上帶（20270204000064）。
-- * 每一筆記得是從哪一筆來的（source_id）、上次帶過去時的內容（source_mark）。正式的沒有再改，就不動彩排裡的那一筆。
-- * 已經抽過、答過、報到過的紀錄不變：
--     - 正式刪掉的人：在彩排裡中過獎、答過題、玩過遊戲、傳過照片的留著，只是不能再抽；其他的連報到一起拿掉
--       （報到人數要和現在的名單對得起來）。
--     - 正式刪掉的獎項：彩排抽過的留著。名額改小時，不會小於已經中獎的人數。
-- * 彩排自己現場新增的人與加碼獎不動；之後正式名單加了同一個員工編號，就當成同一個人。
-- * 抽獎還沒揭曉、離線進行中、問答或遊戲進行中不帶（回報 skipped），下次進來再帶。只有正式活動 → 分身這個方向，不會寫到正式活動。
-- * 預設全部已報到：彩排是這樣開始的，後來加的人也算已報到。
--
-- 上線前就開著的彩排沒有記來源：不猜，回報 stale，重新彩排就會對上。
-- 上線順序：先套用這個 migration，再部署 API。舊版 API 配新的資料庫照常能用。
-- 退回：先退回舊版 API，再把 app.rehearsal_start 換回 20270207000067、app.copy_setup 換回 20270211000071、app.enforce_roster_limit 換回 20261215000006、
--   app.prize_pool 換回 20261215000011、app.offline_pack 換回 20270211000071 的版本，
--   drop function app.rehearsal_follow(uuid, uuid), app.attendee_mark(public.attendees), app.prize_mark(public.prizes), app.quiz_mark(public.quizzes), app.live_mark(public.events), app.copy_questions(uuid, uuid);
--   attendees、prizes、quizzes 的 source_id、source_mark，attendees.gone 與 events.twin 拿掉。

do $$ begin
  perform set_config('lock_timeout', '15s', true);
  lock table public.events in share row exclusive mode;
end $$;
-- gone：只有彩排分身會有，正式名單已經刪掉、但彩排裡有結果的人：紀錄留著，不能再抽
alter table public.attendees add column source_id uuid, add column source_mark text, add column gone boolean not null default false;
alter table public.prizes add column source_id uuid, add column source_mark text;
alter table public.quizzes add column source_id uuid, add column source_mark text;
-- 彩排分身才有：allHere（開始時全部已報到）、flow、live（上次帶過去的流程表與報到設定）
alter table public.events add column twin jsonb check (twin is null or (rehearsal_of is not null and jsonb_typeof(twin) = 'object'));
create unique index attendees_source on public.attendees (event_id, source_id) where source_id is not null;
create unique index prizes_source on public.prizes (event_id, source_id) where source_id is not null;
create unique index quizzes_source on public.quizzes (event_id, source_id) where source_id is not null;

-- 內容的指紋：有沒有改過，只比這個
create function app.attendee_mark(a public.attendees) returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select md5(jsonb_build_array(a.employee_no, a.name, a.department, a.table_label, a.category, a.lottery_eligible, a.hire_date, a.diet, a.tags, a.note,
    a.seat_no, a.nickname, a.stage_ok, (select encode(v.code_hash, 'hex') from public.attendee_verify_codes v where v.attendee_id = a.id))::text)
$$;
create function app.prize_mark(p public.prizes) returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select md5(jsonb_build_array(p.name, p.quantity, p.per_draw, p.position, p.provider, p.value, p.animation, p.rules, p.prize_type, p.value_basis, p.auto_reveal,
    (select i.hash from public.prize_images i where i.prize_id = p.id))::text)
$$;
create function app.quiz_mark(z public.quizzes) returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select md5(jsonb_build_array(z.name, z.position, z.game, (select jsonb_agg(jsonb_build_array(x.position, x.kind, x.text, x.options, x.answer, x.time_limit, x.points,
      (select i.hash from public.question_images i where i.question_id = x.id)) order by x.position, x.id)
    from public.questions x where x.quiz_id = z.id))::text)
$$;
create function app.live_mark(e public.events) returns text
language sql immutable set search_path = public, pg_temp as $$
  select md5(jsonb_build_array(e.name, e.event_date, e.starts_at, e.walk_in_lottery, e.self_checkin, e.welcome_names)::text)
$$;
revoke all on function app.attendee_mark(public.attendees), app.prize_mark(public.prizes), app.quiz_mark(public.quizzes), app.live_mark(public.events) from public, anon, authenticated;

-- 其餘同 20261215000006
create or replace function app.enforce_roster_limit() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  r record;
  v_activated boolean;
  v_limit integer;
  v_roster integer;
  v_total integer;
begin
  for r in select distinct n.event_id from new_rows n order by 1 loop
    -- 把正式名單帶到彩排分身（app.rehearsal_follow）：正式那邊已經擋過
    if current_setting('fafa.follow', true) = r.event_id::text then continue; end if;
    -- 同一場活動同時新增時排隊，才不會兩邊各自算到「還沒滿」
    perform pg_advisory_xact_lock(hashtextextended('roster:' || r.event_id::text, 0));
    select e.activated_at is not null, case when e.activated_at is null then 20 else coalesce(e.attendee_limit, 20) end
      into v_activated, v_limit from public.events e where e.id = r.event_id;
    select count(*) filter (where a.source <> 'walk_in'), count(*) into v_roster, v_total
      from public.attendees a where a.event_id = r.event_id;
    if v_roster > v_limit or v_total > (case when v_activated then ceil(v_limit * 1.1) else v_limit end) then
      raise exception 'fafa:roster_limit' using detail = v_limit::text;
    end if;
  end loop;
  return null;
end $$;

-- 其餘同 20261215000011。只多一個條件：正式名單已經刪掉的人（只有彩排分身會有）不在獎池裡；正式活動的抽獎不變
create or replace function app.prize_pool(p_event uuid, p_rules jsonb, p_prize uuid) returns setof uuid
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
  where a.event_id = p_event and not a.gone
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

-- 其餘同 20270211000071。離線的名單也不含他們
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
      from public.attendees a where a.event_id = e.id and not a.gone), '[]'::jsonb),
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

create function app.copy_questions(p_from uuid, p_to uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare q record;
begin
  for q in select x.*, z.event_id as to_event from public.questions x join public.quizzes z on z.id = p_to where x.quiz_id = p_from order by x.position, x.id loop
    with made as (
      insert into public.questions (org_id, event_id, quiz_id, position, kind, text, options, answer, time_limit, points)
        values (q.org_id, q.to_event, p_to, q.position, q.kind, q.text, q.options, q.answer, q.time_limit, q.points)
        returning id)
    insert into public.question_images (question_id, org_id, event_id, content_type, bytes, hash)
      select made.id, i.org_id, q.to_event, i.content_type, i.bytes, i.hash from made join public.question_images i on i.question_id = q.id;
  end loop;
end $$;
revoke all on function app.copy_questions(uuid, uuid) from public, anon, authenticated;

-- 其餘同 20270211000071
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
begin
  -- 彩排分身的獎項、題庫、流程表由 app.rehearsal_follow 帶（要記來源，之後才跟得上）
  -- 獎項：只複製後台設定的；現場加碼、指定頒獎、問答名次的獎是那一場現場產生的，不帶過去
  for r in select * from public.prizes p where p.event_id = p_from and p.kind = 'normal' and not v_twin order by p.position, p.created_at, p.id loop
    insert into public.prizes (org_id, event_id, name, quantity, per_draw, position, provider, value, kind, animation, rules, prize_type, value_basis, auto_reveal)
      values (r.org_id, p_to, r.name, r.quantity, r.per_draw, r.position, r.provider, r.value, r.kind, r.animation, r.rules, r.prize_type, r.value_basis, r.auto_reveal)
      returning id into v_new;
    v_map := v_map || jsonb_build_object(r.id, v_new);
    insert into public.prize_images (prize_id, org_id, event_id, content_type, bytes, hash)
      select v_new, i.org_id, p_to, i.content_type, i.bytes, i.hash from public.prize_images i where i.prize_id = r.id;
  end loop;

  for r in select * from public.quizzes z where z.event_id = p_from and not v_twin order by z.position, z.created_at, z.id loop
    insert into public.quizzes (org_id, event_id, name, position, game) values (r.org_id, p_to, r.name, r.position, r.game) returning id into v_new;
    v_map := v_map || jsonb_build_object(r.id, v_new);
    perform app.copy_questions(r.id, v_new);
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

  if v_twin then return; end if;
  -- 節目流程表：指到複製出來的獎項、題庫、出場頁、圖片；沒有帶過去的（例如現場加碼）拿掉
  select f.settings->'flow' into v_flow from public.events f where f.id = p_from;
  update public.events e
    set settings = case when jsonb_typeof(v_flow) = 'array' then jsonb_set(e.settings, '{flow}', coalesce((
          select jsonb_agg(case when x.i ? 'ref' then jsonb_set(x.i, '{ref}', v_map->(x.i->>'ref')) else x.i end order by x.n)
          from jsonb_array_elements(v_flow) with ordinality x(i, n) where not x.i ? 'ref' or v_map ? (x.i->>'ref')), '[]'::jsonb))
        else e.settings - 'flow' end
    where e.id = p_to;
end $$;

/* 把正式活動（p_from）現在的設定帶到分身（p_to）。剛開始彩排時分身是空的，走的是同一段：全部當成新的。
   呼叫前兩場都已經鎖住（先正式、再分身）。回傳 changed（有動到）、same（沒有要帶的）、skipped（現在不能動，這次沒帶）。 */
create function app.rehearsal_follow(p_from uuid, p_to uuid) returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  f public.events;
  t public.events;
  v_names boolean := false;
  v_items boolean := false;
  v_live boolean := false;
  v_flow jsonb;
  v_mark text;
  v_id uuid;
  v_n integer;
  v_gone uuid[];
  r record;
begin
  select * into f from public.events where id = p_from;
  select * into t from public.events where id = p_to and rehearsal_of = p_from;
  if t.id is null then raise exception 'fafa:event_not_found'; end if;
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_to::text, 0));
  -- 名單、獎項、題目正在用：抽獎還沒揭曉、問答或遊戲進行中（題目圖片要讀原來的那一份）、某台電腦離線進行中（手上是下載時的那一份）
  if t.offline_since is not null or app.pending_draw(p_to) is not null
    or exists (select 1 from public.quiz_games g where g.event_id = p_to and g.status = 'running')
    or exists (select 1 from public.party_games g where g.event_id = p_to and g.status = 'running') then return 'skipped'; end if;

  -- ===== 名單 =====
  create temp table if not exists follow_people (id uuid primary key, mark text not null) on commit drop;
  truncate pg_temp.follow_people;
  insert into pg_temp.follow_people select a.id, app.attendee_mark(a) from public.attendees a where a.event_id = p_from;

  -- 正式名單刪掉的人：沒有留下結果的拿掉；中過獎、答過題、玩過遊戲、傳過照片的留著，只是不再參加抽獎
  select coalesce(array_agg(n.id), '{}') into v_gone from public.attendees n
    where n.event_id = p_to and n.source_id is not null and not exists (select 1 from pg_temp.follow_people p where p.id = n.source_id);
  if v_gone <> '{}' then
    update public.attendees n set lottery_eligible = false, gone = true
      where n.id = any (v_gone) and not n.gone and (
        exists (select 1 from public.winners w where w.event_id = p_to and w.attendee_id = n.id)
        or exists (select 1 from public.quiz_answers q where q.event_id = p_to and q.attendee_id = n.id)
        or exists (select 1 from public.party_games g where g.event_id = p_to and n.id = any (g.winners))
        or exists (select 1 from public.wall_photos w where w.event_id = p_to and w.attendee_id = n.id));
    get diagnostics v_n = row_count;
    v_names := v_names or v_n > 0;
    select coalesce(array_agg(x), '{}') into v_gone from unnest(v_gone) x
      where not exists (select 1 from public.winners w where w.event_id = p_to and w.attendee_id = x)
        and not exists (select 1 from public.quiz_answers q where q.event_id = p_to and q.attendee_id = x)
        and not exists (select 1 from public.party_games g where g.event_id = p_to and x = any (g.winners))
        and not exists (select 1 from public.wall_photos w where w.event_id = p_to and w.attendee_id = x);
    delete from public.checkin_events c where c.event_id = p_to and c.attendee_id = any (v_gone);
    delete from public.attendees n where n.event_id = p_to and n.id = any (v_gone);
    v_names := v_names or v_gone <> '{}';
  end if;

  -- 彩排現場新增的人，後來正式名單也加了同一個員工編號：當成同一個人
  update public.attendees n set source_id = a.id, source_mark = ''
    from public.attendees a
    where n.event_id = p_to and n.source_id is null and n.employee_no is not null and a.event_id = p_from and a.employee_no = n.employee_no
      and not exists (select 1 from public.attendees m where m.event_id = p_to and m.source_id = a.id);

  -- 改過的人。員工編號可能互換：先清空再一次填上
  update public.attendees n set employee_no = null
    from pg_temp.follow_people p join public.attendees a on a.id = p.id
    where n.event_id = p_to and n.source_id = p.id and n.source_mark <> p.mark and n.employee_no is distinct from a.employee_no;
  -- 分身裡別的人還占著正式名單的編號（留著的舊人、彩排現場新增或改過的人）：讓出來，中獎紀錄是抽出當下的快照，不受影響
  update public.attendees n set employee_no = null
    where n.event_id = p_to and n.employee_no is not null
      and exists (select 1 from public.attendees a where a.event_id = p_from and a.employee_no = n.employee_no)
      and not exists (select 1 from public.attendees a where a.event_id = p_from and a.id = n.source_id and a.employee_no = n.employee_no);
  create temp table if not exists follow_codes (id uuid primary key) on commit drop;
  truncate pg_temp.follow_codes;
  with done as (
    update public.attendees n set employee_no = a.employee_no, name = a.name, department = a.department, table_label = a.table_label, category = a.category,
        lottery_eligible = a.lottery_eligible, hire_date = a.hire_date, diet = a.diet, tags = a.tags, note = a.note, seat_no = a.seat_no,
        nickname = a.nickname, stage_ok = a.stage_ok, source_mark = p.mark
      from pg_temp.follow_people p join public.attendees a on a.id = p.id
      where n.event_id = p_to and n.source_id = p.id and n.source_mark <> p.mark
      returning n.id)
  insert into pg_temp.follow_codes select id from done;

  -- 新的人。短編號盡量和正式的一樣；被彩排現場新增的人用掉了就往後排
  select greatest(t.short_id_seq, f.short_id_seq) into v_n;
  -- 人數上限在正式活動那邊已經擋過；分身多了留著的舊人，不再擋一次
  perform set_config('fafa.follow', p_to::text, true);
  with fresh as (
    select a.*, p.mark,
        exists (select 1 from public.attendees x where x.event_id = p_to and x.short_id = a.short_id) as taken
      from pg_temp.follow_people p join public.attendees a on a.id = p.id
      where not exists (select 1 from public.attendees n where n.event_id = p_to and n.source_id = p.id)),
  made as (
    insert into public.attendees (org_id, event_id, short_id, employee_no, name, department, table_label, category, source,
                                  lottery_eligible, hire_date, diet, tags, note, seat_no, nickname, stage_ok, source_id, source_mark)
      select x.org_id, p_to, case when x.taken then v_n + row_number() over (partition by x.taken order by x.short_id) else x.short_id end,
             x.employee_no, x.name, x.department, x.table_label, x.category, x.source,
             x.lottery_eligible, x.hire_date, x.diet, x.tags, x.note, x.seat_no, x.nickname, x.stage_ok, x.id, x.mark
      from fresh x
      returning id, org_id),
  here as (
    insert into public.checkin_events (id, org_id, event_id, attendee_id, kind, method, station_id, occurred_at)
      select gen_random_uuid(), m.org_id, p_to, m.id, 'checkin', 'search', null, clock_timestamp() from made m where t.twin->>'allHere' = 'true')
  insert into pg_temp.follow_codes select id from made;
  perform set_config('fafa.follow', '', true);
  delete from public.attendee_verify_codes c where c.event_id = p_to and c.attendee_id in (select id from pg_temp.follow_codes);
  insert into public.attendee_verify_codes (attendee_id, org_id, event_id, code_hash)
    select n.id, v.org_id, p_to, v.code_hash from pg_temp.follow_codes x
    join public.attendees n on n.id = x.id join public.attendee_verify_codes v on v.attendee_id = n.source_id and v.event_id = p_from;
  -- 彩排現場新增的人和正式名單的人同名又同一個驗證碼：自助報到會認不出是誰，拿掉彩排那一位的驗證碼
  delete from public.attendee_verify_codes c using public.attendees n
    where c.event_id = p_to and n.id = c.attendee_id and (n.source_id is null or n.gone) and exists (
      select 1 from public.attendee_verify_codes v join public.attendees a on a.id = v.attendee_id
        where v.event_id = p_to and v.code_hash = c.code_hash and a.id <> n.id and a.source_id is not null and not a.gone and app.norm_key(a.name) = app.norm_key(n.name));
  v_names := v_names or exists (select 1 from pg_temp.follow_codes);
  select greatest(v_n, coalesce(max(n.short_id), 0)) into v_n from public.attendees n where n.event_id = p_to;

  -- ===== 獎項 =====（加碼、指定頒獎、名次獎是現場產生的，兩邊各自的，不帶）
  delete from public.prizes n where n.event_id = p_to and n.source_id is not null
    and not exists (select 1 from public.prizes p where p.id = n.source_id and p.event_id = p_from)
    and not exists (select 1 from public.draws d where d.prize_id = n.id);
  get diagnostics v_n = row_count;
  v_items := v_n > 0;
  for r in select p.*, app.prize_mark(p) as mark, n.id as twin_id from public.prizes p left join public.prizes n on n.event_id = p_to and n.source_id = p.id
      where p.event_id = p_from and p.kind = 'normal' and n.source_mark is distinct from app.prize_mark(p) order by p.position, p.created_at, p.id loop
    v_items := true;
    if r.twin_id is null then
      insert into public.prizes (org_id, event_id, name, quantity, per_draw, position, provider, value, kind, animation, rules, prize_type, value_basis, auto_reveal, source_id, source_mark)
        values (r.org_id, p_to, r.name, r.quantity, r.per_draw, r.position, r.provider, r.value, r.kind, r.animation, r.rules, r.prize_type, r.value_basis, r.auto_reveal, r.id, r.mark)
        returning id into v_id;
    else
      v_id := r.twin_id;
      update public.prizes n set name = r.name, quantity = greatest(r.quantity, (select count(*) from app.valid_winners(p_to) w where w.prize_id = n.id)::integer),
          per_draw = r.per_draw, position = r.position, provider = r.provider, value = r.value, animation = r.animation, rules = r.rules,
          prize_type = r.prize_type, value_basis = r.value_basis, auto_reveal = r.auto_reveal, source_mark = r.mark, version = n.version + 1, updated_at = now()
        where n.id = v_id;
    end if;
    delete from public.prize_images i where i.prize_id = v_id;
    insert into public.prize_images (prize_id, org_id, event_id, content_type, bytes, hash)
      select v_id, i.org_id, p_to, i.content_type, i.bytes, i.hash from public.prize_images i where i.prize_id = r.id;
  end loop;

  -- ===== 題庫 =====（結束的問答用的是開始當下存的題目，換掉題庫不影響）
  delete from public.quizzes n where n.event_id = p_to and n.source_id is not null
    and not exists (select 1 from public.quizzes z where z.id = n.source_id and z.event_id = p_from);
  get diagnostics v_n = row_count;
  v_items := v_items or v_n > 0;
  for r in select z.*, app.quiz_mark(z) as mark, n.id as twin_id from public.quizzes z left join public.quizzes n on n.event_id = p_to and n.source_id = z.id
      where z.event_id = p_from and n.source_mark is distinct from app.quiz_mark(z) order by z.position, z.created_at, z.id loop
    v_items := true;
    if r.twin_id is null then
      insert into public.quizzes (org_id, event_id, name, position, game, source_id, source_mark) values (r.org_id, p_to, r.name, r.position, r.game, r.id, r.mark) returning id into v_id;
    else
      v_id := r.twin_id;
      delete from public.questions x where x.quiz_id = v_id;
      update public.quizzes n set name = r.name, position = r.position, game = r.game, source_mark = r.mark, version = n.version + 1, updated_at = now() where n.id = v_id;
    end if;
    perform app.copy_questions(r.id, v_id);
  end loop;

  -- ===== 流程表 ===== 指到分身裡的那一份；沒有帶過去的（例如正式的加碼獎）拿掉。正式的沒有再改就不動彩排裡排的
  v_mark := md5(coalesce(f.settings->'flow', 'null'::jsonb)::text);
  if t.twin->>'flow' is distinct from v_mark then
    if jsonb_typeof(f.settings->'flow') = 'array' then
      select coalesce(jsonb_agg(case when x.i ? 'ref' then jsonb_set(x.i, '{ref}', to_jsonb(m.id)) else x.i end order by x.n), '[]'::jsonb) into v_flow
        from jsonb_array_elements(f.settings->'flow') with ordinality x(i, n)
        left join lateral (
          select n.id from public.prizes n where n.event_id = p_to and n.source_id::text = x.i->>'ref'
          union all select n.id from public.quizzes n where n.event_id = p_to and n.source_id::text = x.i->>'ref'
          union all select n.id from public.stage_images n where n.event_id = p_to and n.source_id::text = x.i->>'ref'
          union all select n.id from public.intros n where n.event_id = p_to and n.source_id::text = x.i->>'ref') m on true
        where not x.i ? 'ref' or m.id is not null;
      update public.events e set settings = jsonb_set(e.settings, '{flow}', v_flow) where e.id = p_to;
    else
      update public.events e set settings = e.settings - 'flow' where e.id = p_to;
    end if;
    v_items := true;
  end if;

  -- ===== 活動名稱、日期與報到設定 =====
  v_live := t.twin->>'live' is distinct from app.live_mark(f);
  update public.events e set
      name = case when v_live then left('【彩排】' || f.name, 100) else e.name end,
      event_date = case when v_live then f.event_date else e.event_date end, starts_at = case when v_live then f.starts_at else e.starts_at end,
      walk_in_lottery = case when v_live then f.walk_in_lottery else e.walk_in_lottery end,
      self_checkin = case when v_live then f.self_checkin else e.self_checkin end, welcome_names = case when v_live then f.welcome_names else e.welcome_names end,
      activated_at = f.activated_at, attendee_limit = f.attendee_limit,
      short_id_seq = greatest(e.short_id_seq, f.short_id_seq, (select coalesce(max(n.short_id), 0) from public.attendees n where n.event_id = p_to)),
      roster_version = e.roster_version + case when v_names then 1 else 0 end,
      twin = coalesce(e.twin, '{}'::jsonb) || jsonb_build_object('flow', v_mark, 'live', app.live_mark(f))
    where e.id = p_to;
  return case when v_names or v_items or v_live then 'changed' else 'same' end;
end $$;
revoke all on function app.rehearsal_follow(uuid, uuid) from public, anon, authenticated;

-- 其餘同 20270207000067
create or replace function app.rehearsal_start(p_event uuid, p_code text, p_all_here boolean) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  e public.events;
  v_id uuid;
  v_old public.events;
  v_follow text;
begin
  if v_org is null then raise exception 'fafa:not_member'; end if;
  select * into e from public.events where id = p_event and org_id = v_org for update;
  if e.id is null then raise exception 'fafa:event_not_found'; end if;
  if e.rehearsal_of is not null then raise exception 'fafa:is_rehearsal'; end if;
  if e.status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  select * into v_old from public.events x where x.rehearsal_of = p_event for update;
  if v_old.id is not null then
    -- 回到進行中的彩排：帶入後來改的設定，彩排的紀錄不動。stale：舊版開的彩排，分不出哪一筆是哪一筆
    if v_old.twin is null or v_old.status in ('ended', 'readonly') then return jsonb_build_object('id', v_old.id, 'created', false, 'changed', false, 'stale', true); end if;
    v_follow := app.rehearsal_follow(p_event, v_old.id);
    return jsonb_build_object('id', v_old.id, 'created', false, 'changed', v_follow = 'changed') || case when v_follow = 'skipped' then '{"skipped": true}'::jsonb else '{}'::jsonb end;
  end if;

  insert into public.events (org_id, code, name, event_date, starts_at, activated_at, attendee_limit, settings, primary_color, theme,
                             walk_in_lottery, self_checkin, welcome_names, short_id_seq, rehearsal_of, twin)
    -- 名稱加上「【彩排】」：匯出的清冊、手機頁、報到站、後台標題都用活動名稱，這樣每個地方都看得出是彩排
    values (e.org_id, p_code, left('【彩排】' || e.name, 100), e.event_date, e.starts_at, e.activated_at, e.attendee_limit, e.settings, e.primary_color, e.theme,
            e.walk_in_lottery, e.self_checkin, e.welcome_names, e.short_id_seq, e.id, jsonb_build_object('allHere', coalesce(p_all_here, false)))
    returning id into v_id;

  insert into public.event_assets (event_id, org_id, kind, content_type, bytes, hash)
    select v_id, s.org_id, s.kind, s.content_type, s.bytes, s.hash from public.event_assets s where s.event_id = p_event;

  perform app.copy_setup(p_event, v_id);

  -- 名單、獎項、題庫、流程：和之後再進來時走同一段
  perform app.rehearsal_follow(p_event, v_id);

  -- 彩排一開始就開放報到（分片數和正式的同一個算法，要先有名單）
  perform app.open_checkin(v_id);

  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'rehearsal.start', jsonb_build_object('all_here', coalesce(p_all_here, false)));
  return jsonb_build_object('id', v_id, 'created', true);
end $$;
