-- 團康遊戲（AC-GAM-01～04、09、11）：每場活動一個開關，與每一場遊戲的紀錄
--
-- * events.party_on：預設關。彩排分身看正式活動的設定，彩排裡不能改；複製成新的活動不帶過去（還是關）。
-- * party_games：一場遊戲一列。rounds 是每一輪系統出了什麼、各選項幾個人、誰留下（只有參加者編號），winners 是最後的贏家。
--   隨機結果由房間物件在答案收完之後產生，先記在房間再寫進來；同一輪再送一次不會變成另一個結果。
-- * 有參加者編號：算個資，和名單一起刪。
--
-- 上線順序：先套用這個 migration，再部署 API。舊版 API 配新的資料庫照常能用。
-- 退回：先退回舊版 API，再執行
--   drop trigger event_party_purged on public.events; drop table public.party_games; delete from public.data_registry where table_name = 'party_games';
--   drop function app.drop_purged_party(), app.party_is_on(uuid), app.party_get(uuid), app.party_set(uuid, boolean), app.live_party(uuid, uuid),
--     app.party_start(uuid, uuid, text, integer, uuid, jsonb), app.party_here(uuid, uuid[]), app.party_round(uuid, uuid, integer, jsonb, uuid[]),
--     app.party_names(uuid, uuid[]), app.party_end(uuid, uuid); alter table public.events drop column party_on。

do $$ begin perform set_config('lock_timeout', '15s', true); end $$;
alter table public.events add column party_on boolean not null default false;

create table public.party_games (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  event_id uuid not null,
  kind text not null check (kind ~ '^[a-z]{2,12}$'),
  options jsonb not null check (jsonb_typeof(options) = 'object' and octet_length(options::text) <= 20000),
  request_id uuid not null,
  status text not null default 'running' check (status in ('running', 'ended')),
  -- 第幾次出題 → 那一輪的結果
  rounds jsonb not null default '{}' check (jsonb_typeof(rounds) = 'object'),
  winners uuid[] not null default '{}',
  actor_user_id uuid,
  control_epoch integer not null,
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  foreign key (event_id, org_id) references public.events(id, org_id) on delete cascade,
  unique (event_id, request_id)
);
create index party_games_event_idx on public.party_games(event_id, started_at);
create unique index party_games_one_running on public.party_games(event_id) where status = 'running';
alter table public.party_games enable row level security;
-- 不給 fafa_app 直接權限：讀寫都經由下面的函式
revoke all on public.party_games from anon, authenticated, fafa_app;
create trigger party_games_not_purged before insert or update on public.party_games for each row execute function app.guard_not_purged();
insert into public.data_registry (table_name, has_personal_data, retention, purge) values
  ('party_games', true, '活動日後 90 天（團康遊戲每一輪留下的人與贏家，和名單一起刪）', 'event');

-- 清除個資時一起刪
create function app.drop_purged_party() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  delete from public.party_games where event_id = new.id;
  return new;
end $$;
create trigger event_party_purged before update of purged_at on public.events
  for each row when (old.purged_at is null and new.purged_at is not null) execute function app.drop_purged_party();

create function app.party_is_on(p_event uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce((select s.party_on from public.events e join public.events s on s.id = coalesce(e.rehearsal_of, e.id) where e.id = p_event), false)
$$;

-- 後台：開關 -------------------------------------------------------------------
create function app.party_get(p_event uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v jsonb;
begin
  select jsonb_build_object('on', app.party_is_on(e.id), 'locked', e.rehearsal_of is not null) into v
    from public.events e where e.id = p_event and e.org_id = app.authorized_org();
  if v is null then raise exception 'fafa:event_not_found'; end if;
  return v;
end $$;

create function app.party_set(p_event uuid, p_on boolean) returns void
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
      where g.status = 'running' and (x.id = p_event or x.rehearsal_of = p_event)) then raise exception 'fafa:party_running'; end if;
  update public.events set party_on = p_on where id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.party', jsonb_build_object('on', p_on));
end $$;

-- 控台 -------------------------------------------------------------------------
create function app.live_party(p_event uuid, p_user uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.live_org(p_event, p_user);
begin
  return (select jsonb_build_object('epoch', e.control_epoch, 'status', e.status, 'on', app.party_is_on(e.id),
    'here', (select count(*) from app.event_checkins(p_event)),
    'total', (select count(*) from public.attendees a where a.event_id = p_event))
    from public.events e where e.id = p_event);
end $$;

create function app.party_start(p_event uuid, p_user uuid, p_kind text, p_epoch integer, p_request uuid, p_options jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  e public.events;
  g public.party_games;
begin
  if p_request is null or p_epoch is null or p_kind is null or p_options is null then raise exception 'fafa:bad_option'; end if;
  select * into e from public.events where id = p_event for update;
  perform pg_advisory_xact_lock(hashtextextended('party:' || coalesce(e.rehearsal_of, e.id)::text, 0));
  if not app.party_is_on(p_event) then raise exception 'fafa:party_off'; end if;
  if e.status = 'draft' then raise exception 'fafa:party_not_open'; end if;
  if e.status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  if e.control_epoch <> p_epoch then raise exception 'fafa:control_lost'; end if;
  select * into g from public.party_games x where x.event_id = p_event and x.request_id = p_request;
  if found then
    if g.kind <> p_kind or g.options <> p_options then raise exception 'fafa:request_conflict'; end if;
  else
    -- 房間說沒有在玩，資料庫還留著的（房間重建過）先收掉
    update public.party_games x set status = 'ended', ended_at = now() where x.event_id = p_event and x.status = 'running';
    insert into public.party_games (org_id, event_id, kind, options, request_id, actor_user_id, control_epoch)
      values (v_org, p_event, p_kind, p_options, p_request, p_user, p_epoch) returning * into g;
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (v_org, p_event, p_user, 'party.start', jsonb_build_object('game', g.id, 'kind', p_kind));
  end if;
  return jsonb_build_object('game', g.id, 'status', g.status, 'here', (select count(*) from app.event_checkins(p_event)));
end $$;

-- 房間物件呼叫的 ------------------------------------------------------------------
-- 這幾個人裡已經報到的（沒給是全部）：沒報到的人用連結進來作答不算
create function app.party_here(p_event uuid, p_ids uuid[]) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(jsonb_agg(c.attendee_id), '[]'::jsonb) from app.event_checkins(p_event) c where p_ids is null or c.attendee_id = any(p_ids)
$$;

-- 記下一輪的結果。同一輪已經記過的不改（再送一次是同一份）
create function app.party_round(p_event uuid, p_game uuid, p_round integer, p_data jsonb, p_winners uuid[]) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare g public.party_games;
begin
  select * into g from public.party_games where id = p_game and event_id = p_event for update;
  if not found or g.status <> 'running' then raise exception 'fafa:party_state'; end if;
  if g.rounds ? p_round::text then
    if g.rounds->p_round::text <> p_data then raise exception 'fafa:party_state'; end if;
    return;
  end if;
  update public.party_games set rounds = rounds || jsonb_build_object(p_round::text, p_data), winners = coalesce(p_winners, '{}') where id = p_game;
end $$;

-- 贏家的名字：k 暱稱、t 桌次；mode 是主辦選的名字顯示方式
create function app.party_names(p_event uuid, p_ids uuid[]) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object('mode', e.welcome_names, 'rows', coalesce((
    select jsonb_agg(jsonb_build_object('n', left(a.name, 20), 'k', a.nickname, 't', a.table_label) order by x.o)
    from unnest(p_ids) with ordinality x(id, o) join public.attendees a on a.id = x.id and a.event_id = p_event), '[]'::jsonb))
  from public.events e where e.id = p_event
$$;

create function app.party_end(p_event uuid, p_game uuid) returns void
language sql security definer set search_path = public, pg_temp as $$
  update public.party_games set status = 'ended', ended_at = coalesce(ended_at, now()) where id = p_game and event_id = p_event
$$;

revoke all on function app.drop_purged_party(), app.party_is_on(uuid), app.party_get(uuid), app.party_set(uuid, boolean), app.live_party(uuid, uuid),
  app.party_start(uuid, uuid, text, integer, uuid, jsonb), app.party_here(uuid, uuid[]), app.party_round(uuid, uuid, integer, jsonb, uuid[]),
  app.party_names(uuid, uuid[]), app.party_end(uuid, uuid) from public, anon, authenticated;
grant execute on function app.party_is_on(uuid), app.party_get(uuid), app.party_set(uuid, boolean), app.live_party(uuid, uuid),
  app.party_start(uuid, uuid, text, integer, uuid, jsonb), app.party_here(uuid, uuid[]), app.party_round(uuid, uuid, integer, jsonb, uuid[]),
  app.party_names(uuid, uuid[]), app.party_end(uuid, uuid) to fafa_app;
