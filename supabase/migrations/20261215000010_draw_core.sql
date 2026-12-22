-- T08 抽獎核心：獎項、抽獎、得獎者。
--
-- 得獎者在資料庫的同一筆交易裡抽出並寫入（app.draw_start），按下開始的當下結果就定了；
-- 揭曉（app.draw_reveal）只是多寫一筆紀錄。揭曉之前，沒有任何函式會把得獎者交出去。
-- 抽選的算法和 packages/core 的 pickWinners 一樣（丟掉會造成偏差的亂數、只洗前幾個位置），
-- 亂數來自 pgcrypto 的 gen_random_bytes（密碼學等級）。沒有任何函式有「指定誰會中」的參數（AC-DRW-07）。

-- 資料表 ---------------------------------------------------------------------

create table public.prizes (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  event_id uuid not null,
  name text not null check (char_length(btrim(name)) between 1 and 60),
  quantity integer not null check (quantity between 1 and 5000),
  per_draw integer not null check (per_draw between 1 and 300),
  position integer not null default 0,
  provider text check (provider is null or char_length(provider) between 1 and 60),
  value integer check (value is null or value between 0 and 100000000),
  kind text not null default 'normal' check (kind in ('normal', 'bonus', 'assigned', 'contest')),
  animation text not null default 'slot' check (animation in ('slot', 'cards', 'balls')),
  rules jsonb not null,
  -- 每改一次設定加一：後台用來擋「兩個人同時改，後存的蓋掉先存的」，控台用來確認開始時的設定就是操作者確認過的那一份
  version integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (event_id, org_id) references public.events(id, org_id) on delete cascade,
  unique (id, event_id),
  constraint prizes_per_draw check (per_draw <= quantity)
);
create index prizes_event_idx on public.prizes(event_id, position, created_at);

create table public.prize_images (
  prize_id uuid primary key references public.prizes(id) on delete cascade,
  org_id uuid not null references public.orgs(id) on delete cascade,
  event_id uuid not null references public.events(id) on delete cascade,
  content_type text not null check (content_type in ('image/png', 'image/jpeg', 'image/webp')),
  bytes bytea not null check (octet_length(bytes) between 1 and 153600),
  hash text not null,
  updated_at timestamptz not null default now(),
  constraint prize_images_is_image check (
    (content_type = 'image/png' and substring(bytes from 1 for 8) = '\x89504e470d0a1a0a'::bytea)
    or (content_type = 'image/jpeg' and substring(bytes from 1 for 3) = '\xffd8ff'::bytea)
    or (content_type = 'image/webp' and substring(bytes from 1 for 4) = '\x52494646'::bytea and substring(bytes from 9 for 4) = '\x57454250'::bytea)
  )
);

-- 每次抽獎。寫入後不再更動。
create table public.draws (
  id uuid primary key default gen_random_uuid(),
  seq bigint generated always as identity unique,
  org_id uuid not null references public.orgs(id) on delete cascade,
  event_id uuid not null,
  prize_id uuid not null,
  round integer not null check (round >= 1),
  request_id uuid not null,
  count integer not null check (count >= 1),
  pool_size integer not null check (pool_size >= count),
  pool_hash text not null check (pool_hash ~ '^[0-9a-f]{64}$'),
  rules jsonb not null,
  rng text not null,
  source text not null default 'online' check (source in ('online', 'offline')),
  device text,
  actor_user_id uuid,
  control_epoch integer not null,
  started_at timestamptz not null default now(),
  foreign key (event_id, org_id) references public.events(id, org_id) on delete cascade,
  foreign key (prize_id, event_id) references public.prizes(id, event_id),
  unique (event_id, request_id),
  unique (prize_id, round)
);
create index draws_event_idx on public.draws(event_id, seq);

-- 揭曉，或還沒揭曉就整輪取消。一次抽獎最多一筆；抽獎目前的狀態由這張表推得。
create table public.draw_actions (
  id bigint generated always as identity primary key,
  draw_id uuid not null unique references public.draws(id) on delete cascade,
  org_id uuid not null references public.orgs(id) on delete cascade,
  event_id uuid not null,
  action text not null check (action in ('reveal', 'cancel')),
  actor_user_id uuid,
  control_epoch integer not null,
  at timestamptz not null default now()
);
create index draw_actions_event_idx on public.draw_actions(event_id);

-- 得獎者。姓名、員工編號、部門、身分類別是抽出當下的快照（名單之後改了或刪了，清冊不受影響）；
-- attendee_id 只是當時的編號，不連到名單。
create table public.winners (
  id uuid primary key default gen_random_uuid(),
  draw_id uuid not null references public.draws(id) on delete cascade,
  org_id uuid not null references public.orgs(id) on delete cascade,
  event_id uuid not null,
  prize_id uuid not null,
  attendee_id uuid not null,
  position integer not null check (position >= 1),
  name text,
  employee_no text,
  department text,
  category text,
  created_at timestamptz not null default now(),
  unique (draw_id, position),
  unique (draw_id, attendee_id)
);
create index winners_event_attendee_idx on public.winners(event_id, attendee_id);
create index winners_prize_idx on public.winners(prize_id);

insert into public.data_registry (table_name, has_personal_data, retention) values
  ('prizes', false, '長期保留（不含個資）'),
  ('prize_images', false, '與獎項相同'),
  ('draws', false, '長期保留（不含個資）'),
  ('draw_actions', false, '長期保留（不含個資）'),
  ('winners', true, '姓名、員工編號、部門留到活動日所屬年度的隔年 3 月 31 日，之後清除');

alter table public.prizes enable row level security;
alter table public.prize_images enable row level security;
alter table public.draws enable row level security;
alter table public.draw_actions enable row level security;
alter table public.winners enable row level security;

-- 只增不改：抽獎、揭曉與取消、得獎者寫入後不能改、不能單獨刪（整場活動刪除時跟著刪除除外）。
-- 得獎者只允許一種修改：保存期限到了，把姓名等快照清成空的。
create function app.forbid_change() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'DELETE' then
    -- 由上層資料（活動、組織）的刪除帶動時，這裡是第二層以上的觸發
    if pg_trigger_depth() > 1 then return old; end if;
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

create trigger draws_append_only before update or delete on public.draws
  for each row execute function app.forbid_change();
create trigger draw_actions_append_only before update or delete on public.draw_actions
  for each row execute function app.forbid_change();
create trigger winners_append_only before update or delete on public.winners
  for each row execute function app.forbid_change();
revoke truncate on public.draws, public.draw_actions, public.winners from fafa_app;

-- 資格規則 -------------------------------------------------------------------
-- 是不是日曆上真的有的一天（2 月 30 日這種不算）。
create function app.valid_date(p text) returns boolean
language plpgsql immutable set search_path = pg_catalog, pg_temp as $$
begin
  if p is null or p !~ '^\d{4}-\d{2}-\d{2}$' then return false; end if;
  return to_char(p::date, 'YYYY-MM-DD') = p;
exception when others then
  return false;
end $$;

-- 規則的格式（和 packages/core 的 PrizeRules 一樣）。API 會先整理過，這裡是最後一道。
create function app.rules_ok(p jsonb) returns boolean
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select coalesce(
    jsonb_typeof(p) = 'object'
    and (select count(*) from jsonb_object_keys(p)) = 7
    and jsonb_typeof(p->'requireEligible') = 'boolean'
    and jsonb_typeof(p->'requireCheckedIn') = 'boolean'
    and jsonb_typeof(p->'excludeWinners') = 'boolean'
    and jsonb_typeof(p->'categories') = 'array' and jsonb_array_length(p->'categories') <= 4
    and jsonb_typeof(p->'departments') = 'array' and jsonb_array_length(p->'departments') <= 200
    and jsonb_typeof(p->'tags') = 'array' and jsonb_array_length(p->'tags') <= 200
    and not jsonb_path_exists(p, '$.categories[*] ? (@.type() != "string")')
    and not jsonb_path_exists(p, '$.departments[*] ? (@.type() != "string")')
    and not jsonb_path_exists(p, '$.tags[*] ? (@.type() != "string")')
    and (jsonb_typeof(p->'hiredOnOrBefore') = 'null'
         or (jsonb_typeof(p->'hiredOnOrBefore') = 'string' and app.valid_date(p->>'hiredOnOrBefore'))),
    false)
$$;
alter table public.prizes add constraint prizes_rules_ok check (app.rules_ok(rules));

-- 目前算數的得獎紀錄：所屬的抽獎沒有被取消（還沒揭曉的也算，名額與人都已經佔住）。
create function app.valid_winners(p_event uuid) returns table (attendee_id uuid, prize_id uuid, draw_id uuid)
language sql stable security definer set search_path = public, pg_temp as $$
  select w.attendee_id, w.prize_id, w.draw_id from public.winners w
  where w.event_id = p_event
    and not exists (select 1 from public.draw_actions x where x.draw_id = w.draw_id and x.action = 'cancel')
$$;

-- 還沒揭曉、也沒取消的抽獎（一場活動同時最多一個）。
create function app.pending_draw(p_event uuid) returns uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select d.id from public.draws d
  where d.event_id = p_event and not exists (select 1 from public.draw_actions x where x.draw_id = d.id)
  order by d.seq desc limit 1
$$;

-- 獎池：這場活動裡符合規則的人。和 packages/core 的 isEligible 是同一套規則，由測試比對。
create function app.prize_pool(p_event uuid, p_rules jsonb) returns setof uuid
language sql stable security definer set search_path = public, pg_temp as $$
  with here as materialized (select c.attendee_id from app.event_checkins(p_event) c),
       won as materialized (select v.attendee_id from app.valid_winners(p_event) v),
       -- 名單重新匯入後同一個人會拿到新的編號：有員工編號的人另外用得獎當下的員工編號認
       won_no as materialized (
         select distinct app.norm_employee_no(w.employee_no) as no from public.winners w
         where w.event_id = p_event and app.norm_employee_no(w.employee_no) is not null
           and not exists (select 1 from public.draw_actions x where x.draw_id = w.draw_id and x.action = 'cancel'))
  select a.id from public.attendees a
  where a.event_id = p_event
    and (not (p_rules->>'requireEligible')::boolean or a.lottery_eligible)
    and (jsonb_array_length(p_rules->'categories') = 0 or p_rules->'categories' ? a.category)
    and (jsonb_array_length(p_rules->'departments') = 0 or p_rules->'departments' ? coalesce(a.department, ''))
    and (jsonb_array_length(p_rules->'tags') = 0
         or exists (select 1 from jsonb_array_elements_text(p_rules->'tags') t where t = any(a.tags)))
    and (p_rules->>'hiredOnOrBefore' is null
         or (a.hire_date is not null and a.hire_date <= (p_rules->>'hiredOnOrBefore')::date))
    and (not (p_rules->>'requireCheckedIn')::boolean or a.id in (select h.attendee_id from here h))
    and (not (p_rules->>'excludeWinners')::boolean
         or (a.id not in (select w.attendee_id from won w)
             and (a.employee_no is null or app.norm_employee_no(a.employee_no) not in (select n.no from won_no n))))
$$;

-- 獎池指紋：參加者編號排序後一行一個，做 SHA-256。和 packages/core 的 poolFingerprint 相同。
create function app.pool_fingerprint(p_ids uuid[]) returns text
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select encode(sha256(convert_to(coalesce(string_agg(x::text, E'\n' order by x::text collate "C"), ''), 'UTF8')), 'hex')
  from unnest(p_ids) x
$$;

-- 抽選 -----------------------------------------------------------------------
-- 把亂數位元組換成 0 到 n-1 的整數；落在會造成偏差的那一段就回 null（呼叫端重取）。
-- 和 packages/core 的 uniformInt 逐位元組相同（測試把所有可能的位元組都比過）。
create function app.uniform_from_bytes(p_n integer, p_bytes bytea) returns integer
language plpgsql immutable set search_path = pg_catalog, pg_temp as $$
declare
  v_len integer := case when p_n <= 256 then 1 when p_n <= 65536 then 2 when p_n <= 16777216 then 3 end;
  v_space bigint;
  v bigint := 0;
begin
  if p_n is null or p_n < 1 or v_len is null then raise exception 'fafa:bad_range'; end if;
  if p_n = 1 then return 0; end if;
  if p_bytes is null or octet_length(p_bytes) <> v_len then raise exception 'fafa:bad_random'; end if;
  v_space := (1::bigint << (8 * v_len));
  for i in 0..v_len - 1 loop v := v * 256 + get_byte(p_bytes, i); end loop;
  if v >= v_space - (v_space % p_n) then return null; end if;
  return (v % p_n)::integer;
end $$;

-- 從名單抽出 p_count 位，回傳的順序就是順位（Fisher–Yates，只洗前 p_count 個位置）。
-- 亂數從 p_stream 依序取用；不夠用時回 null。和 packages/core 的 pickWinners 用同一串位元組會得到同樣的結果（測試比對）。
-- 這個函式不開放給應用程式：它的結果由傳進來的位元組決定。
create function app.pick_from_stream(p_ids uuid[], p_count integer, p_stream bytea) returns uuid[]
language plpgsql immutable set search_path = pg_catalog, pg_temp as $$
declare
  v uuid[] := p_ids;
  n integer := coalesce(cardinality(p_ids), 0);
  v_total integer := coalesce(octet_length(p_stream), 0);
  v_at integer := 0;
  v_len integer;
  v_range integer;
  r integer;
  j integer;
  t uuid;
begin
  if p_count is null or p_count < 0 or p_count > n or n > 100000 then raise exception 'fafa:bad_count'; end if;
  for i in 1..p_count loop
    v_range := n - i + 1;
    if v_range = 1 then
      r := 0;
    else
      v_len := case when v_range <= 256 then 1 when v_range <= 65536 then 2 else 3 end;
      loop
        if v_at + v_len > v_total then return null; end if;
        r := app.uniform_from_bytes(v_range, substring(p_stream from v_at + 1 for v_len));
        v_at := v_at + v_len;
        exit when r is not null;
      end loop;
    end if;
    j := i + r;
    t := v[j]; v[j] := v[i]; v[i] := t;
  end loop;
  return coalesce(v[1:p_count], '{}');
end $$;

-- 正式抽選：亂數來自 pgcrypto。沒有任何參數能影響結果。
create function app.pick_random(p_ids uuid[], p_count integer) returns uuid[]
language plpgsql volatile set search_path = public, extensions, pg_temp as $$
declare
  v_need integer := greatest(coalesce(p_count, 0), 1) * 12 + 64;
  v_stream bytea;
  v uuid[];
begin
  loop
    -- 一次最多拿 1024 個位元組，接起來用；極少數情況不夠用（被丟掉的太多）就整串重拿
    v_stream := ''::bytea;
    while octet_length(v_stream) < v_need loop
      v_stream := v_stream || gen_random_bytes(least(1024, v_need - octet_length(v_stream)));
    end loop;
    v := app.pick_from_stream(p_ids, p_count, v_stream);
    exit when v is not null;
  end loop;
  return v;
end $$;

-- 獎項設定（後台）-------------------------------------------------------------
create function app.prize_public(p public.prizes) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object('id', p.id, 'name', p.name, 'animation', p.animation,
    'image', (select i.hash from public.prize_images i where i.prize_id = p.id))
$$;

create function app.prize_list(p_event uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v_pending boolean;
begin
  if not exists (select 1 from public.events e where e.id = p_event and e.org_id = v_org) then raise exception 'fafa:event_not_found'; end if;
  v_pending := app.pending_draw(p_event) is not null;
  return jsonb_build_object(
    'pending', v_pending,
    'departments', coalesce((select jsonb_agg(d order by d) from (select distinct a.department as d from public.attendees a
                              where a.event_id = p_event and a.department is not null and a.department <> '' order by 1 limit 500) x), '[]'::jsonb),
    'tags', coalesce((select jsonb_agg(t order by t) from (select distinct unnest(a.tags) as t from public.attendees a
                       where a.event_id = p_event order by 1 limit 200) x), '[]'::jsonb),
    'prizes', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', p.id, 'name', p.name, 'quantity', p.quantity, 'perDraw', p.per_draw, 'provider', p.provider, 'value', p.value,
        'kind', p.kind, 'animation', p.animation, 'rules', p.rules, 'version', p.version,
        'image', (select i.hash from public.prize_images i where i.prize_id = p.id),
        'drawn', (select count(*) from app.valid_winners(p_event) v where v.prize_id = p.id),
        'rounds', (select count(*) from public.draws d where d.prize_id = p.id),
        -- 有抽獎還沒揭曉時不算符合人數：人數的變化會讓人猜出誰已經被抽中
        'eligible', case when v_pending then null else (select count(*) from app.prize_pool(p_event, p.rules)) end
      ) order by p.position, p.created_at, p.id)
      from public.prizes p where p.event_id = p_event and p.kind = 'normal'), '[]'::jsonb));
end $$;

-- 這個獎項有一輪抽獎還沒揭曉時，獎項不能改、圖片不能換：舞台上正在轉的就是開始當下的那個獎項。
create function app.prize_busy(p_event uuid, p_prize uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from public.draws d where d.event_id = p_event and d.prize_id = p_prize
                 and not exists (select 1 from public.draw_actions x where x.draw_id = d.id))
$$;

-- p_version：修改時要帶畫面上那一份的版本；別人先改過了就不覆蓋（fafa:prize_changed）。
create function app.prize_save(p_event uuid, p_id uuid, p_name text, p_quantity integer, p_per_draw integer,
                               p_provider text, p_value integer, p_animation text, p_rules jsonb, p_version integer) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.lock_open_event(p_event);
  v_id uuid;
  v_name text := btrim(coalesce(p_name, ''));
  v_provider text := nullif(btrim(coalesce(p_provider, '')), '');
begin
  if char_length(v_name) not between 1 and 60 or p_quantity is null or p_quantity not between 1 and 5000
     or p_per_draw is null or p_per_draw not between 1 and 300 or p_per_draw > p_quantity
     or char_length(coalesce(v_provider, 'x')) > 60 or coalesce(p_value, 0) not between 0 and 100000000
     or p_animation is null or p_animation not in ('slot', 'cards', 'balls') or not app.rules_ok(p_rules) then
    raise exception 'fafa:bad_prize';
  end if;
  if p_id is null then
    if (select count(*) from public.prizes p where p.event_id = p_event) >= 100 then raise exception 'fafa:too_many_prizes'; end if;
    insert into public.prizes (org_id, event_id, name, quantity, per_draw, provider, value, animation, rules, position)
      values (v_org, p_event, v_name, p_quantity, p_per_draw, v_provider, p_value, p_animation, p_rules,
              (select coalesce(max(p.position), 0) + 1 from public.prizes p where p.event_id = p_event))
      returning id into v_id;
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (v_org, p_event, app.current_user_id(), 'prize.create', jsonb_build_object('prize', v_id, 'quantity', p_quantity));
  else
    -- 抽獎交易也會鎖這場活動的抽獎鎖：改數量和抽獎不會交錯
    perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_event::text, 0));
    if not exists (select 1 from public.prizes p where p.id = p_id and p.event_id = p_event and p.kind = 'normal') then raise exception 'fafa:prize_not_found'; end if;
    if app.prize_busy(p_event, p_id) then raise exception 'fafa:draw_pending'; end if;
    if p_version is null or p_version <> (select p.version from public.prizes p where p.id = p_id) then raise exception 'fafa:prize_changed'; end if;
    if p_quantity < (select count(*) from app.valid_winners(p_event) v where v.prize_id = p_id) then raise exception 'fafa:prize_quantity_low'; end if;
    update public.prizes p
      set name = v_name, quantity = p_quantity, per_draw = p_per_draw, provider = v_provider, value = p_value,
          animation = p_animation, rules = p_rules, version = p.version + 1, updated_at = now()
      where p.id = p_id and p.event_id = p_event and p.kind = 'normal'
      returning p.id into v_id;
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (v_org, p_event, app.current_user_id(), 'prize.update', jsonb_build_object('prize', v_id, 'quantity', p_quantity));
  end if;
  return v_id;
end $$;

create function app.prize_delete(p_event uuid, p_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.lock_open_event(p_event);
begin
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_event::text, 0));
  -- 先確認是這場活動的獎項，再看有沒有抽過：別場活動的獎項一律當成不存在
  if not exists (select 1 from public.prizes p where p.id = p_id and p.event_id = p_event) then raise exception 'fafa:prize_not_found'; end if;
  if exists (select 1 from public.draws d where d.prize_id = p_id and d.event_id = p_event) then raise exception 'fafa:prize_in_use'; end if;
  delete from public.prizes p where p.id = p_id and p.event_id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'prize.delete', jsonb_build_object('prize', p_id));
end $$;

-- 調整順序：p_ids 是這場活動全部獎項的新順序。
create function app.prize_order(p_event uuid, p_ids uuid[]) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.lock_open_event(p_event);
begin
  if (select count(*) from public.prizes p where p.event_id = p_event) <> coalesce(cardinality(p_ids), 0)
     or (select count(distinct x) from unnest(p_ids) x) <> coalesce(cardinality(p_ids), 0)
     or exists (select 1 from unnest(p_ids) x where not exists (select 1 from public.prizes p where p.id = x and p.event_id = p_event)) then
    raise exception 'fafa:prize_not_found';
  end if;
  update public.prizes p set position = o.n
    from unnest(p_ids) with ordinality as o(id, n) where p.id = o.id and p.event_id = p_event;
end $$;

create function app.set_prize_image(p_event uuid, p_prize uuid, p_type text, p_bytes bytea) returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.lock_open_event(p_event);
  v_hash text := substr(encode(sha256(p_bytes), 'hex'), 1, 16);
begin
  if not exists (select 1 from public.prizes p where p.id = p_prize and p.event_id = p_event) then raise exception 'fafa:prize_not_found'; end if;
  if app.prize_busy(p_event, p_prize) then raise exception 'fafa:draw_pending'; end if;
  insert into public.prize_images (prize_id, org_id, event_id, content_type, bytes, hash)
    values (p_prize, v_org, p_event, p_type, p_bytes, v_hash)
  on conflict (prize_id) do update
    set content_type = excluded.content_type, bytes = excluded.bytes, hash = excluded.hash, updated_at = now();
  return v_hash;
end $$;

create function app.delete_prize_image(p_event uuid, p_prize uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.lock_open_event(p_event);
begin
  if app.prize_busy(p_event, p_prize) then raise exception 'fafa:draw_pending'; end if;
  delete from public.prize_images i where i.prize_id = p_prize and i.event_id = p_event;
end $$;

-- 公開：獎項圖片會投在大螢幕上，用活動編號、獎項編號與指紋就能讀。
create function app.prize_image(p_event uuid, p_prize uuid, p_hash text) returns table (content_type text, bytes bytea)
language sql stable security definer set search_path = public, pg_temp as $$
  select i.content_type, i.bytes from public.prize_images i
  where i.event_id = p_event and i.prize_id = p_prize and i.hash = p_hash
$$;

-- 控台（用連線憑證上的使用者確認身分）-----------------------------------------
-- 憑證上的人現在還是這場活動所屬組織的成員，才回傳組織編號。
create function app.live_org(p_event uuid, p_user uuid) returns uuid
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_org uuid;
begin
  select e.org_id into v_org from public.events e
    join public.org_members m on m.org_id = e.org_id and m.user_id = p_user
    where e.id = p_event;
  if v_org is null then raise exception 'fafa:not_member'; end if;
  return v_org;
end $$;

-- 一個獎項現在的樣子：還剩幾個、這一輪會抽幾位、符合資格幾人。
create function app.prize_view(p public.prizes, p_with_eligible boolean) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_left integer := p.quantity - (select count(*) from app.valid_winners(p.event_id) v where v.prize_id = p.id);
  v_eligible integer := case when p_with_eligible then (select count(*) from app.prize_pool(p.event_id, p.rules)) end;
begin
  return app.prize_public(p) || jsonb_build_object(
    'quantity', p.quantity, 'left', v_left, 'perDraw', p.per_draw, 'version', p.version,
    'rounds', (select count(*) from public.draws d where d.prize_id = p.id),
    'eligible', v_eligible,
    'next', case when v_eligible is null then least(p.per_draw, v_left) else least(p.per_draw, v_left, v_eligible) end);
end $$;

-- 一次抽獎要顯示的獎項：名稱與動畫用開始當下記下來的那一份（之後改名不影響這一輪）；圖片換過就不顯示。
create function app.draw_prize_view(d public.draws) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select app.prize_view(p, false) || jsonb_build_object(
    'name', d.rules->'prize'->>'name',
    'animation', coalesce(d.rules->'prize'->>'animation', p.animation),
    'image', (select i.hash from public.prize_images i where i.prize_id = p.id and i.hash = d.rules->'prize'->>'image'))
  from public.prizes p where p.id = d.prize_id
$$;

-- 這場活動最新一次抽獎的序號（沒有抽過是 0）。房間用它分辨晚到的舊通知。
create function app.last_draw_seq(p_event uuid) returns bigint
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(max(d.seq), 0) from public.draws d where d.event_id = p_event
$$;

-- 控台的抽獎面板：主控權的世代編號、獎項清單、有沒有還沒揭曉的抽獎。
create function app.live_draw_board(p_event uuid, p_user uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
begin
  perform app.auto_open_checkin(p_event);
  return (select jsonb_build_object(
    'epoch', e.control_epoch, 'status', e.status, 'pending', app.pending_draw(p_event),
    'prizes', coalesce((select jsonb_agg(app.prize_view(p, false) order by p.position, p.created_at, p.id)
                        from public.prizes p where p.event_id = p_event and p.kind = 'normal'), '[]'::jsonb))
    from public.events e where e.id = p_event);
end $$;

-- 選一個獎項準備抽（舞台會顯示獎項與符合人數）。有抽獎還沒揭曉時不能選。
create function app.live_draw_select(p_event uuid, p_user uuid, p_prize uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  v_prize public.prizes;
begin
  if app.pending_draw(p_event) is not null then raise exception 'fafa:draw_pending'; end if;
  select * into v_prize from public.prizes p where p.id = p_prize and p.event_id = p_event and p.kind = 'normal';
  if not found then raise exception 'fafa:prize_not_found'; end if;
  return app.prize_view(v_prize, true) || jsonb_build_object('base', app.last_draw_seq(p_event));
end $$;

-- 把舞台上的抽獎畫面收起來之前確認：是成員、而且沒有抽獎還沒揭曉。
create function app.live_draw_clear(p_event uuid, p_user uuid) returns bigint
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.live_org(p_event, p_user);
begin
  if app.pending_draw(p_event) is not null then raise exception 'fafa:draw_pending'; end if;
  return app.last_draw_seq(p_event);
end $$;

-- 開始抽獎：在這一筆交易裡算出獎池、抽出得獎者、寫入。回傳的內容不含得獎者。
-- p_request 是控台為這一次按鍵產生的編號：同一個編號再送一次，回傳同一次抽獎，不會再抽。
-- p_version、p_expect 是操作者在確認框看到的獎項設定版本與「這一輪抽幾位」：和現在算出來的不一樣就不抽（fafa:draw_changed），請他重新確認。
create function app.draw_start(p_event uuid, p_user uuid, p_prize uuid, p_epoch integer, p_request uuid, p_version integer, p_expect integer) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  v_status text;
  v_epoch integer;
  v_prize public.prizes;
  v_draw public.draws;
  v_left integer;
  v_count integer;
  v_pool uuid[];
  v_picked uuid[];
  v_sample jsonb;
begin
  if p_request is null or p_epoch is null then raise exception 'fafa:bad_option'; end if;
  -- 先鎖住活動（狀態與主控權在這筆交易結束前不會變），再拿這場活動的抽獎鎖：同時只有一個抽獎在算。
  -- 兩個鎖都只在這筆交易內有效，交易結束自動釋放。順序固定是「活動 → 抽獎鎖」（修改獎項也是），不會互相卡死。
  select e.status, e.control_epoch into v_status, v_epoch from public.events e where e.id = p_event for share;
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_event::text, 0));

  select * into v_draw from public.draws d where d.event_id = p_event and d.request_id = p_request;
  if found then
    -- 同一個編號只能是同一個獎項的那一次
    if v_draw.prize_id is distinct from p_prize then raise exception 'fafa:request_conflict'; end if;
    return jsonb_build_object('draw', v_draw.id, 'seq', v_draw.seq, 'round', v_draw.round, 'count', v_draw.count,
      'pool', v_draw.pool_size, 'prize', app.draw_prize_view(v_draw), 'sample', '[]'::jsonb, 'repeat', true,
      'state', (select x.action from public.draw_actions x where x.draw_id = v_draw.id));
  end if;

  if v_status = 'draft' then raise exception 'fafa:draw_not_open'; end if;
  if v_status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  if v_epoch <> p_epoch then raise exception 'fafa:control_lost'; end if;
  if app.pending_draw(p_event) is not null then raise exception 'fafa:draw_pending'; end if;

  select * into v_prize from public.prizes p where p.id = p_prize and p.event_id = p_event and p.kind = 'normal';
  if not found then raise exception 'fafa:prize_not_found'; end if;
  v_left := v_prize.quantity - (select count(*) from app.valid_winners(p_event) v where v.prize_id = p_prize);
  if v_left <= 0 then raise exception 'fafa:prize_exhausted'; end if;

  select coalesce(array_agg(x order by x), '{}') into v_pool from app.prize_pool(p_event, v_prize.rules) x;
  if cardinality(v_pool) = 0 then raise exception 'fafa:pool_empty'; end if;
  v_count := least(v_prize.per_draw, v_left, cardinality(v_pool));
  if p_version is null or p_expect is null or v_prize.version <> p_version or v_count <> p_expect then raise exception 'fafa:draw_changed'; end if;

  v_picked := app.pick_random(v_pool, v_count);

  insert into public.draws (org_id, event_id, prize_id, round, request_id, count, pool_size, pool_hash, rules, rng, actor_user_id, control_epoch)
    values (v_org, p_event, p_prize,
            (select coalesce(max(d.round), 0) + 1 from public.draws d where d.prize_id = p_prize),
            p_request, v_count, cardinality(v_pool), app.pool_fingerprint(v_pool),
            jsonb_build_object('prize', jsonb_build_object('name', v_prize.name, 'quantity', v_prize.quantity, 'perDraw', v_prize.per_draw,
                                                           'kind', v_prize.kind, 'provider', v_prize.provider, 'value', v_prize.value,
                                                           'animation', v_prize.animation, 'version', v_prize.version,
                                                           'image', (select i.hash from public.prize_images i where i.prize_id = p_prize)),
                               'rules', v_prize.rules),
            'pgcrypto.gen_random_bytes', p_user, v_epoch)
    returning * into v_draw;
  insert into public.winners (draw_id, org_id, event_id, prize_id, attendee_id, position, name, employee_no, department, category)
    select v_draw.id, v_org, p_event, p_prize, a.id, o.n, a.name, a.employee_no, a.department, a.category
    from unnest(v_picked) with ordinality as o(id, n) join public.attendees a on a.id = o.id;
  if (select count(*) from public.winners w where w.draw_id = v_draw.id) <> v_count then raise exception 'fafa:draw_failed'; end if;

  -- 給動畫用的名字：從獎池另外隨機取（最多 60 個），和抽出的結果無關
  select coalesce(jsonb_agg(left(s.name, 20)), '[]'::jsonb) into v_sample
    from (select a.name from public.attendees a where a.id = any(v_pool) order by random() limit 60) s;

  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, p_user, 'draw.start',
            jsonb_build_object('draw', v_draw.id, 'prize', p_prize, 'round', v_draw.round, 'count', v_count, 'pool', cardinality(v_pool)));

  return jsonb_build_object('draw', v_draw.id, 'seq', v_draw.seq, 'round', v_draw.round, 'count', v_count,
    'pool', cardinality(v_pool), 'prize', app.draw_prize_view(v_draw), 'sample', v_sample, 'repeat', false, 'state', null);
end $$;

-- 揭曉：多寫一筆紀錄，這時才把得獎者交出去。重複揭曉回傳同樣的內容。
create function app.draw_reveal(p_event uuid, p_user uuid, p_draw uuid, p_epoch integer) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  v_epoch integer;
  v_draw public.draws;
  v_action text;
begin
  select e.control_epoch into v_epoch from public.events e where e.id = p_event for share;
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_event::text, 0));
  select * into v_draw from public.draws d where d.id = p_draw and d.event_id = p_event;
  if not found then raise exception 'fafa:draw_not_found'; end if;
  select x.action into v_action from public.draw_actions x where x.draw_id = p_draw;
  if v_action = 'cancel' then raise exception 'fafa:draw_cancelled'; end if;
  if v_action is null then
    if p_epoch is null or v_epoch <> p_epoch then raise exception 'fafa:control_lost'; end if;
    insert into public.draw_actions (draw_id, org_id, event_id, action, actor_user_id, control_epoch)
      values (p_draw, v_org, p_event, 'reveal', p_user, v_epoch);
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (v_org, p_event, p_user, 'draw.reveal', jsonb_build_object('draw', p_draw, 'prize', v_draw.prize_id, 'round', v_draw.round));
  end if;
  return jsonb_build_object('draw', v_draw.id, 'seq', v_draw.seq, 'round', v_draw.round, 'count', v_draw.count,
    'pool', v_draw.pool_size, 'prize', app.draw_prize_view(v_draw),
    'winners', (select coalesce(jsonb_agg(jsonb_build_object('n', left(coalesce(w.name, ''), 40), 'd', left(coalesce(w.department, ''), 30)) order by w.position), '[]'::jsonb)
                from public.winners w where w.draw_id = p_draw));
end $$;

-- 權限 -----------------------------------------------------------------------
revoke all on function
  app.forbid_change(), app.rules_ok(jsonb), app.valid_winners(uuid), app.pending_draw(uuid), app.prize_pool(uuid, jsonb),
  app.pool_fingerprint(uuid[]), app.uniform_from_bytes(integer, bytea), app.pick_from_stream(uuid[], integer, bytea), app.pick_random(uuid[], integer), app.valid_date(text),
  app.prize_public(public.prizes), app.prize_list(uuid), app.prize_save(uuid, uuid, text, integer, integer, text, integer, text, jsonb, integer),
  app.prize_delete(uuid, uuid), app.prize_order(uuid, uuid[]), app.set_prize_image(uuid, uuid, text, bytea), app.delete_prize_image(uuid, uuid),
  app.prize_image(uuid, uuid, text), app.live_org(uuid, uuid), app.prize_view(public.prizes, boolean), app.live_draw_board(uuid, uuid),
  app.live_draw_select(uuid, uuid, uuid), app.live_draw_clear(uuid, uuid), app.draw_start(uuid, uuid, uuid, integer, uuid, integer, integer), app.draw_reveal(uuid, uuid, uuid, integer),
  app.prize_busy(uuid, uuid), app.draw_prize_view(public.draws), app.last_draw_seq(uuid)
  from public, anon, authenticated;
-- 應用程式角色只拿得到下面這些；抽選用的函式（pick_random 等）、獎池名單、得獎紀錄都不直接開放。
grant execute on function
  app.prize_list(uuid), app.prize_save(uuid, uuid, text, integer, integer, text, integer, text, jsonb, integer),
  app.prize_delete(uuid, uuid), app.prize_order(uuid, uuid[]), app.set_prize_image(uuid, uuid, text, bytea), app.delete_prize_image(uuid, uuid),
  app.prize_image(uuid, uuid, text), app.live_draw_board(uuid, uuid),
  app.live_draw_select(uuid, uuid, uuid), app.live_draw_clear(uuid, uuid), app.draw_start(uuid, uuid, uuid, integer, uuid, integer, integer), app.draw_reveal(uuid, uuid, uuid, integer)
  to fafa_app;
