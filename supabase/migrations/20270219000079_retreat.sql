-- O06：退回並清除（AC-ONE-10～13、D5～D9）。正式開始之後退回設定或彩排：這一輪的紀錄整份搬進 7 天備份再清掉。
--
-- * events.round：第幾輪。退回就換一個新的號碼；復原換回原本的。報到站的離線紀錄帶著它，不同輪的不會入帳。
-- * events.epoch_floor：主控世代比這個小的離線紀錄是之前那一輪的，同樣不入帳。
-- * cleared_rounds：每次退回一筆（誰、什麼時候、清掉幾筆、留到什麼時候）。備份刪掉之後這一筆的數字還在。
-- * cleared_records、cleared_photos：那一輪的每一筆原始紀錄，照原樣放回去就是復原。
-- * 抽獎相關的表平常只能新增：只有在「這一輪正在搬」的同一筆交易裡才能刪（app.forbid_change 看 busy）。
--
-- 上線順序：先套用這個 migration，再部署 API。舊版 API 配新的資料庫照常能用（沒有退回，round 都是 0）。
-- 退回：先退回舊版 API，再執行（備份會一起刪掉，先確認沒有人要復原）
--   drop trigger checkin_events_round on public.checkin_events; drop function app.guard_round();
--   drop trigger attendees_cleared_gone on public.attendees; drop trigger event_cleared_purged on public.events; drop trigger event_cleared_winners on public.events;
--   drop function app.event_retreat(uuid, jsonb, text), app.event_restore(uuid), app.cleared_list(uuid), app.cleared_view(uuid), app.rounds_tidy_now(), app.round_counts(uuid),
--     app.round_tables(), app.round_where(text), app.round_any(uuid), app.round_open(uuid), app.round_look(uuid), app.cleared_forget(), app.drop_purged_rounds(), app.late_list(uuid), app.cleared_owner(), app.cleared_of(uuid, uuid), app.event_round(uuid);
--   app.forbid_change 換回 20261215000010、app.control_ingest 換回 20270114000043、app.station_sync 與 app.station_here 換回 20261218000016、
--   app.station_pack 換回 20270207000067、app.sync_key 換回 20261218000016、app.control_pack_extra 換回 20261220000018、app.audit_write 換回 20270117000046；
--   drop table public.cleared_photos, public.cleared_records, public.cleared_rounds; alter table public.offline_records drop column about;
--   update public.data_registry set has_personal_data = false where table_name = 'offline_records';
--   delete from public.data_registry where table_name in ('cleared_rounds', 'cleared_records', 'cleared_photos');
--   alter table public.events drop column round, drop column round_last, drop column epoch_floor, drop column round_at, drop column round_shards;

do $$ begin perform set_config('lock_timeout', '15s', true); end $$;

alter table public.events add column round integer not null default 0, add column round_last integer not null default 0, add column epoch_floor integer not null default 0,
  -- 上一次換輪的時間與那時的分片數：房間沒清到的，排程照這個再清一次
  add column round_at timestamptz, add column round_shards integer not null default 0;
-- 退回之前的報到，補傳時不入帳：記下是誰，給擁有者看
alter table public.offline_records add column about jsonb;

create table public.cleared_rounds (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  event_id uuid not null,
  round integer not null,
  counts jsonb not null,
  -- 退回前的狀態，復原時放回去
  was jsonb not null,
  cleared_by uuid,
  cleared_at timestamptz not null default now(),
  keep_until timestamptz not null,
  -- 名單上有人刪掉了：那個人的部分也從備份拿掉，這一輪不能再整份復原
  broken boolean not null default false,
  restored_at timestamptz,
  restored_by uuid,
  -- 只在搬的那一筆交易裡是 true
  busy boolean not null default false,
  foreign key (event_id, org_id) references public.events(id, org_id) on delete cascade
);
create index cleared_rounds_event_idx on public.cleared_rounds(event_id, cleared_at);
create table public.cleared_records (
  round_id uuid not null references public.cleared_rounds(id) on delete cascade,
  event_id uuid not null,
  tbl text not null,
  part integer not null,
  rows jsonb not null,
  primary key (round_id, tbl, part)
);
create table public.cleared_photos (
  round_id uuid not null references public.cleared_rounds(id) on delete cascade,
  event_id uuid not null,
  photo_id uuid not null,
  bytes bytea not null,
  primary key (round_id, photo_id)
);
alter table public.cleared_rounds enable row level security;
alter table public.cleared_records enable row level security;
alter table public.cleared_photos enable row level security;
-- 不給 fafa_app 直接權限：讀寫都經由下面的函式
revoke all on public.cleared_rounds, public.cleared_records, public.cleared_photos from anon, authenticated, fafa_app;
insert into public.data_registry (table_name, has_personal_data, retention, purge) values
  ('cleared_rounds', false, '活動刪除時一起刪（退回並清除的次數與筆數，沒有姓名）', 'with_event'),
  ('cleared_records', true, '退回後 7 天；活動資料刪除時一起刪', 'event'),
  ('cleared_photos', true, '退回後 7 天；活動資料刪除時一起刪', 'event');
-- 沒入帳的現場新增會留下名字（about）
update public.data_registry set has_personal_data = true where table_name = 'offline_records';

create or replace function app.forbid_change() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'DELETE' then
    -- 由上層資料（活動、組織）的刪除帶動時，這裡是第二層以上的觸發
    if pg_trigger_depth() > 1 then return old; end if;
    -- 退回並清除：已經整份搬進備份的那一筆交易裡才放行（app.event_retreat，別的交易看不到 busy）
    if exists (select 1 from public.cleared_rounds c where c.event_id = old.event_id and c.busy) then return old; end if;
    raise exception 'fafa:append_only';
  end if;
  if tg_table_name = 'winners' then
    if (new.id, new.draw_id, new.org_id, new.event_id, new.prize_id, new.attendee_id, new.position, new.created_at, new.category)
         is not distinct from (old.id, old.draw_id, old.org_id, old.event_id, old.prize_id, old.attendee_id, old.position, old.created_at, old.category)
       and new.name is null and new.employee_no is null and new.department is null then
      return new;
    end if;
  end if;
  raise exception 'fafa:append_only';
end $$;

/* 一輪裡會產生的紀錄，照放回去的先後。名單、獎項、題庫、設定不在這裡：退回不動它們。
   指定頒獎、問答與遊戲頒獎是頒的當下才建的獎項，跟著得獎一起走（app.round_where）；現場加碼是事先準備的獎，留著 */
create function app.round_tables() returns text[]
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select array['prizes', 'checkin_events', 'checkin_replays', 'draws', 'draw_actions', 'winners', 'winner_actions', 'prize_claims',
               'quiz_games', 'quiz_answers', 'party_games', 'wall_photos', 'reconcile_items']
$$;
create function app.round_where(p_table text) returns text
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case when p_table = 'prizes' then ' and kind in (''assigned'', ''contest'')' else '' end
$$;
revoke all on function app.round_tables(), app.round_where(text) from public, anon, authenticated;

/* 報到和退回同一瞬間發生：報到等退回做完才寫得進來，這時活動已經回到準備中，不能留下這一筆 */
create function app.guard_round() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform 1 from public.events e where e.id = new.event_id for key share;
  if exists (select 1 from public.events e where e.id = new.event_id and e.round > 0 and e.status = 'draft') then raise exception 'fafa:checkin_not_open'; end if;
  return new;
end $$;
revoke all on function app.guard_round() from public, anon, authenticated;
create trigger checkin_events_round before insert on public.checkin_events for each row execute function app.guard_round();

/* 有沒有任何一筆正式紀錄 */
create function app.round_any(p_event uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from public.checkin_events x where x.event_id = p_event)
      or exists (select 1 from public.draws x where x.event_id = p_event)
      or exists (select 1 from public.quiz_games x where x.event_id = p_event)
      or exists (select 1 from public.party_games x where x.event_id = p_event)
      or exists (select 1 from public.wall_photos x where x.event_id = p_event)
      or exists (select 1 from public.reconcile_items x where x.event_id = p_event)
$$;

/* 警告畫面上的數字，也用來確認「畫面上看到的」和「現在真的有的」一樣 */
create function app.round_counts(p_event uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'checkins', (select count(*) from app.event_checkins(p_event)),
    'winners', (select count(*) from app.valid_winners(p_event) w where app.draw_is_revealed(w.draw_id)),
    'claims', (select count(*) from public.winners w where w.event_id = p_event and (app.winner_claim(w.id)).id is not null),
    'games', (select count(*) from public.quiz_games g where g.event_id = p_event) + (select count(*) from public.party_games g where g.event_id = p_event),
    'photos', (select count(*) from public.wall_photos p where p.event_id = p_event and p.status <> 'off'),
    'any', app.round_any(p_event))
$$;

/* 還沒收完的：不能退回、不能復原 */
create function app.round_open(p_event uuid) returns void
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if app.pending_draw(p_event) is not null then raise exception 'fafa:draw_pending'; end if;
  if exists (select 1 from public.quiz_games g where g.event_id = p_event and g.status = 'running')
     or exists (select 1 from public.party_games g where g.event_id = p_event and g.status = 'running') then raise exception 'fafa:round_running'; end if;
end $$;
revoke all on function app.round_any(uuid), app.round_counts(uuid), app.round_open(uuid) from public, anon, authenticated;

/* 要退回之前：會清掉多少、這個人能不能清 */
create function app.round_look(p_event uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object('name', e.name, 'status', e.status, 'counts', app.round_counts(e.id),
                            'may', app.member_can(e.org_id, app.current_user_id(), 'undo'))
  from public.events e where e.id = p_event and e.org_id = app.authorized_org() and e.rehearsal_of is null
$$;
revoke all on function app.round_look(uuid) from public, anon, authenticated;
grant execute on function app.round_look(uuid) to fafa_app;

/* 退回準備中。沒有紀錄：要「控制現場」。有紀錄：要「退回並清除」，而且活動名稱要打對。
   p_seen：畫面上的數字；和現在不一樣就不做，請他看新的數字再決定 */
create function app.event_retreat(p_event uuid, p_seen jsonb, p_name text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v_user uuid := app.current_user_id();
  e public.events;
  v_counts jsonb;
  v_any boolean;
  v_id uuid;
  t text;
begin
  if v_org is null then raise exception 'fafa:not_member'; end if;
  select * into e from public.events where id = p_event and org_id = v_org for update;
  if e.id is null then raise exception 'fafa:event_not_found'; end if;
  if e.rehearsal_of is not null then raise exception 'fafa:is_rehearsal'; end if;
  if e.status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  if e.status = 'draft' then raise exception 'fafa:not_started'; end if;
  if not app.member_can(v_org, v_user, 'live') then raise exception 'fafa:no_live'; end if;
  if e.offline_since is not null then raise exception 'fafa:event_offline'; end if;
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_event::text, 0));
  perform app.round_open(p_event);
  v_counts := app.round_counts(p_event);
  v_any := (v_counts->>'any')::boolean;
  if v_any and not app.member_can(v_org, v_user, 'undo') then raise exception 'fafa:no_undo'; end if;
  if p_seen is distinct from v_counts then raise exception 'fafa:round_changed'; end if;
  if v_any then
    if btrim(coalesce(p_name, '')) <> btrim(e.name) then raise exception 'fafa:wrong_name'; end if;
    insert into public.cleared_rounds (org_id, event_id, round, counts, was, cleared_by, keep_until, busy)
      values (v_org, p_event, e.round, v_counts - 'any', jsonb_build_object('status', e.status, 'openedAt', e.checkin_opened_at, 'shards', e.shard_count,
                'floor', e.epoch_floor, 'photos', coalesce((select w.open from public.photo_walls w where w.event_id = p_event), false)),
              v_user, now() + interval '7 days', true)
      returning id into v_id;
    insert into public.cleared_photos (round_id, event_id, photo_id, bytes)
      select v_id, p_event, p.id, p.bytes from public.wall_photos p where p.event_id = p_event and p.bytes is not null;
    foreach t in array app.round_tables() loop
      execute format('insert into public.cleared_records (round_id, event_id, tbl, part, rows)
        select $1, $2, %L, q.part, jsonb_agg(q.r order by q.n) from (
          select (row_number() over () - 1) / 500 as part, row_number() over () as n, to_jsonb(x) - ''bytes'' as r from public.%I x where x.event_id = $2%s) q group by q.part', t, t, app.round_where(t))
        using v_id, p_event;
    end loop;
    for t in select x from unnest(app.round_tables()) with ordinality u(x, n) order by n desc loop
      execute format('delete from public.%I where event_id = $1%s', t, app.round_where(t)) using p_event;
    end loop;
    update public.cleared_rounds set busy = false where id = v_id;
  end if;
  delete from public.self_checkin_failures where event_id = p_event;
  update public.photo_walls set open = false where event_id = p_event and open;
  -- 定時開始一起拿掉：不然時間早就過了，下一分鐘又自己開始
  update public.events set status = 'draft', checkin_opened_at = null, shard_count = null, checkin_opens_at = null, offline_source = null,
      round = round_last + 1, round_last = round_last + 1, control_epoch = control_epoch + 1, epoch_floor = control_epoch + 1,
      round_at = now(), round_shards = coalesce(shard_count, app.checkin_shards(id))
    where id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, v_user, 'event.retreat', v_counts - 'any');
  return (select jsonb_build_object('shards', x.round_shards, 'round', x.round, 'kept', v_id is not null) from public.events x where x.id = p_event);
end $$;

/* 只有擁有者 */
create function app.cleared_owner() returns uuid
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.authorized_org();
begin
  if v_org is null then raise exception 'fafa:not_member'; end if;
  if not exists (select 1 from public.org_members m where m.org_id = v_org and m.user_id = app.current_user_id() and m.role = 'owner') then raise exception 'fafa:not_owner'; end if;
  return v_org;
end $$;
revoke all on function app.cleared_owner() from public, anon, authenticated;

/* 這一輪是不是這場活動的（網址拼錯時不會動到別場） */
create function app.cleared_of(p_event uuid, p_round uuid) returns void
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if not exists (select 1 from public.cleared_rounds c where c.id = p_round and c.event_id = p_event and c.org_id = app.cleared_owner()) then raise exception 'fafa:cleared_gone'; end if;
end $$;
/* 第幾輪：手機靠它知道要整頁重新讀 */
create function app.event_round(p_event uuid) returns integer
language sql stable security definer set search_path = public, pg_temp as $$
  select e.round from public.events e where e.id = p_event
$$;
revoke all on function app.cleared_of(uuid, uuid), app.event_round(uuid) from public, anon, authenticated;
grant execute on function app.cleared_of(uuid, uuid), app.event_round(uuid) to fafa_app;

/* 整份放回去。這段時間有新的正式紀錄、名單或獎項少了東西，就不能復原，只能看 */
create function app.event_restore(p_round uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.cleared_owner();
  v_event uuid;
  c public.cleared_rounds;
  e public.events;
  t text;
  v_cols text;
begin
  select x.event_id into v_event from public.cleared_rounds x where x.id = p_round and x.org_id = v_org;
  if v_event is null then raise exception 'fafa:cleared_gone'; end if;
  select * into e from public.events where id = v_event for update;
  select * into c from public.cleared_rounds x where x.id = p_round for update;
  if c.id is null or c.restored_at is not null or c.keep_until <= now() then raise exception 'fafa:cleared_gone'; end if;
  if e.status in ('ended', 'readonly') or e.purged_at is not null then raise exception 'fafa:event_closed'; end if;
  if e.offline_since is not null then raise exception 'fafa:event_offline'; end if;
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || v_event::text, 0));
  if app.round_any(v_event) then raise exception 'fafa:restore_taken'; end if;
  if c.broken then raise exception 'fafa:restore_changed'; end if;
  -- 狀態先換回去，再放紀錄
  update public.events set status = c.was->>'status', checkin_opened_at = (c.was->>'openedAt')::timestamptz, shard_count = coalesce((c.was->>'shards')::integer, app.checkin_shards(id)),
      checkin_opens_at = null, round = c.round, epoch_floor = (c.was->>'floor')::integer, control_epoch = control_epoch + 1,
      round_at = now(), round_shards = greatest(coalesce(shard_count, app.checkin_shards(id)), coalesce((c.was->>'shards')::integer, 0))
    where id = v_event;
  begin
    foreach t in array app.round_tables() loop
      -- 欄位照備份裡有的：備份之後才加的欄位用預設值
      select string_agg(quote_ident(a.attname), ', ' order by a.attnum) into v_cols from pg_attribute a
        where a.attrelid = format('public.%I', t)::regclass and a.attnum > 0 and not a.attisdropped and a.attgenerated = ''
          and exists (select 1 from public.cleared_records r where r.round_id = p_round and r.tbl = t and r.part = 0 and r.rows->0 ? a.attname);
      continue when v_cols is null;
      if t = 'wall_photos' then
        execute format('insert into public.wall_photos (%s, bytes) overriding system value select %s, (select p.bytes from public.cleared_photos p where p.round_id = $1 and p.photo_id = x.id)
          from public.cleared_records r, lateral jsonb_populate_recordset(null::public.wall_photos, r.rows) x where r.round_id = $1 and r.tbl = ''wall_photos''', v_cols,
          (select string_agg('x.' || c1, ', ') from unnest(string_to_array(v_cols, ', ')) c1)) using p_round;
      else
        execute format('insert into public.%I (%s) overriding system value select %s from public.cleared_records r, lateral jsonb_populate_recordset(null::public.%I, r.rows) x
          where r.round_id = $1 and r.tbl = %L order by r.part', t, v_cols, (select string_agg('x.' || c1, ', ') from unnest(string_to_array(v_cols, ', ')) c1), t, t) using p_round;
      end if;
    end loop;
    -- 現在就檢查每一筆指到的人、獎項、報到站都還在，不等到交易結束
    set constraints all immediate;
  exception when integrity_constraint_violation then raise exception 'fafa:restore_changed';
  end;
  -- 名額改得比已經抽出的少：放回去會超出
  if exists (select 1 from app.valid_winners(v_event) w join public.prizes p on p.id = w.prize_id group by p.id having count(*) > p.quantity) then raise exception 'fafa:restore_changed'; end if;
  update public.photo_walls set open = true where event_id = v_event and (c.was->>'photos')::boolean;
  delete from public.cleared_photos where round_id = p_round;
  delete from public.cleared_records where round_id = p_round;
  update public.cleared_rounds set restored_at = now(), restored_by = app.current_user_id() where id = p_round;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, v_event, app.current_user_id(), 'event.restore', c.counts);
  return (select jsonb_build_object('event', v_event, 'shards', x.round_shards, 'round', x.round) from public.events x where x.id = v_event);
end $$;

/* 遲來的：退回之前就斷線的電腦，之後才連上補傳的。每台一列，最多列 200 筆明細 */
create function app.late_list(p_event uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_build_object('at', q.at, 'from', q.source, 'kind', q.kind, 'who', q.who, 'prize', q.prize) order by q.at), '[]'::jsonb) from (
    select * from (
      select o.occurred_at as at, 'station' as source, o.kind,
             coalesce(o.about->>'name', (select a.name from public.attendees a where a.event_id = p_event and a.short_id = (o.about->>'s')::integer)) as who, null::text as prize
        from public.offline_records o where o.event_id = p_event and o.result = 'late'
      union all
      select c.at, 'console', c.kind,
             case when c.kind = 'draw' then (select string_agg(a.name, '、' order by w.n) from jsonb_array_elements(case when jsonb_typeof(c.data->'winners') = 'array' then c.data->'winners' else '[]'::jsonb end) with ordinality w(v, n)
                                               join public.attendees a on a.event_id = p_event and a.id::text = w.v->>'a') end,
             case when c.kind = 'draw' then c.data->'snap'->>'name' end
        from public.control_records c where c.event_id = p_event and c.result = 'late' and c.kind in ('draw', 'void', 'claim', 'unclaim', 'team_start')) z
    order by z.at desc limit 200) q
$$;
revoke all on function app.late_list(uuid) from public, anon, authenticated;

/* 還留著的每一輪，和遲來的紀錄 */
create function app.cleared_list(p_event uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.authorized_org();
begin
  if not exists (select 1 from public.events e where e.id = p_event and e.org_id = v_org) then raise exception 'fafa:event_not_found'; end if;
  -- 不是擁有者：控台每次打開都會問，當作沒有，不是錯誤；查看、匯出、復原各自再擋
  if not exists (select 1 from public.org_members m where m.org_id = v_org and m.user_id = app.current_user_id() and m.role = 'owner') then return '{"rounds": [], "late": []}'::jsonb; end if;
  return jsonb_build_object(
    'rounds', (select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'at', c.cleared_at, 'by', c.cleared_by, 'until', c.keep_until, 'counts', c.counts,
        -- 能不能復原；不能的原因
        'why', case when e.status in ('ended', 'readonly') then 'closed' when app.round_any(p_event) then 'taken' when c.broken then 'changed' end) order by c.cleared_at desc), '[]'::jsonb)
      from public.cleared_rounds c join public.events e on e.id = c.event_id where c.event_id = p_event and c.restored_at is null and c.keep_until > now() and e.purged_at is null),
    'late', app.late_list(p_event));
end $$;

/* 一輪的內容：誰報到、誰中了什麼、領了沒 */
create function app.cleared_view(p_round uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.cleared_owner();
  c public.cleared_rounds;
begin
  select * into c from public.cleared_rounds x where x.id = p_round and x.org_id = v_org and x.restored_at is null and x.keep_until > now();
  if c.id is null then raise exception 'fafa:cleared_gone'; end if;
  return (
    with rows as materialized (select r.tbl, x as v from public.cleared_records r, lateral jsonb_array_elements(r.rows) x where r.round_id = p_round and r.tbl in ('checkin_events', 'draws', 'draw_actions', 'winners', 'winner_actions', 'prize_claims', 'quiz_games', 'quiz_answers')),
    ci as (select distinct on (v->>'attendee_id') v->>'attendee_id' as who, v->>'kind' as kind, (v->>'occurred_at')::timestamptz as at from rows where tbl = 'checkin_events'
           order by v->>'attendee_id', (v->>'occurred_at')::timestamptz desc, (v->>'seq')::bigint desc),
    cl as (select distinct on (v->>'winner_id') v->>'winner_id' as w, v->>'kind' as kind, v->>'occurred_at' as at, v->>'station_label' as station from rows where tbl = 'prize_claims' order by v->>'winner_id', (v->>'seq')::bigint desc)
    select jsonb_build_object(
      'event', c.event_id,
      'checkins', (select coalesce(jsonb_agg(jsonb_build_object('name', a.name, 'employeeNo', a.employee_no, 'at', ci.at) order by ci.at), '[]'::jsonb)
                   from ci join public.attendees a on a.id::text = ci.who where ci.kind = 'checkin'),
      'winners', (select coalesce(jsonb_agg(jsonb_build_object('name', w.v->>'name', 'employeeNo', w.v->>'employee_no', 'prize', d.v->'rules'->'prize'->>'name',
                      'at', d.v->>'started_at', 'state', case when vo.v is not null then 'void' when cl.kind = 'claim' then 'claimed' else 'won' end,
                      'claimedAt', case when cl.kind = 'claim' then cl.at end, 'station', case when cl.kind = 'claim' then cl.station end) order by (d.v->>'seq')::bigint, (w.v->>'position')::integer), '[]'::jsonb)
                  from rows w join rows d on d.tbl = 'draws' and d.v->>'id' = w.v->>'draw_id'
                  join rows ac on ac.tbl = 'draw_actions' and ac.v->>'draw_id' = d.v->>'id' and ac.v->>'action' = 'reveal'
                  left join rows vo on vo.tbl = 'winner_actions' and vo.v->>'winner_id' = w.v->>'id' and vo.v->>'action' = 'void'
                  left join cl on cl.w = w.v->>'id'
                  where w.tbl = 'winners'),
      'quiz', (select coalesce(jsonb_agg(jsonb_build_object('game', z.game, 'name', z.name, 'employeeNo', z.employee_no, 'points', z.points) order by z.started, z.points desc, z.name), '[]'::jsonb) from (
                 select g.v->>'quiz_name' as game, g.v->>'started_at' as started, a.name, a.employee_no, sum((q.v->>'points')::integer) as points
                 from rows q join rows g on g.tbl = 'quiz_games' and g.v->>'id' = q.v->>'game_id' join public.attendees a on a.id::text = q.v->>'attendee_id'
                 where q.tbl = 'quiz_answers' group by g.v->>'id', 1, 2, a.id, a.name, a.employee_no) z)));
end $$;
revoke all on function app.event_retreat(uuid, jsonb, text), app.event_restore(uuid), app.cleared_list(uuid), app.cleared_view(uuid) from public, anon, authenticated;
grant execute on function app.event_retreat(uuid, jsonb, text), app.event_restore(uuid), app.cleared_list(uuid), app.cleared_view(uuid) to fafa_app;

/* 名單刪了人：備份裡他的部分也馬上拿掉 */
create function app.cleared_forget() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not exists (select 1 from public.cleared_rounds c where c.restored_at is null and c.event_id in (select g.event_id from gone g)) then return null; end if;
  delete from public.cleared_photos p where p.photo_id in (
    select (x->>'id')::uuid from public.cleared_records r, lateral jsonb_array_elements(r.rows) x
      where r.event_id in (select g.event_id from gone g) and r.tbl = 'wall_photos' and x->>'attendee_id' in (select g.id::text from gone g));
  with hit as (
    select r.round_id, r.tbl, r.part, coalesce(jsonb_agg(x) filter (where not h.yes), '[]'::jsonb) as rest from public.cleared_records r, lateral jsonb_array_elements(r.rows) x,
      lateral (select exists (select 1 from gone g where g.id::text in (x->>'attendee_id', x->>'other_attendee_id')) as yes) h
      where r.event_id in (select g.event_id from gone g) group by 1, 2, 3 having bool_or(h.yes)),
  cut as (update public.cleared_records r set rows = hit.rest from hit where (r.round_id, r.tbl, r.part) = (hit.round_id, hit.tbl, hit.part) returning r.round_id)
  update public.cleared_rounds c set broken = true where c.id in (select round_id from cut);
  return null;
end $$;
create trigger attendees_cleared_gone after delete on public.attendees referencing old table as gone for each statement execute function app.cleared_forget();

/* 活動資料到期或主辦要求刪除：備份一起刪，不等滿 7 天 */
create function app.drop_purged_rounds() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  delete from public.cleared_records where event_id = new.id;
  delete from public.cleared_photos where event_id = new.id;
  return new;
end $$;
create trigger event_cleared_purged before update of purged_at on public.events
  for each row when (old.purged_at is null and new.purged_at is not null) execute function app.drop_purged_rounds();
create trigger event_cleared_winners before update of winners_purged_at on public.events
  for each row when (old.winners_purged_at is null and new.winners_purged_at is not null) execute function app.drop_purged_rounds();
revoke all on function app.cleared_forget(), app.drop_purged_rounds() from public, anon, authenticated;

/* 每分鐘：滿 7 天的備份刪掉；正式那一場有了第一筆紀錄，彩排就清掉（誤按正式開始馬上退回時，彩排還在）。回傳要清掉的彩排房間（wipe）、剛換過輪的房間（reset：第一次沒清到的在這裡補；清過的房間會略過） */
create function app.rounds_tidy_now() returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  r record;
  v_wipe jsonb := '[]'::jsonb;
  n integer;
begin
  delete from public.cleared_photos p using public.cleared_rounds c where c.id = p.round_id and c.keep_until <= now();
  delete from public.cleared_records x using public.cleared_rounds c where c.id = x.round_id and c.keep_until <= now();
  get diagnostics n = row_count;
  if n > 0 then insert into public.deletion_log (kind, counts) values ('short', jsonb_build_object('cleared_records', n)); end if;
  for r in select c.id, c.rehearsal_of from public.events c join public.events e on e.id = c.rehearsal_of
    where e.status in ('checkin_open', 'live', 'ended') and app.round_any(e.id)
      -- 正式開始之後才另外開的彩排不動
      and c.created_at < coalesce(e.checkin_opened_at, now()) order by c.id limit 50
  loop
    -- 和開始、結束彩排同一個順序：先鎖正式的再鎖分身。正被別的動作鎖著就下一分鐘再來
    perform 1 from public.events e where e.id = r.rehearsal_of for update skip locked;
    continue when not found;
    continue when not exists (select 1 from public.events e where e.id = r.rehearsal_of and e.status in ('checkin_open', 'live', 'ended')) or not app.round_any(r.rehearsal_of);
    v_wipe := v_wipe || coalesce((select jsonb_build_array(jsonb_build_object('id', x.id, 'shards', coalesce(x.shard_count, 0))) from public.events x where x.id = r.id), '[]'::jsonb);
    delete from public.events where id = r.id and rehearsal_of is not null;
  end loop;
  if v_wipe <> '[]'::jsonb then perform app.room_wipe_add(v_wipe); end if;
  return jsonb_build_object('wipe', v_wipe, 'reset', (select coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'round', e.round, 'shards', e.round_shards)), '[]'::jsonb)
    from public.events e where e.round_at > now() - interval '30 minutes'));
end $$;
revoke all on function app.rounds_tidy_now() from public, anon, authenticated;
grant execute on function app.rounds_tidy_now() to fafa_app;

-- 以下其餘同原本的版本，只加上「哪一輪」 ----------------------------------------
create or replace function app.station_here(p_token text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  s public.stations := app.station_auth(p_token);
  v jsonb;
begin
  select jsonb_build_object('status', e.status, 'opensAt', e.checkin_opens_at, 'rosterVersion', e.roster_version, 'codeFloor', e.code_floor, 'round', e.round,
                            'now', now(), 'counts', app.checkin_counts(e.id), 'here', app.station_here_json(e.id))
  into v from public.events e where e.id = s.event_id;
  return v;
end $$;

create or replace function app.station_pack(p_token text) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  s public.stations := app.station_auth(p_token);
  e public.events;
  v jsonb;
begin
  select * into e from public.events where id = s.event_id;
  if e.status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  if (now() at time zone 'utc') > (e.event_date + 3)::timestamp then raise exception 'fafa:pack_expired'; end if;
  select jsonb_build_object(
    'v', 1,
    'at', now(),
    'event', jsonb_build_object('id', e.id, 'code', e.code, 'name', e.name, 'date', to_char(e.event_date, 'YYYY-MM-DD'),
                                'status', e.status, 'opensAt', e.checkin_opens_at, 'rosterVersion', e.roster_version, 'codeFloor', e.code_floor, 'round', e.round),
    'station', jsonb_build_object('id', s.id, 'label', app.station_label(s.id)),
    'look', app.look_json(e.id),
    'syncKey', app.sync_key(e.id),
    'roster', coalesce((select jsonb_agg(jsonb_build_object(
        'i', a.id, 's', a.short_id, 'n', a.name, 'e', a.employee_no, 'd', a.department, 't', a.table_label, 'f', a.diet,
        'h', translate(substr(encode(digest(e.id::text || ':' || a.short_id::text || ':' || app.personal_sig(k.secret, a.short_id, a.code_version), 'sha256'), 'base64'), 1, 22), '+/', '-_'))
        || case when a.source = 'walk_in' then jsonb_build_object('a', floor(extract(epoch from app.walk_in_at(a)))::bigint) else '{}'::jsonb end
        || case when a.seat_no is not null then jsonb_build_object('q', a.seat_no) else '{}'::jsonb end
        order by a.short_id)
      from public.attendees a join public.event_secrets k on k.event_id = a.event_id where a.event_id = e.id), '[]'::jsonb),
    'here', app.station_here_json(e.id),
    'seats', app.seats_shown(e.id))
  into v;
  if not exists (select 1 from public.audit_log l where l.event_id = e.id and l.action = 'station.pack' and l.detail->>'station' = s.id::text) then
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (e.org_id, e.id, null, 'station.pack',
              jsonb_build_object('station', s.id, 'link', s.link_id, 'people', jsonb_array_length(v->'roster')));
  end if;
  return v;
end $$;

create or replace function app.station_sync(p_token text, p_device text, p_records jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  s public.stations := app.station_auth(p_token);
  r jsonb;
  prev public.checkin_events;
  old public.offline_records;
  v_status text;
  v_floor timestamptz;
  v_id uuid;
  v_seq integer;
  v_kind text;
  v_want text;
  v_raw timestamptz;
  v_at timestamptz;
  v_att uuid;
  v_org uuid;
  v_res text;
  v_short integer;
  v_lottery boolean;
  v_results jsonb := '[]'::jsonb;
  v_changed uuid[] := '{}';
  v_exclusive boolean;
  v_round integer;
  v_late boolean;
begin
  if p_device is null or p_device !~ '^[0-9a-f]{16}$' or p_records is null or jsonb_typeof(p_records) <> 'array'
     or jsonb_array_length(p_records) > 200 then
    raise exception 'fafa:bad_sync';
  end if;
  -- 鎖的順序和其他報到動作一樣：活動 → 參加者。有現場新增就排隊（一次一批），沒有就和其他報到同時進行
  v_exclusive := exists (select 1 from jsonb_array_elements(p_records) x where x->>'kind' = 'walk_in');
  if v_exclusive then
    select e.status, e.created_at, e.walk_in_lottery, e.round into v_status, v_floor, v_lottery, v_round from public.events e where e.id = s.event_id for update;
  else
    select e.status, e.created_at, e.walk_in_lottery, e.round into v_status, v_floor, v_lottery, v_round from public.events e where e.id = s.event_id for share;
  end if;
  -- 活動結束之後還是收：沒有網路時記的報到不能因為回線比較晚就傳不上來。只有還沒開放、已經封存的不收
  -- 退回之前記的照收（只列給擁有者看），不用等下一次開放
  if v_status = 'draft' and exists (select 1 from jsonb_array_elements(p_records) x where coalesce((x->>'g')::integer, 0) = v_round) then raise exception 'fafa:checkin_not_open'; end if;
  if v_status is null or v_status = 'readonly' then raise exception 'fafa:event_closed'; end if;
  -- 一個報到站登入期間補傳的總量有上限：壞掉或被人拿去亂用的裝置塞不爆資料庫（3,000 人的活動每站用不到十分之一）
  if (select count(*) from public.offline_records o where o.event_id = s.event_id and o.station_id = s.id) + jsonb_array_length(p_records) > 20000 then
    raise exception 'fafa:sync_limit';
  end if;
  -- 這一批會碰到的人（用短編號指的、用現場新增紀錄指的）先照固定順序全部鎖住：
  -- 兩台報到站同時補傳、碰到同一批人也不會互相卡死
  perform 1 from public.attendees a
    where a.event_id = s.event_id
      and (a.short_id in (select (x->>'s')::integer from jsonb_array_elements(p_records) x where x ? 's')
        or a.id in (select c.attendee_id from public.checkin_events c
                    where c.event_id = s.event_id and c.method = 'walk_in' and c.kind = 'checkin'
                      and c.id in (select (x->>'w')::uuid from jsonb_array_elements(p_records) x where x ? 'w')))
    order by a.id for update;
  v_org := s.org_id;

  for r in select x from jsonb_array_elements(p_records) with ordinality t(x, n) order by n loop
    v_id := (r->>'id')::uuid;
    v_seq := (r->>'seq')::integer;
    v_kind := r->>'kind';
    v_want := case when v_kind = 'cancel' then 'cancel' else 'checkin' end;
    v_raw := (r->>'at')::timestamptz;
    -- 裝置的時鐘不一定準：不會早於這場活動建立、不會晚於現在
    v_at := least(greatest(v_raw, v_floor), clock_timestamp());
    v_att := null;
    v_res := null;
    v_short := null;

    -- 這台裝置的這個序號收過了嗎
    select * into old from public.offline_records o where o.event_id = s.event_id and o.device = p_device and o.seq = v_seq;
    if found then
      if old.id = v_id then
        -- 同一筆重送：不再做一次，回報當時的結果
        v_res := case when old.result = 'ok' then 'dup' else old.result end;
        if v_kind = 'walk_in' then
          select a.short_id into v_short from public.checkin_events c join public.attendees a on a.id = c.attendee_id where c.id = v_id and c.event_id = s.event_id;
        end if;
      else
        -- 同一台、同一個序號，卻是另一筆：紀錄被改過、還原過舊備份，或有人冒用這台的編號。不寫入，留一筆操作紀錄
        v_res := 'conflict';
        insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
          values (v_org, s.event_id, null, 'station.sync_conflict',
                  jsonb_build_object('station', s.id, 'device', p_device, 'seq', v_seq, 'id', v_id, 'kept', old.id));
      end if;
      v_results := v_results || (jsonb_build_object('id', v_id, 'result', v_res) || case when v_short is null then '{}'::jsonb else jsonb_build_object('s', v_short) end);
      continue;
    end if;

    v_late := coalesce((r->>'g')::integer, 0) <> v_round;
    if v_late then
      -- 退回之前那一輪的（AC-ONE-13）：不報到、不新增人，只留著給擁有者看
      insert into public.offline_records (event_id, org_id, device, seq, id, kind, prev, hash, hash_ok, result, occurred_at, since_sync, station_id, about)
        values (s.event_id, v_org, p_device, v_seq, v_id, v_kind, r->>'prev', r->>'hash', coalesce((r->>'hashOk')::boolean, false), 'late', v_raw, (r->>'since')::integer, s.id,
                case when r ? 'skip' then '{}'::jsonb when v_kind = 'walk_in' then jsonb_build_object('name', r->'walkIn'->>'name') when r ? 's' then jsonb_build_object('s', (r->>'s')::integer) else '{}'::jsonb end)
        on conflict (event_id, device, seq) do nothing;
      v_results := v_results || jsonb_build_object('id', v_id, 'result', 'late');
      continue;
    end if;

    -- 這一筆是對誰做的
    if v_kind <> 'walk_in' then
      if r ? 'w' then
        select c.attendee_id into v_att from public.checkin_events c
          where c.id = (r->>'w')::uuid and c.event_id = s.event_id and c.method = 'walk_in' and c.kind = 'checkin';
      else
        select a.id into v_att from public.attendees a where a.event_id = s.event_id and a.short_id = (r->>'s')::integer;
      end if;
    end if;

    select * into prev from public.checkin_events where id = v_id;
    if r ? 'skip' then
      -- API 看過內容不能用（例如現場新增的姓名不合規定）：不寫入，只記下這一筆來過
      v_res := 'bad_row';
    elsif found then
      -- 這個編號用過了（當時線上那一次其實有成功，或另一台送過）。只有「同一場活動、同一種動作、同一個人」才算同一筆；
      -- 其他都是編號被用在別的事上：不寫入，也不能回報成已經處理
      if prev.event_id = s.event_id and prev.kind = v_want and (
           (v_kind = 'walk_in' and prev.method = 'walk_in'
             and exists (select 1 from public.attendees a where a.id = prev.attendee_id and a.source = 'walk_in' and a.name = r->'walkIn'->>'name'))
           or (v_kind <> 'walk_in' and v_att is not null and prev.attendee_id = v_att)) then
        v_res := 'dup';
        if v_kind = 'walk_in' then select a.short_id into v_short from public.attendees a where a.id = prev.attendee_id; end if;
      else
        v_res := 'conflict';
      end if;
    elsif exists (select 1 from public.checkin_replays x where x.id = v_id) then
      -- 當時線上那一次伺服器回的是「已經報到過」：只有同一場活動、同一個人的報到才算同一筆
      v_res := case when v_kind = 'checkin' and v_att is not null
                         and exists (select 1 from public.checkin_replays x where x.id = v_id and x.event_id = s.event_id and x.attendee_id = v_att)
                    then 'dup' else 'conflict' end;
    elsif v_kind = 'walk_in' then
      begin
        v_att := app.attendee_insert(v_org, s.event_id,
          jsonb_build_object('name', r->'walkIn'->>'name', 'category', coalesce(nullif(r->'walkIn'->>'category', ''), 'guest'),
                             'table_label', r->'walkIn'->>'table', 'lottery_eligible', v_lottery),
          'walk_in', null, s.id);
        select a.short_id into v_short from public.attendees a where a.id = v_att;
      exception
        when check_violation or not_null_violation or data_exception or string_data_right_truncation then
          -- 內容資料庫不收（API 沒擋到的）：只有這一筆不新增，同一批其他的照樣寫
          v_att := null;
          v_res := 'bad_row';
        when others then
          if sqlerrm like 'fafa:roster_limit%' then v_res := 'roster_limit';
          elsif sqlerrm like 'fafa:%' then v_res := 'bad_row';
          else raise;
          end if;
      end;
    end if;
    if v_res is null then
      if v_att is null then
        v_res := 'not_found';
      else
        begin
          insert into public.checkin_events (id, org_id, event_id, attendee_id, kind, method, source, station_id, occurred_at)
            values (v_id, v_org, s.event_id, v_att, v_want, case when v_kind = 'cancel' then 'search' else r->>'method' end, 'offline', s.id, v_at);
          v_res := 'ok';
          v_changed := v_changed || v_att;
        exception when unique_violation then
          -- 同一個編號剛好被另一筆同時寫進去了：這一筆不寫，其他的不受影響
          v_res := 'conflict';
        end;
      end if;
    end if;
    insert into public.offline_records (event_id, org_id, device, seq, id, kind, prev, hash, hash_ok, result, occurred_at, since_sync, station_id)
      values (s.event_id, v_org, p_device, v_seq, v_id, v_kind, r->>'prev', r->>'hash', coalesce((r->>'hashOk')::boolean, false),
              v_res, v_raw, (r->>'since')::integer, s.id)
      on conflict (event_id, device, seq) do nothing;
    v_results := v_results || (jsonb_build_object('id', v_id, 'result', v_res) || case when v_short is null then '{}'::jsonb else jsonb_build_object('s', v_short) end);
  end loop;

  return jsonb_build_object(
    'results', v_results,
    'changed', to_jsonb(v_changed),
    'eventId', s.event_id,
    'state', (select jsonb_build_object('status', e.status, 'opensAt', e.checkin_opens_at, 'rosterVersion', e.roster_version, 'codeFloor', e.code_floor, 'round', e.round,
                                        'now', now(), 'counts', app.checkin_counts(e.id), 'here', app.station_here_json(e.id))
              from public.events e where e.id = s.event_id));
end $$;

CREATE OR REPLACE FUNCTION app.control_ingest(p_event uuid, p_user uuid, p_device text, p_records jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_org uuid := app.live_org(p_event, p_user);
  v_status text;
  v_epoch integer;
  v_floor integer;
  r jsonb;
  d jsonb;
  have public.control_records;
  v_prev text;
  v_linked boolean;
  v_trusted boolean;
  v_result text;
  v_reason text;
  v_at timestamptz;
  v_created timestamptz;
  v_draws uuid[] := '{}';
  v_touched uuid[] := '{}';
  v_who uuid[] := '{}';
  v_new integer := 0;
  v_total integer;
  v_fresh integer;
begin
  if p_device is null or p_device !~ '^c-[0-9a-f]{40}$' or jsonb_typeof(p_records) is distinct from 'array'
     or jsonb_array_length(p_records) > 500 then raise exception 'fafa:bad_sync'; end if;
  select e.status, e.control_epoch, e.created_at, e.epoch_floor into v_status, v_epoch, v_created, v_floor from public.events e where e.id = p_event for share;
  if v_status = 'readonly' then raise exception 'fafa:event_closed'; end if;
  -- 只有在這場活動當過主控（下載過離線資料）的控台才能上傳
  if not exists (select 1 from public.control_holders h where h.event_id = p_event and h.device = p_device) then raise exception 'fafa:not_holder'; end if;
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_event::text, 0));
  -- 上限算的是這一台真的新增的筆數（重傳已經收過的不算）
  select count(*) into v_total from public.control_records c where c.event_id = p_event and c.device = p_device;
  select count(*) into v_fresh from jsonb_array_elements(p_records) x
    where not exists (select 1 from public.control_records c where c.event_id = p_event and c.device = p_device and c.seq = (x->>'seq')::integer);
  if v_total + v_fresh > 50000 then raise exception 'fafa:sync_limit'; end if;

  for r in select * from jsonb_array_elements(p_records) loop
    d := r->'data';
    select * into have from public.control_records c where c.event_id = p_event and c.device = p_device and c.seq = (r->>'seq')::integer;
    if found then
      if have.hash <> r->>'hash' then
        -- 同一個序號、內容不同：不寫，列進對帳（同一個序號只列一次）
        perform app.reconcile_add(v_org, p_event, 'chain_gap', p_device || ':' || (r->>'seq') || ':different', null, null, null, null,
          p_device, (r->>'seq')::integer, jsonb_build_object('reason', 'different'));
        continue;
      elsif have.result = 'held' and coalesce((r->>'hashOk')::boolean, false) then
        -- 上次收到的內容壞了（對不上雜湊），這次是完整的：換成這一份重新入帳
        delete from public.control_records c where c.event_id = p_event and c.device = p_device and c.seq = have.seq;
      else
        -- 已經收過：手機通知照樣再補一次（上次可能沒送出去）
        if have.result = 'ok' then
          if have.kind in ('draw', 'reveal') then v_draws := v_draws || (have.data->>'draw')::uuid; end if;
          if have.kind in ('void', 'claim', 'unclaim') then
            v_who := v_who || (select w.attendee_id from public.winners w where w.id = (have.data->>'winner')::uuid and w.event_id = p_event);
          end if;
        end if;
        continue;
      end if;
    end if;
    select c.hash into v_prev from public.control_records c where c.event_id = p_event and c.device = p_device and c.seq = (r->>'seq')::integer - 1;
    v_linked := coalesce((r->>'hashOk')::boolean, false)
      and r->>'prev' = case when (r->>'seq')::integer = 1 then repeat('0', 64) else coalesce(v_prev, '') end;
    -- 受信任：接得上、這台前面每一筆都收到了也都接得上、入帳了，而且世代就是現在的主控世代
    v_trusted := v_linked and (r->>'epoch')::integer = v_epoch
      and not exists (select 1 from public.control_records c where c.event_id = p_event and c.device = p_device and c.seq < (r->>'seq')::integer
                        and (not c.linked or c.result not in ('ok', 'late')))
      and (select count(*) from public.control_records c where c.event_id = p_event and c.device = p_device and c.seq < (r->>'seq')::integer)
          = (r->>'seq')::integer - 1;
    -- 時間：裝置的時鐘可能不準，收在「活動建立之後、現在之前」
    v_at := least(greatest((r->>'at')::timestamptz, v_created), now());
    v_result := 'ok';
    if not coalesce((r->>'hashOk')::boolean, false) then
      v_result := 'held';
    elsif (r->>'epoch')::integer < v_floor then
      -- 退回之前那一輪的：收下來給擁有者看，不算進這一輪（AC-ONE-13）
      v_result := 'late';
    elsif not exists (select 1 from public.control_holders h where h.event_id = p_event and h.device = p_device and h.epoch = (r->>'epoch')::integer) then
      -- 這台在這個世代沒有當過主控：不入帳
      v_result := 'skipped:epoch';
    else
      begin
        perform app.control_apply(v_org, p_event, p_user, p_device, r->>'kind', (r->>'epoch')::integer, v_at, d, v_trusted);
      exception when raise_exception or data_exception or integrity_constraint_violation then
        -- 只記固定的原因代碼（資料庫原本的錯誤訊息可能帶著輸入的內容）
        v_result := 'skipped:' || case when sqlerrm ~ '^[a-z_:]{1,40}$' then sqlerrm else 'error' end;
      end;
    end if;
    insert into public.control_records (event_id, org_id, device, seq, id, kind, epoch, at, since, prev, hash, hash_ok, linked, data, result, uploaded_by)
      values (p_event, v_org, p_device, (r->>'seq')::integer, (r->>'id')::uuid, r->>'kind', (r->>'epoch')::integer, v_at, (r->>'since')::integer,
              r->>'prev', r->>'hash', coalesce((r->>'hashOk')::boolean, false), v_linked,
              -- 姓名、員編、部門不留在這裡（已經寫進 winners）；內容對不上雜湊的整筆不留
              case when v_result = 'held' then '{}'::jsonb
                   when r->>'kind' = 'draw' and jsonb_typeof(d->'winners') = 'array'
                   then jsonb_set(d, '{winners}', (select coalesce(jsonb_agg(x - 'n' - 'e' - 'd'), '[]'::jsonb) from jsonb_array_elements(d->'winners') x))
                   else d end,
              v_result, p_user);
    v_new := v_new + 1;
    -- 先前缺的這一筆補到了：下一筆（之前收下時接不上）現在接得上了，列過的「少了一筆」自動結案。
    -- 這一筆之前收到的內容壞了、現在是完整的，也一樣
    if coalesce((r->>'hashOk')::boolean, false) then
      update public.control_records c set linked = true
        where c.event_id = p_event and c.device = p_device and c.seq = (r->>'seq')::integer + 1 and c.prev = r->>'hash' and c.hash_ok and not c.linked;
      update public.reconcile_items i set status = 'cleared'
        where i.event_id = p_event and i.kind = 'chain_gap' and i.device = p_device and i.status = 'open'
          and i.detail->>'reason' in ('gap', 'hash') and exists (select 1 from public.control_records c
                where c.event_id = p_event and c.device = p_device and c.seq = i.seq and c.hash_ok and c.linked and c.result = 'ok');
    end if;

    -- 5. 紀錄不連續：接不上前一筆、內容對不上雜湊、或這一筆沒辦法入帳
    if v_result <> 'late' and (not v_linked or v_result <> 'ok') then
      v_reason := case when v_result = 'held' then 'hash' when v_result = 'skipped:stale' then 'stale' when v_result = 'skipped:epoch' then 'epoch'
                       when v_result <> 'ok' then 'apply' else 'gap' end;
      perform app.reconcile_add(v_org, p_event, 'chain_gap', p_device || ':' || (r->>'seq'), null,
        case when r->>'kind' in ('draw', 'reveal', 'cancel') and v_result = 'ok' then (d->>'draw')::uuid end, null, null,
        p_device, (r->>'seq')::integer, jsonb_build_object('reason', v_reason, 'kind', r->>'kind'));
    end if;
    if v_result = 'ok' then
      -- 4. 主控被接手之後才上傳的離線抽獎（世代編號比較舊）
      if r->>'kind' = 'draw' and (r->>'epoch')::integer < v_epoch then
        perform app.reconcile_add(v_org, p_event, 'stale_epoch', d->>'draw', null, (d->>'draw')::uuid, null, null, p_device, (r->>'seq')::integer,
          jsonb_build_object('epoch', (r->>'epoch')::integer, 'now', v_epoch));
      end if;
      if r->>'kind' in ('draw', 'reveal') then v_draws := v_draws || (d->>'draw')::uuid; end if;
      -- 舞台可能正停在這一輪（取消、作廢之後要跟著換）
      if r->>'kind' = 'cancel' then v_touched := v_touched || (d->>'draw')::uuid; end if;
      if r->>'kind' = 'void' then v_touched := v_touched || (select w.draw_id from public.winners w where w.id = (d->>'winner')::uuid and w.event_id = p_event); end if;
      if r->>'kind' in ('void', 'claim', 'unclaim') then
        v_who := v_who || (select w.attendee_id from public.winners w where w.id = (d->>'winner')::uuid and w.event_id = p_event);
      end if;
    end if;
  end loop;

  if v_new > 0 then
    perform app.reconcile_scan(p_event);
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (v_org, p_event, p_user, 'offline.upload', jsonb_build_object('device', p_device, 'records', v_new));
  end if;
  return app.control_sync_state(p_event, p_user, p_device) || jsonb_build_object(
    'added', v_new,
    'draws', (select coalesce(jsonb_agg(distinct x), '[]'::jsonb) from unnest(v_touched) t(x) where x is not null),
    -- 這台離線開過的問答場次：每次都重算（上次重算可能沒做完）
    'games', (select coalesce(jsonb_agg(distinct (c.data->>'game')::uuid), '[]'::jsonb) from public.control_records c
              where c.event_id = p_event and c.device = p_device and c.kind = 'team_start' and c.result = 'ok'),
    'who', (select coalesce(jsonb_agg(distinct x), '[]'::jsonb) from (
              select unnest(v_who) as x
              union select w.attendee_id from public.winners w where w.draw_id = any(v_draws) and w.event_id = p_event and app.draw_is_revealed(w.draw_id)) t
            where x is not null));
end $function$;

-- 每一輪的同步金鑰不一樣：退回之前的同步碼、同步檔，控台讀不進來
create or replace function app.sync_key(p_event uuid) returns text
language sql stable security definer set search_path = public, extensions, pg_temp as $$
  select translate(encode(hmac(convert_to('fafa-sync-code' || (select case when e.round > 0 then ':' || e.round else '' end from public.events e where e.id = p_event), 'UTF8'), s.secret, 'sha256'), 'base64'), '+/=', '-_')
  from public.event_secrets s where s.event_id = p_event
$$;

create or replace function app.control_pack_extra(p_event uuid, p_user uuid, p_device text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_epoch integer := app.live_holder(p_event, p_user, p_device, true);
  v_tag text := app.control_device_tag(p_event, p_device);
begin
  insert into public.control_holders (event_id, org_id, device, epoch)
    select p_event, e.org_id, v_tag, v_epoch from public.events e where e.id = p_event
    on conflict do nothing;
  return jsonb_build_object('round', (select e.round from public.events e where e.id = p_event), 'floor', (select e.epoch_floor from public.events e where e.id = p_event), 'syncKey', app.live_sync_key(p_event, p_user, p_device), 'controlKey', app.control_key(p_event),
    'synced', (app.control_sync_state(p_event, p_user, v_tag)->>'seq')::integer);
end $$;

create or replace function app.audit_write(p_action text, p_event uuid, p_detail jsonb) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.authorized_org();
begin
  if v_org is null then raise exception 'fafa:not_member'; end if;
  if p_action not in ('event.create', 'event.update', 'audit.export', 'roster.export_links', 'roster.cards', 'checkin.export',
                      'winners.export', 'draw_audit.export', 'quiz.export', 'deletions.export', 'cleared.export') then
    raise exception 'fafa:bad_action';
  end if;
  if p_event is not null and not exists (select 1 from public.events e where e.id = p_event and e.org_id = v_org) then
    raise exception 'fafa:event_not_found';
  end if;
  if p_action = 'roster.cards' and exists (
    select 1 from public.audit_log l
    where l.org_id = v_org and l.created_at > now() - interval '10 minutes'
      and l.event_id = p_event and l.action = p_action and l.actor_user_id = app.current_user_id()) then
    return;
  end if;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), p_action, coalesce(p_detail, '{}'::jsonb));
end $$;
