-- 照片牆（AC-GAM-14、15）：來賓用手機傳照片，在大螢幕拼成字或圖案。和團康遊戲同一個開關
--
-- * photo_walls：每場一份設定（圖案、每人幾張、要不要先看過、現在收不收、被停止上傳的人）。
-- * wall_photos：照片放在資料庫，和名單一起刪。主辦拿掉的只留一筆沒有圖的紀錄，仍算在那個人的張數裡；來賓自己刪的整筆刪掉。
-- * 手機、房間、控台都只經由下面的函式讀寫；沒通過的照片不會出現在給舞台的清單裡。
--
-- 上線順序：先套用這個 migration，再部署 API。舊版 API 配新的資料庫照常能用。
-- 退回：先退回舊版 API，再執行
--   drop trigger event_photos_purged on public.events; drop table public.wall_photos, public.photo_walls;
--   delete from public.data_registry where table_name in ('photo_walls', 'wall_photos');
--   drop function app.drop_purged_photos(), app.photo_mine(uuid, uuid, integer), app.photo_add(uuid, uuid, integer, bytea, text), app.photo_drop(uuid, uuid, integer, uuid),
--     app.photo_wall(uuid), app.live_photos(uuid, uuid), app.photo_set(uuid, uuid, integer, jsonb), app.photo_act(uuid, uuid, text, uuid[]), app.photo_image(uuid, uuid, text);

do $$ begin perform set_config('lock_timeout', '15s', true); end $$;

create table public.photo_walls (
  event_id uuid primary key,
  org_id uuid not null references public.orgs(id) on delete cascade,
  shape text not null default 'heart' check (shape in ('heart', 'square', 'circle', 'star', 'text', 'logo')),
  words text not null default '' check (char_length(words) <= 8),
  per smallint not null default 5 check (per between 1 and 10),
  review boolean not null default false,
  open boolean not null default false,
  blocked uuid[] not null default '{}',
  foreign key (event_id, org_id) references public.events(id, org_id) on delete cascade
);
create table public.wall_photos (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  event_id uuid not null,
  attendee_id uuid not null,
  seq bigint generated always as identity,
  status text not null check (status in ('wait', 'on', 'off')),
  -- 只收 JPEG：手機會先縮小重存，拍攝地點等資訊不會留著
  bytes bytea check (octet_length(bytes) between 1 and 81920 and substring(bytes from 1 for 3) = '\xffd8ff'::bytea),
  hash text not null check (hash ~ '^[0-9a-f]{16}$'),
  created_at timestamptz not null default now(),
  check ((status = 'off') = (bytes is null)),
  foreign key (event_id, org_id) references public.events(id, org_id) on delete cascade,
  foreign key (attendee_id, event_id) references public.attendees(id, event_id) on delete cascade,
  unique (event_id, attendee_id, hash)
);
create index wall_photos_event_idx on public.wall_photos(event_id, seq);
alter table public.photo_walls enable row level security;
alter table public.wall_photos enable row level security;
-- 不給 fafa_app 直接權限：讀寫都經由下面的函式
revoke all on public.photo_walls, public.wall_photos from anon, authenticated, fafa_app;
create trigger photo_walls_not_purged before insert or update on public.photo_walls for each row execute function app.guard_not_purged();
create trigger wall_photos_not_purged before insert or update on public.wall_photos for each row execute function app.guard_not_purged();
insert into public.data_registry (table_name, has_personal_data, retention, purge) values
  ('photo_walls', true, '活動日後 90 天（照片牆的設定與被停止上傳的人，和名單一起刪）', 'event'),
  ('wall_photos', true, '活動日後 90 天（來賓上傳的照片，和名單一起刪；來賓可以隨時刪自己的）', 'event');

create function app.drop_purged_photos() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  delete from public.wall_photos where event_id = new.id;
  delete from public.photo_walls where event_id = new.id;
  return new;
end $$;
create trigger event_photos_purged before update of purged_at on public.events
  for each row when (old.purged_at is null and new.purged_at is not null) execute function app.drop_purged_photos();

-- 手機（身分由連線憑證帶進來；個人碼重新產生後舊憑證讀不到，回 null）-----------------------
create function app.photo_mine(p_event uuid, p_attendee uuid, p_version integer) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'open', coalesce(w.open and app.party_is_on(e.id) and e.status in ('checkin_open', 'live'), false),
    'per', coalesce(w.per, 5),
    'used', (select count(*) from public.wall_photos p where p.event_id = e.id and p.attendee_id = a.id),
    'blocked', coalesce(a.id = any(w.blocked), false),
    'photos', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'hash', p.hash, 'wait', p.status = 'wait') order by p.seq desc)
      from public.wall_photos p where p.event_id = e.id and p.attendee_id = a.id and p.status <> 'off'), '[]'::jsonb))
  from public.attendees a join public.events e on e.id = a.event_id left join public.photo_walls w on w.event_id = e.id
  where a.id = p_attendee and a.event_id = p_event and a.code_version = p_version
$$;

create function app.photo_add(p_event uuid, p_attendee uuid, p_version integer, p_bytes bytea, p_hash text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid;
  w public.photo_walls;
  v_status text;
begin
  -- 上鎖的先後和 photo_set、photo_act 一樣（活動、照片牆），不會互相卡住；鎖著的時候活動不會結束、個人碼不會換
  select e.org_id, e.status into v_org, v_status from public.events e where e.id = p_event for share;
  perform 1 from public.attendees a where a.id = p_attendee and a.event_id = p_event and a.code_version = p_version for share;
  if not found then return null; end if;
  -- 同一場排隊：張數上限不會因為同時上傳而超過
  select * into w from public.photo_walls x where x.event_id = p_event for update;
  if not found or not w.open or not app.party_is_on(p_event) or v_status not in ('checkin_open', 'live') then raise exception 'fafa:photo_closed'; end if;
  if p_attendee = any(w.blocked) then raise exception 'fafa:photo_blocked'; end if;
  if not exists (select 1 from app.event_checkins(p_event) c where c.attendee_id = p_attendee) then raise exception 'fafa:photo_checkin'; end if;
  -- 同一張再送一次（沒收到回應）：算成功，不會變成兩張
  if exists (select 1 from public.wall_photos p where p.event_id = p_event and p.attendee_id = p_attendee and p.hash = p_hash and p.status = 'off') then raise exception 'fafa:photo_removed'; end if;
  if not exists (select 1 from public.wall_photos p where p.event_id = p_event and p.attendee_id = p_attendee and p.hash = p_hash) then
    if (select count(*) from public.wall_photos p where p.event_id = p_event and p.attendee_id = p_attendee) >= w.per then raise exception 'fafa:photo_limit'; end if;
    if (select count(*) from public.wall_photos p where p.event_id = p_event and p.status <> 'off') >= 500 then raise exception 'fafa:photo_full'; end if;
    insert into public.wall_photos (org_id, event_id, attendee_id, status, bytes, hash)
      values (v_org, p_event, p_attendee, case when w.review then 'wait' else 'on' end, p_bytes, p_hash);
  end if;
  return app.photo_mine(p_event, p_attendee, p_version);
end $$;

create function app.photo_drop(p_event uuid, p_attendee uuid, p_version integer, p_photo uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform 1 from public.events e where e.id = p_event for share;
  perform 1 from public.attendees a where a.id = p_attendee and a.event_id = p_event and a.code_version = p_version for share;
  if not found then return null; end if;
  -- 主辦拿掉的那一筆留著：不能刪掉再傳一次
  delete from public.wall_photos p where p.id = p_photo and p.event_id = p_event and p.attendee_id = p_attendee and p.status <> 'off';
  return app.photo_mine(p_event, p_attendee, p_version);
end $$;

-- 房間：給舞台與控台的牆（只有通過的照片，沒有是誰傳的）--------------------------------------
create function app.photo_wall(p_event uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object('shape', w.shape, 'words', w.words, 'per', w.per, 'review', w.review,
    'open', w.open and app.party_is_on(e.id) and e.status in ('checkin_open', 'live'),
    'wait', (select count(*) from public.wall_photos p where p.event_id = e.id and p.status = 'wait'),
    'list', coalesce((select jsonb_agg(jsonb_build_array(p.id, p.hash) order by p.seq) from public.wall_photos p where p.event_id = e.id and p.status = 'on'), '[]'::jsonb))
  from public.photo_walls w join public.events e on e.id = w.event_id where w.event_id = p_event
$$;

-- 控台 -------------------------------------------------------------------------------------
create function app.live_photos(p_event uuid, p_user uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform app.live_org(p_event, p_user);
  return (select jsonb_build_object('epoch', e.control_epoch, 'status', e.status, 'on', app.party_is_on(e.id),
    'shape', coalesce(w.shape, 'heart'), 'words', coalesce(w.words, ''), 'per', coalesce(w.per, 5), 'review', coalesce(w.review, false), 'open', coalesce(w.open and app.party_is_on(e.id) and e.status in ('checkin_open', 'live'), false),
    'photos', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'hash', p.hash, 'wait', p.status = 'wait', 'who', p.attendee_id, 'name', a.name, 'table', a.table_label)
        order by (p.status = 'wait') desc, p.seq desc)
      from public.wall_photos p join public.attendees a on a.id = p.attendee_id where p.event_id = e.id and p.status <> 'off'), '[]'::jsonb),
    'blocked', coalesce((select jsonb_agg(jsonb_build_object('who', a.id, 'name', a.name, 'table', a.table_label) order by a.name) from public.attendees a where a.event_id = e.id and a.id = any(w.blocked)), '[]'::jsonb))
    from public.events e left join public.photo_walls w on w.event_id = e.id where e.id = p_event);
end $$;

-- 圖案、張數、收不收：只有現在的主控能改
create function app.photo_set(p_event uuid, p_user uuid, p_epoch integer, p_set jsonb) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  e public.events;
  v_was boolean;
  v_words text := btrim(p_set->>'words');
begin
  if p_epoch is null or p_set is null or v_words is null or (p_set->>'shape' = 'text' and v_words = '') then raise exception 'fafa:bad_option'; end if;
  select * into e from public.events where id = p_event for update;
  if e.control_epoch <> p_epoch then raise exception 'fafa:control_lost'; end if;
  if (p_set->>'open')::boolean then
    if not app.party_is_on(p_event) then raise exception 'fafa:party_off'; end if;
    if e.status = 'draft' then raise exception 'fafa:party_not_open'; end if;
    if e.status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  end if;
  select open into v_was from public.photo_walls where event_id = p_event;
  insert into public.photo_walls (event_id, org_id, shape, words, per, review, open)
    values (p_event, v_org, p_set->>'shape', v_words, (p_set->>'per')::smallint, (p_set->>'review')::boolean, (p_set->>'open')::boolean)
    on conflict (event_id) do update set shape = excluded.shape, words = excluded.words, per = excluded.per, review = excluded.review, open = excluded.open;
  if coalesce(v_was, false) <> (p_set->>'open')::boolean then
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (v_org, p_event, p_user, 'photo.open', jsonb_build_object('on', (p_set->>'open')::boolean));
  end if;
end $$;

-- 拿掉、通過、停止某個人上傳：這場活動的任何一台控台都可以（要拿掉的照片等不了換主控）
create function app.photo_act(p_event uuid, p_user uuid, p_act text, p_ids uuid[]) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  p_id uuid := case when cardinality(p_ids) = 1 then p_ids[1] end;
begin
  perform 1 from public.events e where e.id = p_event for share;
  perform 1 from public.photo_walls where event_id = p_event for update;
  if not found then raise exception 'fafa:photo_gone'; end if;
  if p_act = 'ok' then
    -- 只通過操作的人看到的那幾張：剛傳進來、他還沒看過的不算
    update public.wall_photos set status = 'on' where event_id = p_event and status = 'wait' and id = any(p_ids);
  elsif p_act = 'off' and p_id is not null then
    update public.wall_photos set status = 'off', bytes = null where event_id = p_event and id = p_id and status <> 'off';
  elsif p_act = 'block' and p_id is not null then
    if not exists (select 1 from public.attendees where id = p_id and event_id = p_event) then raise exception 'fafa:photo_gone'; end if;
    -- 停止這個人上傳：他傳過的也一起拿掉
    update public.photo_walls set blocked = array_append(blocked, p_id) where event_id = p_event and not p_id = any(blocked);
    update public.wall_photos set status = 'off', bytes = null where event_id = p_event and attendee_id = p_id and status <> 'off';
  elsif p_act = 'unblock' and p_id is not null then
    update public.photo_walls set blocked = array_remove(blocked, p_id) where event_id = p_event;
  else raise exception 'fafa:bad_option'; end if;
  if p_act <> 'ok' then
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (v_org, p_event, p_user, case p_act when 'off' then 'photo.off' when 'block' then 'photo.block' else 'photo.unblock' end, jsonb_build_object('id', p_id));
  end if;
end $$;

create function app.photo_image(p_event uuid, p_photo uuid, p_hash text) returns table (content_type text, bytes bytea)
language sql stable security definer set search_path = public, pg_temp as $$
  select 'image/jpeg', p.bytes from public.wall_photos p where p.event_id = p_event and p.id = p_photo and p.hash = p_hash and p.bytes is not null
$$;

revoke all on function app.drop_purged_photos(), app.photo_mine(uuid, uuid, integer), app.photo_add(uuid, uuid, integer, bytea, text), app.photo_drop(uuid, uuid, integer, uuid),
  app.photo_wall(uuid), app.live_photos(uuid, uuid), app.photo_set(uuid, uuid, integer, jsonb), app.photo_act(uuid, uuid, text, uuid[]), app.photo_image(uuid, uuid, text) from public, anon, authenticated;
grant execute on function app.photo_mine(uuid, uuid, integer), app.photo_add(uuid, uuid, integer, bytea, text), app.photo_drop(uuid, uuid, integer, uuid),
  app.photo_wall(uuid), app.live_photos(uuid, uuid), app.photo_set(uuid, uuid, integer, jsonb), app.photo_act(uuid, uuid, text, uuid[]), app.photo_image(uuid, uuid, text) to fafa_app;
