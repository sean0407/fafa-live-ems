-- T06 個人 QR 與報到站（AC-CHK-02、03、05、07）
-- 報到站連結＋PIN、已登記的裝置、報到事件（只增不改）、定時開放報到、整場重新產生個人碼。
--
-- 回滾（都還沒有正式資料時）：刪掉這裡新增的函式、觸發器 attendees_code_floor 與四張表
-- （checkin_replays、checkin_events、stations、staff_links），
-- 拿掉 events 的 checkin_opens_at、walk_in_lottery、code_floor 與 attendees_id_event_key，
-- 再把 app.open_checkin(uuid, integer)、app.add_attendee、app.audit_write 還原成 20261215000006 的版本，
-- app.copy_event 還原成 20261215000007 的版本。

alter table public.events
  add column checkin_opens_at timestamptz,                  -- 設定了就在這個時間自動開放報到
  add column walk_in_lottery boolean not null default false, -- 現場新增的人能不能抽獎（P4，預設不能）
  add column code_floor integer not null default 1;          -- 個人碼版本的下限：整場重新產生時加一，之後沒有人的版本可以比它小

alter table public.attendees add constraint attendees_id_event_key unique (id, event_id);

-- 報到站連結：主辦建立，交給工作人員。金鑰與 PIN 只存雜湊，建立時顯示一次。
create table public.staff_links (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  event_id uuid not null,
  label text not null check (label = btrim(label) and length(label) between 1 and 30 and not app.contains_tw_id(label)),
  key_hash bytea not null unique,
  pin_hash text not null,
  failed_attempts integer not null default 0,
  locked_until timestamptz,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  unique (id, event_id),
  foreign key (event_id, org_id) references public.events(id, org_id) on delete cascade
);
create index staff_links_event_idx on public.staff_links(event_id);

-- 已登記的裝置：工作人員用連結＋PIN 登入後建立；之後每個請求都用這裡的憑證（只存雜湊）確認身分。
create table public.stations (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  event_id uuid not null,
  link_id uuid not null,
  name text not null check (name = btrim(name) and length(name) between 1 and 30 and not app.contains_tw_id(name)),
  token_hash bytea not null unique,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  expires_at timestamptz not null,
  foreign key (event_id, org_id) references public.events(id, org_id) on delete cascade,
  foreign key (link_id, event_id) references public.staff_links(id, event_id) on delete cascade
);
create index stations_link_idx on public.stations(link_id);

-- 報到與取消報到的事件：只增不改。有效報到＝最後一次取消之後最早的一筆報到。
-- id 由裝置產生，同一筆重送不會變成兩筆。
-- 參加者與報到站的外鍵延到交易結束才檢查：整場活動刪除時（連帶刪名單、報到站、事件）不會互相卡住；
-- 單獨刪掉一位有報到紀錄的人（例如重新匯入時移除）則會在交易結束時被擋下。
create table public.checkin_events (
  id uuid primary key,
  seq bigint generated always as identity unique,
  org_id uuid not null references public.orgs(id) on delete cascade,
  event_id uuid not null,
  attendee_id uuid not null,
  kind text not null check (kind in ('checkin', 'cancel')),
  method text not null check (method in ('qr', 'search', 'walk_in', 'self')),
  source text not null default 'online' check (source in ('online', 'offline')),
  station_id uuid,
  actor_user_id uuid,
  occurred_at timestamptz not null,
  created_at timestamptz not null default now(),
  foreign key (event_id, org_id) references public.events(id, org_id) on delete cascade,
  constraint checkin_events_attendee_fk foreign key (attendee_id, event_id)
    references public.attendees(id, event_id) deferrable initially deferred,
  constraint checkin_events_station_fk foreign key (station_id)
    references public.stations(id) deferrable initially deferred
);
create index checkin_events_attendee_idx on public.checkin_events(attendee_id, occurred_at, seq);
create index checkin_events_event_idx on public.checkin_events(event_id, occurred_at);

-- 已經處理過、結果是「已經報到過」的請求：沒有寫入報到事件，但要記得這個編號。
-- 不然這個請求晚一點重送時（例如中間有人取消了報到），會被當成新的報到。
create table public.checkin_replays (
  id uuid primary key,
  org_id uuid not null references public.orgs(id) on delete cascade,
  event_id uuid not null,
  attendee_id uuid not null,
  station_id uuid,
  created_at timestamptz not null default now(),
  foreign key (event_id, org_id) references public.events(id, org_id) on delete cascade
);
create index checkin_replays_event_idx on public.checkin_replays(event_id);

insert into public.data_registry (table_name, has_personal_data, retention) values
  ('checkin_replays', false, '活動日後 90 天'),
  ('staff_links', false, '活動日後 90 天'),
  ('stations', true, '活動日後 90 天'),          -- 裝置名稱是工作人員自己填的，可能是人名
  ('checkin_events', true, '活動日後 90 天');

-- 這幾張表都不給應用程式角色直接讀寫（沒有政策＝全部擋下），只能經由下面的函式。
alter table public.staff_links enable row level security;
alter table public.stations enable row level security;
alter table public.checkin_events enable row level security;
alter table public.checkin_replays enable row level security;

-- 個人碼 ---------------------------------------------------------------------
-- 和 packages/core 的 signPersonalCode 同一個算法：短編號（36 進位）-簽章前 12 碼。
create function app.base36(p integer) returns text
language plpgsql immutable set search_path = pg_catalog, pg_temp as $$
declare
  n integer := p;
  s text := '';
begin
  if n is null or n < 0 then return null; end if;
  if n = 0 then return '0'; end if;
  while n > 0 loop
    s := substr('0123456789abcdefghijklmnopqrstuvwxyz', (n % 36) + 1, 1) || s;
    n := n / 36;
  end loop;
  return s;
end $$;

create function app.personal_sig(p_secret bytea, p_short integer, p_version integer) returns text
language sql immutable set search_path = public, extensions, pg_temp as $$
  select substr(translate(encode(hmac(convert_to(p_short::text || '.' || p_version::text, 'UTF8'), p_secret, 'sha256'), 'base64'), '+/', '-_'), 1, 12)
$$;

create function app.personal_code(p_event uuid, p_short integer, p_version integer) returns text
language sql stable security definer set search_path = public, extensions, pg_temp as $$
  select app.base36(p_short) || '-' || app.personal_sig(s.secret, p_short, p_version)
  from public.event_secrets s where s.event_id = p_event
$$;

-- 整場重新產生個人碼：版本加一，舊 QR 全部失效（已印的座位卡要重印）。
create function app.regenerate_codes(p_event uuid) returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v_n integer;
  v_floor integer;
begin
  perform 1 from public.events where id = p_event and org_id = v_org and status not in ('ended', 'readonly') for update;
  if not found then
    if exists (select 1 from public.events where id = p_event and org_id = v_org) then raise exception 'fafa:event_closed'; end if;
    raise exception 'fafa:event_not_found';
  end if;
  -- 新版本比這場活動發過的任何版本都大；下限記在活動上，之後被放回名單的人（復原匯入）也拿不回舊版本
  update public.events e
     set code_floor = greatest(e.code_floor, coalesce((select max(a.code_version) from public.attendees a where a.event_id = p_event), 1)) + 1
   where e.id = p_event returning e.code_floor into v_floor;
  with upd as (update public.attendees set code_version = v_floor where event_id = p_event returning 1)
  select count(*) into v_n from upd;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.regenerate_codes', jsonb_build_object('attendees', v_n));
  return v_n;
end $$;

-- 不管用什麼方式新增或放回一個人（個別新增、匯入、復原匯入、現場新增），個人碼版本都不會低於活動的下限：
-- 整場重新產生之前發出去的 QR，不會因為那個人後來被放回名單而復活。
create function app.enforce_code_floor() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  new.code_version := greatest(new.code_version, coalesce((select e.code_floor from public.events e where e.id = new.event_id), 1));
  return new;
end $$;
create trigger attendees_code_floor before insert or update of code_version on public.attendees
  for each row execute function app.enforce_code_floor();

-- 座位卡與連結匯出：一次一批。p_by 是 table、department 或 all；p_key 是空的代表「沒有填」的那一組。
create function app.event_card_groups(p_event uuid, p_by text)
returns table (key text, n integer)
language sql stable security definer set search_path = public, pg_temp as $$
  select case p_by when 'table' then a.table_label else a.department end, count(*)::integer
  from public.attendees a join public.events e on e.id = a.event_id
  where a.event_id = p_event and e.org_id = app.authorized_org() and p_by in ('table', 'department')
  group by 1 order by 1 nulls last
$$;

create function app.event_cards(p_event uuid, p_by text, p_key text, p_limit integer, p_offset integer)
returns table (id uuid, name text, employee_no text, department text, table_label text, category text, source text, code text)
language sql stable security definer set search_path = public, extensions, pg_temp as $$
  select a.id, a.name, a.employee_no, a.department, a.table_label, a.category, a.source,
         app.base36(a.short_id) || '-' || app.personal_sig(k.secret, a.short_id, a.code_version)
  from public.attendees a join public.events e on e.id = a.event_id join public.event_secrets k on k.event_id = a.event_id
  where a.event_id = p_event and e.org_id = app.authorized_org()
    and case p_by when 'all' then true
                  when 'table' then a.table_label is not distinct from p_key
                  when 'department' then a.department is not distinct from p_key
                  else false end
  order by a.short_id
  limit least(greatest(coalesce(p_limit, 0), 0), 6000) offset greatest(coalesce(p_offset, 0), 0)
$$;

-- 開放報到 -------------------------------------------------------------------
-- 分片數在開放報到時固定（design.md 5.2）：用「人數上限加上現場新增的額度」與目前人數取大的來算，
-- 和 packages/core 的 shardCount 同一個算法（每片 400 人、最多 32 片）。
create function app.checkin_shards(p_event uuid) returns integer
language sql stable security definer set search_path = public, pg_temp as $$
  select least(32, greatest(1, ceil(greatest(
           (select count(*) from public.attendees a where a.event_id = e.id),
           ceil((case when e.activated_at is null then 20 else coalesce(e.attendee_limit, 20) end) * 1.1)
         ) / 400.0)))::integer
  from public.events e where e.id = p_event
$$;

drop function app.open_checkin(uuid, integer);
create function app.open_checkin(p_event uuid) returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v_shards integer;
begin
  update public.events set status = 'checkin_open', shard_count = app.checkin_shards(id), checkin_opened_at = now()
    where id = p_event and org_id = v_org and status = 'draft'
    returning shard_count into v_shards;
  if not found then
    if exists (select 1 from public.events where id = p_event and org_id = v_org) then
      raise exception 'fafa:already_open';
    end if;
    raise exception 'fafa:event_not_found';
  end if;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.open_checkin', jsonb_build_object('shards', v_shards));
  return v_shards;
end $$;

-- 定時開放：到了設定的時間，第一個碰到這場活動的請求（報到站、後台）會把它打開。
-- 不靠排程：排程晚幾分鐘，現場的人就卡在門口。
create function app.auto_open_checkin(p_event uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid;
  v_shards integer;
begin
  update public.events set status = 'checkin_open', shard_count = app.checkin_shards(id), checkin_opened_at = now()
    where id = p_event and status = 'draft' and checkin_opens_at is not null and checkin_opens_at <= now()
    returning org_id, shard_count into v_org, v_shards;
  if found then
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (v_org, p_event, null, 'event.open_checkin', jsonb_build_object('shards', v_shards, 'auto', true));
  end if;
end $$;

-- 報到設定：定時開放的時間（只有還沒開放時能改）、現場新增的人能不能抽獎。
create function app.set_checkin_options(p_event uuid, p_opens_at timestamptz, p_walk_in_lottery boolean) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v_status text;
  v_old timestamptz;
  v_same boolean;
begin
  select status, checkin_opens_at into v_status, v_old from public.events where id = p_event and org_id = v_org for update;
  if not found then raise exception 'fafa:event_not_found'; end if;
  if v_status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  -- 畫面送回來的時間只到毫秒，比對時也只比到毫秒
  v_same := date_trunc('milliseconds', p_opens_at) is not distinct from date_trunc('milliseconds', v_old);
  if v_status <> 'draft' and not v_same then raise exception 'fafa:already_open'; end if;
  if p_opens_at is not null and not v_same
     and (p_opens_at < now() - interval '1 minute' or p_opens_at > now() + interval '400 days') then
    raise exception 'fafa:bad_open_time';
  end if;
  update public.events
    set checkin_opens_at = case when v_same then checkin_opens_at else p_opens_at end,
        walk_in_lottery = coalesce(p_walk_in_lottery, walk_in_lottery)
    where id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.checkin_options',
            jsonb_build_object('timed', p_opens_at is not null, 'walk_in_lottery', coalesce(p_walk_in_lottery, false)));
end $$;

-- 報到狀態 -------------------------------------------------------------------
-- 一位參加者目前有效的報到（沒有就是沒報到）。
create function app.attendee_checkin(p_attendee uuid) returns public.checkin_events
language sql stable security definer set search_path = public, pg_temp as $$
  select c.* from public.checkin_events c
  where c.attendee_id = p_attendee and c.kind = 'checkin'
    and not exists (select 1 from public.checkin_events x
                    where x.attendee_id = c.attendee_id and x.kind = 'cancel'
                      and (x.occurred_at, x.seq) > (c.occurred_at, c.seq))
  order by c.occurred_at, c.seq limit 1
$$;

-- 整場活動目前有效的報到，一人一筆。
create function app.event_checkins(p_event uuid) returns setof public.checkin_events
language sql stable security definer set search_path = public, pg_temp as $$
  select distinct on (c.attendee_id) c.* from public.checkin_events c
  where c.event_id = p_event and c.kind = 'checkin'
    and not exists (select 1 from public.checkin_events x
                    where x.attendee_id = c.attendee_id and x.kind = 'cancel'
                      and (x.occurred_at, x.seq) > (c.occurred_at, c.seq))
  order by c.attendee_id, c.occurred_at, c.seq
$$;

create function app.checkin_counts(p_event uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'checkedIn', (select count(*) from app.event_checkins(p_event)),
    'total', (select count(*) from public.attendees a where a.event_id = p_event))
$$;

-- 站別的顯示名稱：「連結名稱／裝置名稱」。
create function app.station_label(p_station uuid) returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select l.label || '／' || s.name from public.stations s join public.staff_links l on l.id = s.link_id where s.id = p_station
$$;

-- 新增一位參加者（內部用；呼叫的函式要先確認過身分）。後台新增與報到站現場新增都走這裡。
create function app.attendee_insert(p_org uuid, p_event uuid, p_row jsonb, p_source text, p_actor uuid, p_station uuid) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_short integer;
  v_id uuid;
begin
  if p_source not in ('manual', 'walk_in') then raise exception 'fafa:bad_source'; end if;
  update public.events set short_id_seq = short_id_seq + 1, roster_version = roster_version + 1
    where id = p_event and org_id = p_org and status not in ('ended', 'readonly')
    returning short_id_seq into v_short;
  if not found then
    if exists (select 1 from public.events where id = p_event and org_id = p_org) then
      raise exception 'fafa:event_closed';
    end if;
    raise exception 'fafa:event_not_found';
  end if;
  insert into public.attendees (org_id, event_id, short_id, employee_no, name, department, table_label, category,
                                lottery_eligible, hire_date, diet, tags, note, source)
  values (p_org, p_event, v_short, app.norm_employee_no(p_row->>'employee_no'), btrim(p_row->>'name'),
          nullif(btrim(p_row->>'department'), ''), nullif(btrim(p_row->>'table_label'), ''),
          coalesce(nullif(p_row->>'category', ''), case when p_source = 'walk_in' then 'guest' else 'employee' end),
          coalesce((p_row->>'lottery_eligible')::boolean, p_source <> 'walk_in'), -- 現場新增預設不參加抽獎（P4）
          (p_row->>'hire_date')::date, nullif(btrim(p_row->>'diet'), ''),
          coalesce((select array_agg(t) from jsonb_array_elements_text(case when jsonb_typeof(p_row->'tags') = 'array' then p_row->'tags' else '[]'::jsonb end) t), '{}'),
          nullif(btrim(p_row->>'note'), ''), p_source)
  returning id into v_id;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (p_org, p_event, p_actor, 'attendee.add',
            jsonb_build_object('source', p_source) || case when p_station is null then '{}'::jsonb else jsonb_build_object('station', p_station) end);
  return v_id;
end $$;

create or replace function app.add_attendee(p_event uuid, p_row jsonb, p_source text) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  return app.attendee_insert(app.authorized_org(), p_event, p_row, p_source, app.current_user_id(), null);
end $$;

-- 報到站連結（主辦）-----------------------------------------------------------
create function app.create_staff_link(p_event uuid, p_label text)
returns table (id uuid, key text, pin text)
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v_key text := translate(encode(gen_random_bytes(24), 'base64'), '+/', '-_');
  v_pin text := lpad((('x' || encode(gen_random_bytes(4), 'hex'))::bit(32)::bigint % 1000000)::text, 6, '0');
  v_id uuid;
begin
  perform 1 from public.events e where e.id = p_event and e.org_id = v_org and e.status not in ('ended', 'readonly') for update;
  if not found then
    if exists (select 1 from public.events e where e.id = p_event and e.org_id = v_org) then raise exception 'fafa:event_closed'; end if;
    raise exception 'fafa:event_not_found';
  end if;
  if (select count(*) from public.staff_links l where l.event_id = p_event and l.revoked_at is null) >= 20 then
    raise exception 'fafa:too_many_links';
  end if;
  insert into public.staff_links (org_id, event_id, label, key_hash, pin_hash, created_by)
    values (v_org, p_event, btrim(p_label), digest(v_key, 'sha256'), crypt(v_pin, gen_salt('bf', 8)), app.current_user_id())
    returning staff_links.id into v_id;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'station.link_create', jsonb_build_object('link', v_id));
  return query select v_id, v_key, v_pin;
end $$;

-- 撤銷連結：用這個連結登入的報到站，下一個請求就會被拒絕。
create function app.revoke_staff_link(p_event uuid, p_link uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.authorized_org();
begin
  update public.staff_links set revoked_at = now()
    where id = p_link and event_id = p_event and org_id = v_org and revoked_at is null;
  if not found then raise exception 'fafa:link_not_found'; end if;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'station.link_revoke', jsonb_build_object('link', p_link));
end $$;

-- 後台的報到面板：狀態、人數、連結與各連結底下的裝置。
create function app.checkin_summary(p_event uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v jsonb;
begin
  perform 1 from public.events where id = p_event and org_id = v_org;
  if not found then return null; end if;
  perform app.auto_open_checkin(p_event);
  select jsonb_build_object(
    'status', e.status, 'opensAt', e.checkin_opens_at, 'openedAt', e.checkin_opened_at, 'walkInLottery', e.walk_in_lottery,
    'counts', app.checkin_counts(e.id),
    'links', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', l.id, 'label', l.label, 'createdAt', l.created_at, 'revokedAt', l.revoked_at,
        'locked', l.locked_until is not null and l.locked_until > now(),
        'stations', coalesce((
          select jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name, 'lastSeenAt', s.last_seen_at) order by s.created_at)
          from public.stations s where s.link_id = l.id), '[]'::jsonb)
      ) order by l.created_at)
      from public.staff_links l where l.event_id = e.id), '[]'::jsonb))
  into v from public.events e where e.id = p_event;
  return v;
end $$;

-- 報到明細（AC-CHK-07）：每一筆報到與取消報到。
create function app.checkin_export(p_event uuid)
returns table (occurred_at timestamptz, kind text, effective boolean, employee_no text, name text, department text,
               table_label text, category text, method text, station text, source text)
language sql stable security definer set search_path = public, pg_temp as $$
  with eff as materialized (select v.id from app.event_checkins(p_event) v)
  select c.occurred_at, c.kind, exists (select 1 from eff where eff.id = c.id),
         a.employee_no, a.name, a.department, a.table_label, a.category, c.method, l.label || '／' || st.name, c.source
  from public.checkin_events c
  join public.events e on e.id = c.event_id
  join public.attendees a on a.id = c.attendee_id
  left join public.stations st on st.id = c.station_id
  left join public.staff_links l on l.id = st.link_id
  where c.event_id = p_event and e.org_id = app.authorized_org()
  order by c.occurred_at, c.seq
$$;

-- 報到站（工作人員，不用帳號）-------------------------------------------------
-- 連結＋PIN 登入。失敗也要記次數，所以用回傳的 status 表示結果，不丟例外（丟了次數就跟著交易一起取消）。
-- status：ok、bad_link（連結無效、已撤銷或活動已結束）、bad_pin、locked、too_many（這場活動登記的裝置太多）。
create function app.station_login(p_code text, p_key text, p_pin text, p_name text)
returns table (status text, token text, retry_after integer, attempts_left integer)
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  l public.staff_links;
  v_fail integer;
  v_token text;
  v_name text := left(nullif(btrim(coalesce(p_name, '')), ''), 30);
begin
  if p_code is null or p_key is null or length(p_key) > 64 then
    return query select 'bad_link'::text, null::text, null::integer, null::integer; return;
  end if;
  select sl.* into l from public.staff_links sl join public.events e on e.id = sl.event_id
    where sl.key_hash = digest(p_key, 'sha256') and e.code = p_code and sl.revoked_at is null
      and e.status not in ('ended', 'readonly')
    for update of sl;
  if not found then
    return query select 'bad_link'::text, null::text, null::integer, null::integer; return;
  end if;
  if l.locked_until is not null and l.locked_until > now() then
    return query select 'locked'::text, null::text, ceil(extract(epoch from l.locked_until - now()))::integer, 0; return;
  end if;
  if p_pin is null or p_pin !~ '^[0-9]{6}$' or l.pin_hash <> crypt(p_pin, l.pin_hash) then
    v_fail := l.failed_attempts + 1;
    if v_fail >= 5 then
      update public.staff_links set failed_attempts = 0, locked_until = now() + interval '10 minutes' where id = l.id;
      return query select 'locked'::text, null::text, 600, 0; return;
    end if;
    update public.staff_links set failed_attempts = v_fail, locked_until = null where id = l.id;
    return query select 'bad_pin'::text, null::text, null::integer, 5 - v_fail; return;
  end if;
  update public.staff_links set failed_attempts = 0, locked_until = null where id = l.id;
  -- 裝置上限是整場共用的：不同連結同時登入也要排隊算。被停用的連結底下的裝置已經不能用，不占名額。
  perform pg_advisory_xact_lock(hashtextextended('stations:' || l.event_id::text, 0));
  if (select count(*) from public.stations s join public.staff_links sl on sl.id = s.link_id
       where s.event_id = l.event_id and s.expires_at > now() and sl.revoked_at is null) >= 50 then
    return query select 'too_many'::text, null::text, null::integer, null::integer; return;
  end if;
  if v_name is null or app.contains_tw_id(v_name) then v_name := '報到站'; end if;
  v_token := translate(encode(gen_random_bytes(32), 'base64'), '+/=', '-_');
  insert into public.stations (org_id, event_id, link_id, name, token_hash, expires_at)
    values (l.org_id, l.event_id, l.id, v_name, digest(v_token, 'sha256'), now() + interval '24 hours');
  return query select 'ok'::text, v_token, null::integer, null::integer;
end $$;

-- 每個報到站請求的開頭：確認憑證、連結沒被撤銷、沒過期。順便處理定時開放。
create function app.station_auth(p_token text) returns public.stations
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare s public.stations;
begin
  if p_token is null or length(p_token) > 64 then raise exception 'fafa:station_revoked'; end if;
  select st.* into s from public.stations st join public.staff_links l on l.id = st.link_id
    where st.token_hash = digest(p_token, 'sha256') and l.revoked_at is null and st.expires_at > now();
  if not found then raise exception 'fafa:station_revoked'; end if;
  update public.stations set last_seen_at = now() where id = s.id and last_seen_at < now() - interval '1 minute';
  perform app.auto_open_checkin(s.event_id);
  return s;
end $$;

-- 報到站開始受理的條件：活動已開放報到、還沒結束。
-- p_lock：會寫入的動作要先鎖住活動這一列再看狀態，寫完之前主辦結束活動、重新產生個人碼、匯入名單都要等；
-- 鎖的順序一律是「活動 → 參加者」，和匯入、重新產生一致，不會互相卡死。
-- share：報到、取消（彼此可以同時進行）；update：現場新增（一次一筆）；none：只讀（搜尋）。
create function app.station_require_open(p_event uuid, p_lock text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_status text;
begin
  if p_lock = 'update' then select status into v_status from public.events where id = p_event for update;
  elsif p_lock = 'share' then select status into v_status from public.events where id = p_event for share;
  else select status into v_status from public.events where id = p_event;
  end if;
  if v_status = 'draft' then raise exception 'fafa:checkin_not_open'; end if;
  if v_status is null or v_status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
end $$;

create function app.station_state(p_token text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  s public.stations := app.station_auth(p_token);
  v jsonb;
begin
  select jsonb_build_object(
    'station', jsonb_build_object('id', s.id, 'name', s.name, 'label', app.station_label(s.id)),
    'event', jsonb_build_object('id', e.id, 'code', e.code, 'name', e.name, 'status', e.status, 'opensAt', e.checkin_opens_at),
    'counts', app.checkin_counts(e.id),
    'look', app.look_json(e.id))
  into v from public.events e where e.id = s.event_id;
  return v;
end $$;

-- 報到站畫面上顯示的參加者資料。
create function app.station_attendee_json(a public.attendees) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object('id', a.id, 'name', a.name, 'employeeNo', a.employee_no, 'department', a.department,
                            'table', a.table_label, 'diet', a.diet, 'note', a.note, 'category', a.category, 'source', a.source)
$$;

-- 報到的核心（內部用）：鎖住這個人，已經報到就回報先前的時間與站別，否則寫入一筆。
-- 同一個 id 重送只會有一筆，而且不會改變任何東西。呼叫前要先用 station_require_open 鎖住活動。
create function app.checkin_record(p_event uuid, p_attendee uuid, p_id uuid, p_method text, p_station uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  a public.attendees;
  prev public.checkin_events;
  seen public.checkin_replays;
  cur public.checkin_events;
  v_known boolean := false;
  v_result text;
  v_at timestamptz;
  v_station uuid;
begin
  if p_id is null then raise exception 'fafa:bad_checkin_id'; end if;
  select * into a from public.attendees where id = p_attendee and event_id = p_event for update;
  if not found then raise exception 'fafa:attendee_not_found'; end if;
  -- 這個編號處理過了嗎？處理過就不再寫入，只回報這個人現在的狀態。編號只能用在原本那個人身上。
  select * into prev from public.checkin_events where id = p_id;
  if found then
    if prev.attendee_id <> p_attendee or prev.event_id <> p_event or prev.kind <> 'checkin' then
      raise exception 'fafa:bad_checkin_id';
    end if;
    v_known := true;
  else
    select * into seen from public.checkin_replays where id = p_id;
    if found then
      if seen.attendee_id <> p_attendee or seen.event_id <> p_event then raise exception 'fafa:bad_checkin_id'; end if;
      v_known := true;
    end if;
  end if;
  cur := app.attendee_checkin(p_attendee);
  if v_known then
    if cur.id is null then
      v_result := 'cancelled';                      -- 這筆之後被取消了：重送不會讓他變回已報到
    elsif cur.id = p_id then
      v_result := 'ok'; v_at := cur.occurred_at; v_station := cur.station_id;
    else
      v_result := 'duplicate'; v_at := cur.occurred_at; v_station := cur.station_id;
    end if;
  elsif cur.id is not null then
    insert into public.checkin_replays (id, org_id, event_id, attendee_id, station_id)
      values (p_id, a.org_id, p_event, p_attendee, p_station);
    v_result := 'duplicate'; v_at := cur.occurred_at; v_station := cur.station_id;
  else
    -- 用拿到鎖之後的時間：同一個人的事件時間一定照寫入順序遞增
    v_at := clock_timestamp();
    insert into public.checkin_events (id, org_id, event_id, attendee_id, kind, method, station_id, occurred_at)
      values (p_id, a.org_id, p_event, p_attendee, 'checkin', p_method, p_station, v_at);
    v_result := 'ok'; v_station := p_station;
  end if;
  return jsonb_build_object('result', v_result, 'at', v_at, 'station', app.station_label(v_station),
                            'attendee', app.station_attendee_json(a), 'counts', app.checkin_counts(p_event));
end $$;

-- 掃個人 QR 報到。QR 無效（別場活動的、已重新產生的、亂掃的）回 not_found。
create function app.station_checkin_code(p_token text, p_id uuid, p_short integer, p_sig text) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  s public.stations := app.station_auth(p_token);
  v_attendee uuid;
begin
  perform app.station_require_open(s.event_id, 'share');
  -- 先鎖住這個人再比對簽章：比對用的一定是最新的個人碼版本
  select a.id into v_attendee
    from public.attendees a join public.event_secrets k on k.event_id = a.event_id
    where a.event_id = s.event_id and a.short_id = p_short
      and digest(coalesce(p_sig, ''), 'sha256') = digest(app.personal_sig(k.secret, a.short_id, a.code_version), 'sha256')
    for update of a;
  if v_attendee is null then return jsonb_build_object('result', 'not_found'); end if;
  return app.checkin_record(s.event_id, v_attendee, p_id, 'qr', s.id);
end $$;

-- 從搜尋結果報到。
create function app.station_checkin_attendee(p_token text, p_id uuid, p_attendee uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare s public.stations := app.station_auth(p_token);
begin
  perform app.station_require_open(s.event_id, 'share');
  return app.checkin_record(s.event_id, p_attendee, p_id, 'search', s.id);
end $$;

-- 取消報到：寫入一筆取消事件，原本的報到紀錄留著。
create function app.station_cancel(p_token text, p_id uuid, p_attendee uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  s public.stations := app.station_auth(p_token);
  a public.attendees;
  prev public.checkin_events;
  cur public.checkin_events;
begin
  perform app.station_require_open(s.event_id, 'share');
  if p_id is null then raise exception 'fafa:bad_checkin_id'; end if;
  select * into a from public.attendees where id = p_attendee and event_id = s.event_id for update;
  if not found then raise exception 'fafa:attendee_not_found'; end if;
  select * into prev from public.checkin_events where id = p_id;
  cur := app.attendee_checkin(p_attendee);
  if found then
    if prev.attendee_id <> p_attendee or prev.event_id <> s.event_id or prev.kind <> 'cancel' then
      raise exception 'fafa:bad_checkin_id';
    end if;
    -- 重送的取消：不再寫入。這個人後來又報到了的話，照實回報他現在是已報到
    if cur.id is not null then
      return jsonb_build_object('result', 'duplicate', 'at', cur.occurred_at, 'station', app.station_label(cur.station_id),
                                'attendee', app.station_attendee_json(a), 'counts', app.checkin_counts(s.event_id));
    end if;
  else
    if cur.id is null then raise exception 'fafa:not_checked_in'; end if;
    insert into public.checkin_events (id, org_id, event_id, attendee_id, kind, method, station_id, occurred_at)
      values (p_id, a.org_id, s.event_id, p_attendee, 'cancel', 'search', s.id, clock_timestamp());
  end if;
  return jsonb_build_object('result', 'cancelled', 'attendee', app.station_attendee_json(a), 'counts', app.checkin_counts(s.event_id));
end $$;

-- 搜尋：員工編號、姓名、部門。最多回 20 位，more 表示還有更多。
create function app.station_search(p_token text, p_q text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  s public.stations := app.station_auth(p_token);
  v_key text := app.norm_key(left(coalesce(p_q, ''), 50));
  v_like text;
  v jsonb;
begin
  perform app.station_require_open(s.event_id, 'none');
  if v_key = '' then return jsonb_build_object('rows', '[]'::jsonb, 'more', false); end if;
  v_like := '%' || replace(replace(replace(v_key, '\', '\\'), '%', '\%'), '_', '\_') || '%';
  with hit as (
    select app.station_attendee_json(a) || jsonb_build_object('checkedInAt', (app.attendee_checkin(a.id)).occurred_at) as j,
           row_number() over (order by (app.norm_key(a.employee_no) = v_key) desc, (app.norm_key(a.name) = v_key) desc, a.short_id) as rn
    from public.attendees a
    where a.event_id = s.event_id
      and (app.norm_key(a.name) like v_like or app.norm_key(a.employee_no) like v_like or app.norm_key(a.department) like v_like)
    order by rn
    limit 21
  )
  select jsonb_build_object('rows', coalesce(jsonb_agg(hit.j order by hit.rn) filter (where hit.rn <= 20), '[]'::jsonb), 'more', count(*) > 20)
  into v from hit;
  return v;
end $$;

-- 現場新增來賓：建立參加者並直接報到，回傳他的個人碼（報到站顯示成 QR 讓來賓掃）。
-- 同一個 id 重送不會多建一個人。
create function app.station_walk_in(p_token text, p_id uuid, p_row jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  s public.stations := app.station_auth(p_token);
  prev public.checkin_events;
  v_attendee uuid;
  v_lottery boolean;
  v jsonb;
begin
  -- 同一場活動的現場新增排隊處理：重送的那一筆要等前一筆寫完才看得到
  perform app.station_require_open(s.event_id, 'update');
  if p_id is null then raise exception 'fafa:bad_checkin_id'; end if;
  select * into prev from public.checkin_events where id = p_id;
  if found then
    -- 重送只認「同一台報到站、同一個名字」：拿別人的編號來，不會換到那個人的個人 QR
    if prev.event_id <> s.event_id or prev.kind <> 'checkin' or prev.method <> 'walk_in' or prev.station_id is distinct from s.id
       or not exists (select 1 from public.attendees a where a.id = prev.attendee_id and a.source = 'walk_in'
                        and app.norm_key(a.name) = app.norm_key(p_row->>'name')) then
      raise exception 'fafa:bad_checkin_id';
    end if;
    v_attendee := prev.attendee_id;
  else
    select walk_in_lottery into v_lottery from public.events where id = s.event_id;
    v_attendee := app.attendee_insert(s.org_id, s.event_id,
      jsonb_build_object('name', p_row->>'name', 'category', coalesce(nullif(p_row->>'category', ''), 'guest'),
                         'table_label', p_row->>'table_label', 'lottery_eligible', v_lottery),
      'walk_in', null, s.id);
  end if;
  v := app.checkin_record(s.event_id, v_attendee, p_id, 'walk_in', s.id);
  return v || jsonb_build_object(
    'code', (select app.personal_code(a.event_id, a.short_id, a.code_version) from public.attendees a where a.id = v_attendee),
    'eventCode', (select e.code from public.events e where e.id = s.event_id));
end $$;

-- 複製活動：多帶走「現場新增的人能不能抽獎」。定時開放的時間跟著日期走，不複製。
create or replace function app.copy_event(p_event uuid, p_code text, p_name text, p_date date) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v_id uuid;
begin
  insert into public.events (org_id, code, name, event_date, settings, primary_color, walk_in_lottery, copied_from)
  select e.org_id, p_code, p_name, p_date, e.settings, e.primary_color, e.walk_in_lottery, e.id
    from public.events e where e.id = p_event and e.org_id = v_org
  returning id into v_id;
  if v_id is null then raise exception 'fafa:event_not_found'; end if;
  insert into public.event_assets (event_id, org_id, kind, content_type, bytes, hash)
    select v_id, a.org_id, a.kind, a.content_type, a.bytes, a.hash
    from public.event_assets a where a.event_id = p_event and a.org_id = v_org;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, v_id, app.current_user_id(), 'event.copy', jsonb_build_object('from_event', p_event));
  return v_id;
end $$;

-- 操作紀錄：API 可以直接寫的動作多了兩種匯出（個人連結、報到明細）。
create or replace function app.audit_write(p_action text, p_event uuid, p_detail jsonb) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.authorized_org();
begin
  if v_org is null then raise exception 'fafa:not_member'; end if;
  if p_action not in ('event.create', 'event.update', 'audit.export', 'roster.export_links', 'checkin.export') then
    raise exception 'fafa:bad_action';
  end if;
  if p_event is not null and not exists (select 1 from public.events e where e.id = p_event and e.org_id = v_org) then
    raise exception 'fafa:event_not_found';
  end if;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), p_action, coalesce(p_detail, '{}'::jsonb));
end $$;

-- 權限 -----------------------------------------------------------------------
revoke all on function
  app.base36(integer), app.personal_sig(bytea, integer, integer), app.personal_code(uuid, integer, integer),
  app.regenerate_codes(uuid), app.event_card_groups(uuid, text), app.event_cards(uuid, text, text, integer, integer),
  app.checkin_shards(uuid), app.open_checkin(uuid), app.auto_open_checkin(uuid),
  app.set_checkin_options(uuid, timestamptz, boolean),
  app.attendee_checkin(uuid), app.event_checkins(uuid), app.checkin_counts(uuid), app.station_label(uuid),
  app.attendee_insert(uuid, uuid, jsonb, text, uuid, uuid), app.enforce_code_floor(),
  app.create_staff_link(uuid, text), app.revoke_staff_link(uuid, uuid), app.checkin_summary(uuid), app.checkin_export(uuid),
  app.station_login(text, text, text, text), app.station_auth(text), app.station_require_open(uuid, text), app.station_state(text),
  app.station_attendee_json(public.attendees), app.checkin_record(uuid, uuid, uuid, text, uuid),
  app.station_checkin_code(text, uuid, integer, text), app.station_checkin_attendee(text, uuid, uuid),
  app.station_cancel(text, uuid, uuid), app.station_search(text, text), app.station_walk_in(text, uuid, jsonb)
  from public, anon, authenticated;
grant execute on function
  app.regenerate_codes(uuid), app.event_card_groups(uuid, text), app.event_cards(uuid, text, text, integer, integer),
  app.open_checkin(uuid), app.set_checkin_options(uuid, timestamptz, boolean),
  app.create_staff_link(uuid, text), app.revoke_staff_link(uuid, uuid), app.checkin_summary(uuid), app.checkin_export(uuid),
  app.station_login(text, text, text, text), app.station_state(text),
  app.station_checkin_code(text, uuid, integer, text), app.station_checkin_attendee(text, uuid, uuid),
  app.station_cancel(text, uuid, uuid), app.station_search(text, text), app.station_walk_in(text, uuid, jsonb)
  to fafa_app;
