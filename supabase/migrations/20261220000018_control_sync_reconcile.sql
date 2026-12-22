-- T17：控台的離線紀錄回線上傳、入帳，與對帳。
--
-- 控台離線時的每個動作（抽獎、揭曉、取消、作廢、加碼、領取、取消領取、舞台問答）回線後照原樣上傳：
--   * 以（活動、裝置代號、序號）去重；前後雜湊接不上的照樣收下並列進對帳。
--   * 抽獎照當時的結果寫進 draws、winners（來源：離線，保留當時的時間），伺服器不重新判定資格。
--   * 只有六種情況列進對帳（reconcile_items），不自動覆蓋或刪除，由主辦逐筆決定保留或作廢。
--
-- 回滾（都還沒有正式資料時），依序：
-- 1. 刪掉這裡新增的函式：control_ingest(uuid, uuid, text, jsonb)、control_team_rows(uuid, uuid, uuid)、
--    control_team_apply(uuid, uuid, uuid, jsonb, boolean)、control_sync_state(uuid, uuid, text)、reconcile_scan(uuid)、
--    reconcile_list(uuid)、reconcile_decide(uuid, uuid, boolean)、reconcile_open(uuid)、reconcile_rescan(uuid)、reconcile_add(...)、control_apply(...)、control_file_key(uuid, uuid)、
--    control_own_winner(uuid, text)、control_key(uuid)、control_device_tag(uuid, text)、control_pack_extra(uuid, uuid, text)、reconcile_targets(reconcile_items)。
-- 2. 刪掉離線入帳的資料（delete from quiz_games where source = 'offline'；draws 的離線資料連同 winners 一起刪），
--    再刪 quiz_games.source 欄位。
-- 3. 刪掉 reconcile_items、control_records、control_holders 三張表與 data_registry 裡的三列，再刪 quiz_games.offline_applied 欄位。
-- 4. app.audit_write 不用還原（這裡沒有改）。

create table public.control_records (
  event_id uuid not null,
  org_id uuid not null references public.orgs(id) on delete cascade,
  device text not null check (device ~ '^c-[0-9a-f]{40}$'),
  seq integer not null check (seq >= 1),
  id uuid not null,
  kind text not null check (kind in ('draw', 'reveal', 'cancel', 'void', 'bonus', 'claim', 'unclaim', 'team_start', 'team')),
  epoch integer not null,
  at timestamptz not null,
  since integer not null,
  prev text not null check (prev ~ '^[0-9a-f]{64}$'),
  hash text not null check (hash ~ '^[0-9a-f]{64}$'),
  hash_ok boolean not null,          -- API 重算過：內容和它自己的雜湊對得上
  linked boolean not null,           -- 接得上前一筆
  -- 內容。得獎者的姓名、員編、部門不留在這裡（已經寫進 winners）
  data jsonb not null,
  result text not null,              -- ok、held（內容對不上雜湊，沒有入帳）、skipped:<原因>
  uploaded_by uuid,
  received_at timestamptz not null default now(),
  primary key (event_id, device, seq),
  foreign key (event_id, org_id) references public.events(id, org_id) on delete cascade
);
create index control_records_id_idx on public.control_records(id);

create table public.reconcile_items (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  event_id uuid not null,
  kind text not null check (kind in ('removed_winner', 'double_win', 'over_quota', 'stale_epoch', 'chain_gap', 'walkin_dup')),
  -- 同一件事只列一次
  key text not null,
  winner_id uuid,
  draw_id uuid,
  attendee_id uuid,
  other_attendee_id uuid,
  device text,
  seq integer,
  detail jsonb not null default '{}'::jsonb,
  status text not null default 'open' check (status in ('open', 'kept', 'voided')),
  decided_by uuid,
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  foreign key (event_id, org_id) references public.events(id, org_id) on delete cascade,
  unique (event_id, kind, key)
);
create index reconcile_items_event_idx on public.reconcile_items(event_id, status, created_at);

insert into public.data_registry (table_name, has_personal_data, retention) values
  ('control_records', false, '活動日後 90 天'),
  ('reconcile_items', false, '長期保留（不含個資）');
alter table public.control_records enable row level security;
alter table public.reconcile_items enable row level security;
revoke truncate on public.control_records, public.reconcile_items from fafa_app;

alter table public.quiz_games add column source text not null default 'online' check (source in ('online', 'offline'));
-- 離線場次的分數是照第幾筆紀錄重算的（只往前更新，晚到的舊結果不會蓋掉新的）
alter table public.quiz_games add column offline_applied integer;

-- 哪一台控台（裝置代號）在哪個主控世代下載過離線資料。只有這些才能上傳、匯入離線紀錄，紀錄的世代也要對得上。
create table public.control_holders (
  event_id uuid not null,
  org_id uuid not null references public.orgs(id) on delete cascade,
  device text not null check (device ~ '^c-[0-9a-f]{40}$'),
  epoch integer not null,
  at timestamptz not null default now(),
  primary key (event_id, device, epoch),
  foreign key (event_id, org_id) references public.events(id, org_id) on delete cascade
);
insert into public.data_registry (table_name, has_personal_data, retention) values ('control_holders', false, '活動日後 90 天');
alter table public.control_holders enable row level security;
revoke truncate on public.control_holders from fafa_app;

-- 和 core 的 controlDeviceTag 一樣的算法
create function app.control_device_tag(p_event uuid, p_device text) returns text
language sql immutable set search_path = public, extensions, pg_temp as $$
  select 'c-' || left(encode(digest('fafa-control-device' || chr(10) || p_event::text || chr(10) || p_device, 'sha256'), 'hex'), 40)
$$;

-- 控台備份檔的檢查碼金鑰：和報到站的同步金鑰分開（報到站拿得到同步金鑰，不能讓它做得出控台的備份檔）
create function app.control_key(p_event uuid) returns text
language sql stable security definer set search_path = public, extensions, pg_temp as $$
  select translate(encode(hmac(convert_to('fafa-control-file', 'UTF8'), s.secret, 'sha256'), 'base64'), '+/=', '-_')
  from public.event_secrets s where s.event_id = p_event
$$;

-- 主控下載離線資料時一起給：同步金鑰、控台備份檔金鑰、這台已經入帳到第幾筆；同時記下這台在這個世代當過主控
create function app.control_pack_extra(p_event uuid, p_user uuid, p_device text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_epoch integer := app.live_holder(p_event, p_user, p_device, true);
  v_tag text := app.control_device_tag(p_event, p_device);
begin
  insert into public.control_holders (event_id, org_id, device, epoch)
    select p_event, e.org_id, v_tag, v_epoch from public.events e where e.id = p_event
    on conflict do nothing;
  return jsonb_build_object('syncKey', app.live_sync_key(p_event, p_user, p_device), 'controlKey', app.control_key(p_event),
    'synced', (app.control_sync_state(p_event, p_user, v_tag)->>'seq')::integer);
end $$;

-- 列一筆對帳（已經列過的不重複）
create function app.reconcile_add(p_org uuid, p_event uuid, p_kind text, p_key text, p_winner uuid, p_draw uuid,
  p_attendee uuid, p_other uuid, p_device text, p_seq integer, p_detail jsonb) returns void
language sql security definer set search_path = public, pg_temp as $$
  insert into public.reconcile_items (org_id, event_id, kind, key, winner_id, draw_id, attendee_id, other_attendee_id, device, seq, detail)
    values (p_org, p_event, p_kind, p_key, p_winner, p_draw, p_attendee, p_other, p_device, p_seq, coalesce(p_detail, '{}'::jsonb))
    on conflict (event_id, kind, key) do nothing
$$;

-- 這位得獎者是不是這台控台自己離線抽出來的
create function app.control_own_winner(p_winner uuid, p_device text) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from public.winners w join public.draws d on d.id = w.draw_id
                 where w.id = p_winner and d.source = 'offline' and d.device = p_device)
$$;

-- 一筆離線紀錄入帳。接不上（獎項不見了、狀態對不上）就丟例外，由呼叫端記成 skipped 並列進對帳。
-- p_trusted：這筆之前這台的紀錄都接得上、而且世代就是現在的主控世代。不受信任的紀錄只能動這台自己離線抽的東西。
create function app.control_apply(p_org uuid, p_event uuid, p_user uuid, p_device text, p_kind text, p_epoch integer,
  p_at timestamptz, d jsonb, p_trusted boolean) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_prize public.prizes;
  v_draw public.draws;
  v_action text;
  v_winner public.winners;
  v_claim public.prize_claims;
  v_round integer;
  v_name text;
  v_provider text;
  w jsonb;
  i integer := 0;
begin
  if p_kind = 'draw' then
    -- 同一筆已經入帳過（同活動、同一台離線抽的）就略過；編號在別的地方用過是假的或撞號，不收
    if exists (select 1 from public.draws x where x.id = (d->>'draw')::uuid) then
      if exists (select 1 from public.draws x where x.id = (d->>'draw')::uuid and x.event_id = p_event and x.source = 'offline' and x.device = p_device) then return; end if;
      raise exception 'id_conflict';
    end if;
    select * into v_prize from public.prizes p where p.id = (d->>'prize')::uuid and p.event_id = p_event;
    if not found then raise exception 'no_prize'; end if;
    if jsonb_typeof(d->'winners') is distinct from 'array' or jsonb_array_length(d->'winners') <> (d->>'count')::integer
       or (d->>'count')::integer not between 1 and 300 then raise exception 'bad_draw'; end if;
    if exists (select 1 from public.draws x where x.event_id = p_event and x.request_id = (d->>'request')::uuid) then raise exception 'request_used'; end if;
    -- 輪次：當時記的那一輪如果線上已經用掉了，排到後面（名額有沒有超出另外對帳）
    v_round := (d->>'round')::integer;
    if v_round is null or v_round < 1 or exists (select 1 from public.draws x where x.prize_id = v_prize.id and x.round = v_round) then
      select coalesce(max(x.round), 0) + 1 into v_round from public.draws x where x.prize_id = v_prize.id;
    end if;
    insert into public.draws (id, org_id, event_id, prize_id, round, request_id, count, pool_size, pool_hash, rules, rng, source, device,
                              actor_user_id, control_epoch, started_at, kind)
      values ((d->>'draw')::uuid, p_org, p_event, v_prize.id, v_round, (d->>'request')::uuid, (d->>'count')::integer,
              greatest((d->>'pool')::integer, (d->>'count')::integer), d->>'poolHash',
              -- 和線上抽獎同一個格式：當時的獎項快照、規則；重抽記下補的是哪幾位被作廢的人（照作廢的先後，前面補過的不算）
              jsonb_build_object('prize', jsonb_build_object('name', coalesce(d->'snap'->>'name', v_prize.name), 'quantity', v_prize.quantity,
                                   'perDraw', v_prize.per_draw, 'kind', v_prize.kind, 'provider', v_prize.provider, 'value', v_prize.value,
                                   'animation', coalesce(d->'snap'->>'animation', v_prize.animation), 'version', v_prize.version,
                                   'image', (select i.hash from public.prize_images i where i.prize_id = v_prize.id)),
                                 -- 規則只收格式正確的，不然用獎項現在的
                                 'rules', case when app.rules_ok(d->'rules') then d->'rules' else v_prize.rules end)
                || case when (d->>'redraw')::boolean then jsonb_build_object('redrawFor', (
                     select coalesce(jsonb_agg(q.winner_id order by q.id), '[]'::jsonb) from (
                       select v.winner_id, v.id from public.winner_actions v join public.winners w on w.id = v.winner_id
                       where w.prize_id = v_prize.id and v.action = 'void' and not app.draw_cancelled(w.draw_id)
                       order by v.id
                       offset (select coalesce(sum(x.count), 0) from public.draws x where x.prize_id = v_prize.id and x.kind = 'redraw' and not app.draw_cancelled(x.id))
                       limit (d->>'count')::integer) q)) else '{}'::jsonb end,
              left(coalesce(d->>'rng', 'crypto.getRandomValues'), 60), 'offline', p_device, p_user, p_epoch, p_at,
              case when (d->>'redraw')::boolean then 'redraw' else 'draw' end);
    for w in select * from jsonb_array_elements(d->'winners') loop
      i := i + 1;
      insert into public.winners (id, draw_id, org_id, event_id, prize_id, attendee_id, position, name, employee_no, department, category, created_at)
        values ((w->>'id')::uuid, (d->>'draw')::uuid, p_org, p_event, v_prize.id, (w->>'a')::uuid, i,
                left(w->>'n', 100), left(w->>'e', 60), nullif(left(w->>'d', 60), ''),
                (select a.category from public.attendees a where a.id = (w->>'a')::uuid and a.event_id = p_event), p_at);
    end loop;

  elsif p_kind in ('reveal', 'cancel') then
    select * into v_draw from public.draws x where x.id = (d->>'draw')::uuid and x.event_id = p_event;
    if not found then raise exception 'no_draw'; end if;
    -- 離線只能揭曉、取消這台自己離線抽的（線上抽的、別台抽的不動）
    if v_draw.source <> 'offline' or v_draw.device is distinct from p_device then raise exception 'not_own'; end if;
    select a.action into v_action from public.draw_actions a where a.draw_id = v_draw.id;
    if found then
      if v_action = p_kind then return; end if;
      raise exception 'draw_settled';
    end if;
    insert into public.draw_actions (draw_id, org_id, event_id, action, actor_user_id, control_epoch, at, reason)
      values (v_draw.id, p_org, p_event, p_kind, p_user, p_epoch, p_at,
              case when p_kind = 'cancel' then case when d->>'reason' in ('mistake', 'rehearsal', 'host', 'other') then d->>'reason' else 'other' end end);

  elsif p_kind = 'void' then
    select * into v_winner from public.winners x where x.id = (d->>'winner')::uuid and x.event_id = p_event;
    if not found then raise exception 'no_winner'; end if;
    if not app.draw_is_revealed(v_winner.draw_id) then raise exception 'not_revealed'; end if;
    if not p_trusted and not app.control_own_winner(v_winner.id, p_device) then raise exception 'stale'; end if;
    if app.winner_voided(v_winner.id) then return; end if;
    if d->>'reason' not in ('absent', 'declined', 'ineligible', 'mistake') then raise exception 'bad_reason'; end if;
    insert into public.winner_actions (winner_id, org_id, event_id, action, reason, return_to_pool, actor_user_id, control_epoch, at)
      values (v_winner.id, p_org, p_event, 'void', d->>'reason', coalesce((d->>'returnToPool')::boolean, false), p_user, p_epoch, p_at);

  elsif p_kind = 'bonus' then
    if exists (select 1 from public.prizes p where p.id = (d->>'prize')::uuid) then
      if exists (select 1 from public.prizes p where p.id = (d->>'prize')::uuid and p.event_id = p_event and p.kind = 'bonus') then return; end if;
      raise exception 'id_conflict';
    end if;
    v_name := btrim(coalesce(d->>'name', ''));
    v_provider := nullif(btrim(coalesce(d->>'provider', '')), '');
    if exists (select 1 from public.prizes p where p.event_id = p_event and p.request_id = (d->>'request')::uuid) then raise exception 'request_used'; end if;
    insert into public.prizes (id, org_id, event_id, name, quantity, per_draw, provider, kind, animation, rules, position, request_id, request_body, created_at)
      values ((d->>'prize')::uuid, p_org, p_event, v_name, (d->>'quantity')::integer, least((d->>'quantity')::integer, 300), v_provider, 'bonus', 'slot',
              jsonb_build_object('requireEligible', true, 'categories', '[]'::jsonb, 'departments', '[]'::jsonb, 'tags', '[]'::jsonb,
                                 'hiredOnOrBefore', null, 'requireCheckedIn', true, 'excludeWinners', not coalesce((d->>'repeat')::boolean, false)),
              (select coalesce(max(p.position), 0) + 1 from public.prizes p where p.event_id = p_event), (d->>'request')::uuid,
              jsonb_build_object('name', v_name, 'quantity', (d->>'quantity')::integer, 'provider', v_provider, 'repeat', coalesce((d->>'repeat')::boolean, false)),
              p_at);

  elsif p_kind = 'claim' then
    if exists (select 1 from public.prize_claims c where c.id = (d->>'claim')::uuid) then
      if exists (select 1 from public.prize_claims c where c.id = (d->>'claim')::uuid and c.event_id = p_event and c.winner_id = (d->>'winner')::uuid) then return; end if;
      raise exception 'id_conflict';
    end if;
    select * into v_winner from public.winners x where x.id = (d->>'winner')::uuid and x.event_id = p_event;
    if not found then raise exception 'no_winner'; end if;
    if not p_trusted and not app.control_own_winner(v_winner.id, p_device) then raise exception 'stale'; end if;
    if app.winner_voided(v_winner.id) then raise exception 'winner_void'; end if;
    v_claim := app.winner_claim(v_winner.id);
    if v_claim.id is not null then raise exception 'already_claimed'; end if;
    insert into public.prize_claims (id, winner_id, org_id, event_id, kind, method, source, actor_user_id, occurred_at)
      values ((d->>'claim')::uuid, v_winner.id, p_org, p_event, 'claim', 'search', 'offline', p_user, p_at);

  elsif p_kind = 'unclaim' then
    if coalesce(d->>'claim', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then raise exception 'bad_claim'; end if;
    if exists (select 1 from public.prize_claims c where c.id = (d->>'id')::uuid) then
      if exists (select 1 from public.prize_claims c where c.id = (d->>'id')::uuid and c.event_id = p_event and c.winner_id = (d->>'winner')::uuid) then return; end if;
      raise exception 'id_conflict';
    end if;
    select * into v_winner from public.winners x where x.id = (d->>'winner')::uuid and x.event_id = p_event;
    if not found then raise exception 'no_winner'; end if;
    if not p_trusted and not app.control_own_winner(v_winner.id, p_device) then raise exception 'stale'; end if;
    v_claim := app.winner_claim(v_winner.id);
    -- 要取消的就是當時那一筆領取（之後又有別的領取就不動）
    if v_claim.id is distinct from (d->>'claim')::uuid then raise exception 'claim_changed'; end if;
    insert into public.prize_claims (id, winner_id, org_id, event_id, kind, method, source, actor_user_id, occurred_at)
      values ((d->>'id')::uuid, v_winner.id, p_org, p_event, 'cancel', 'search', 'offline', p_user, p_at);

  elsif p_kind = 'team_start' then
    if exists (select 1 from public.quiz_games g where g.id = (d->>'game')::uuid) then
      if exists (select 1 from public.quiz_games g where g.id = (d->>'game')::uuid and g.event_id = p_event and g.source = 'offline') then return; end if;
      raise exception 'id_conflict';
    end if;
    -- 離線的場次入帳時就是結束的（線上同時只能有一場進行中）；分數由 API 照每一步重算後寫入
    insert into public.quiz_games (id, org_id, event_id, quiz_id, quiz_name, mode, questions, request_id, status, actor_user_id,
                                   control_epoch, started_at, ended_at, teams, source)
      values ((d->>'game')::uuid, p_org, p_event,
              (select z.id from public.quizzes z where z.id = (d->>'quiz')::uuid and z.event_id = p_event),
              left(coalesce(nullif(d->>'name', ''), '離線問答'), 200), 'stage', d->'questions', (d->>'game')::uuid, 'ended', p_user,
              p_epoch, p_at, p_at, d->'teams', 'offline');

  elsif p_kind = 'team' then
    if not exists (select 1 from public.quiz_games g where g.id = (d->>'game')::uuid and g.event_id = p_event and g.source = 'offline') then
      raise exception 'no_game';
    end if;
  end if;
end $$;

-- 六種情況裡看得出來的四種：重掃一次目前的資料（重複的不會再列）。
create function app.reconcile_scan(p_event uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid;
begin
  select e.org_id into v_org from public.events e where e.id = p_event;
  if not found then return; end if;
  -- 沒有任何離線抽獎、離線現場新增：不用掃
  if not exists (select 1 from public.draws d where d.event_id = p_event and d.source = 'offline')
     and not exists (select 1 from public.checkin_events c where c.event_id = p_event and c.method = 'walk_in' and c.source = 'offline') then
    return;
  end if;

  -- 這場活動每一位得獎者（抽獎沒取消的；還沒揭曉的也算，名額與資格已經佔了）
  create temp table if not exists pg_temp.fafa_valid (winner_id uuid, draw_id uuid, prize_id uuid, attendee_id uuid, employee_no text,
    offline boolean, started_at timestamptz, pos integer, rules jsonb, quantity integer, kind text, revealed boolean, voided boolean, returned boolean)
    on commit drop;
  truncate pg_temp.fafa_valid;
  insert into pg_temp.fafa_valid
    select w.id, w.draw_id, w.prize_id, w.attendee_id, app.norm_employee_no(w.employee_no), d.source = 'offline', d.started_at, w.position, d.rules, p.quantity,
           d.kind, app.draw_is_revealed(w.draw_id), v.id is not null, coalesce(v.return_to_pool, false)
    from public.winners w
    join public.draws d on d.id = w.draw_id
    join public.prizes p on p.id = w.prize_id
    left join public.winner_actions v on v.winner_id = w.id and v.action = 'void'
    where w.event_id = p_event and not app.draw_cancelled(w.draw_id);

  -- 1. 得獎者已經不在名單上
  perform app.reconcile_add(v_org, p_event, 'removed_winner', v.winner_id::text, v.winner_id, v.draw_id, v.attendee_id, null, null, null, null)
    from pg_temp.fafa_valid v
    where v.offline and v.revealed and not v.voided and not exists (select 1 from public.attendees a where a.id = v.attendee_id and a.event_id = p_event);

  -- 2. 不可重複中獎的獎項，同一個人之前已經佔過中獎資格（和獎池的規則一樣：指定頒獎不算；作廢時放回獎池的不算）。
  --    兩筆裡至少一筆是離線的才比；照比較晚那一筆的獎項規則判斷，列比較晚的那一筆（線上的也列）。
  perform app.reconcile_add(v_org, p_event, 'double_win', v.winner_id::text, v.winner_id, v.draw_id, v.attendee_id, null, null, null,
      jsonb_build_object('other', (select o.winner_id from pg_temp.fafa_valid o
        where o.winner_id <> v.winner_id and o.kind <> 'assigned' and not (o.voided and o.returned)
          and (o.attendee_id = v.attendee_id or (v.employee_no is not null and o.employee_no = v.employee_no))
          and (o.started_at, o.pos, o.winner_id) < (v.started_at, v.pos, v.winner_id)
        order by o.started_at, o.pos limit 1)))
    from pg_temp.fafa_valid v
    where v.revealed and not v.voided and v.kind <> 'assigned' and coalesce((v.rules->'rules'->>'excludeWinners')::boolean, false)
      and exists (select 1 from pg_temp.fafa_valid o
        where o.winner_id <> v.winner_id and o.kind <> 'assigned' and not (o.voided and o.returned)
          and (o.attendee_id = v.attendee_id or (v.employee_no is not null and o.employee_no = v.employee_no))
          and (o.started_at, o.pos, o.winner_id) < (v.started_at, v.pos, v.winner_id)
          and (v.offline or o.offline));

  -- 3. 名額超出：超出幾位，就列幾位離線抽出的（離線裡最晚的先列；線上抽出的不列）
  perform app.reconcile_add(v_org, p_event, 'over_quota', r.winner_id::text, r.winner_id, r.draw_id, r.attendee_id, null, null, null,
      jsonb_build_object('quantity', r.quantity, 'valid', r.total))
    from (
      select v.*, row_number() over (partition by v.prize_id, v.offline order by v.started_at desc, v.pos desc, v.winner_id desc) as rn,
             count(*) over (partition by v.prize_id) as total
      from pg_temp.fafa_valid v where not v.voided
    ) r
    where r.offline and r.revealed and r.rn <= r.total - r.quantity;

  -- 6. 可能重複的現場新增：姓名（去掉頭尾空白、不分大小寫）與類別相同，其中一位是報到站離線時現場新增的（另一位可以是名單上原本就有的）。
  --    先後照現場新增那一刻的時間（離線新增的人是補傳時才建立名單資料，不能看建立時間）；列的時候 other 是比較晚、作廢時要取消報到的那位，
  --    而且一定是離線現場新增的。
  perform app.reconcile_add(v_org, p_event, 'walkin_dup', t1.id::text || ':' || t2.id::text, null, null, t1.id, t2.id, null, null, null)
    from (select a.id, a.name, a.category, coalesce((select min(c.occurred_at) from public.checkin_events c
                                 where c.event_id = p_event and c.attendee_id = a.id and c.method = 'walk_in'), a.created_at) as t
          from public.attendees a where a.event_id = p_event) t1
    join (select a.id, a.name, a.category, min(c.occurred_at) as t
          from public.attendees a join public.checkin_events c on c.event_id = p_event and c.attendee_id = a.id and c.method = 'walk_in' and c.source = 'offline'
          where a.event_id = p_event group by a.id) t2
      on t2.id <> t1.id and lower(btrim(t2.name)) = lower(btrim(t1.name)) and t2.category is not distinct from t1.category
      and (t1.t, t1.id) < (t2.t, t2.id);
end $$;

-- 控台上傳離線紀錄。p_records：[{seq,id,kind,epoch,at,since,prev,hash,hashOk,data}]，同一台、照序號。
-- 回傳：這台在伺服器上的最後序號與雜湊、要通知的抽獎、要重算分數的問答場次、還沒決定的對帳筆數。
create function app.control_ingest(p_event uuid, p_user uuid, p_device text, p_records jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  v_status text;
  v_epoch integer;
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
  v_who uuid[] := '{}';
  v_new integer := 0;
  v_total integer;
  v_fresh integer;
begin
  if p_device is null or p_device !~ '^c-[0-9a-f]{40}$' or jsonb_typeof(p_records) is distinct from 'array'
     or jsonb_array_length(p_records) > 500 then raise exception 'fafa:bad_sync'; end if;
  select e.status, e.control_epoch, e.created_at into v_status, v_epoch, v_created from public.events e where e.id = p_event for share;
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
                        and (not c.linked or c.result <> 'ok'))
      and (select count(*) from public.control_records c where c.event_id = p_event and c.device = p_device and c.seq < (r->>'seq')::integer)
          = (r->>'seq')::integer - 1;
    -- 時間：裝置的時鐘可能不準，收在「活動建立之後、現在之前」
    v_at := least(greatest((r->>'at')::timestamptz, v_created), now());
    v_result := 'ok';
    if not coalesce((r->>'hashOk')::boolean, false) then
      v_result := 'held';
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
    -- 先前缺的這一筆補到了：下一筆（之前收下時接不上）現在接得上了（之前列的對帳留著，由主辦決定）
    if coalesce((r->>'hashOk')::boolean, false) then
      update public.control_records c set linked = true
        where c.event_id = p_event and c.device = p_device and c.seq = (r->>'seq')::integer + 1 and c.prev = r->>'hash' and c.hash_ok and not c.linked;
    end if;

    -- 5. 紀錄不連續：接不上前一筆、內容對不上雜湊、或這一筆沒辦法入帳
    if not v_linked or v_result <> 'ok' then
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
    -- 這台離線開過的問答場次：每次都重算（上次重算可能沒做完）
    'games', (select coalesce(jsonb_agg(distinct (c.data->>'game')::uuid), '[]'::jsonb) from public.control_records c
              where c.event_id = p_event and c.device = p_device and c.kind = 'team_start' and c.result = 'ok'),
    'who', (select coalesce(jsonb_agg(distinct x), '[]'::jsonb) from (
              select unnest(v_who) as x
              union select w.attendee_id from public.winners w where w.draw_id = any(v_draws) and w.event_id = p_event and app.draw_is_revealed(w.draw_id)) t
            where x is not null));
end $$;

-- 這台在伺服器上收到哪裡了、這場活動還有幾筆對帳沒決定。
create function app.control_sync_state(p_event uuid, p_user uuid, p_device text) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_seq integer; v_hash text;
begin
  perform app.live_org(p_event, p_user);
  -- 從第 1 筆起連續收到、每筆都對得上雜湊也接得上的最後一筆（中間缺了、壞了的之後都不算已經收到）
  select t.seq, t.hash into v_seq, v_hash from (
    select c.seq, c.hash, row_number() over (order by c.seq) as n, bool_and(c.hash_ok and c.linked) over (order by c.seq) as clean
    from public.control_records c where c.event_id = p_event and c.device = p_device) t
  where t.seq = t.n and t.clean order by t.seq desc limit 1;
  return jsonb_build_object('seq', coalesce(v_seq, 0), 'hash', v_hash,
    'open', (select count(*) from public.reconcile_items i where i.event_id = p_event and i.status = 'open'));
end $$;

-- 一場離線舞台問答的每一步（照序號）：API 用同一套規則重算分數。
create function app.control_team_rows(p_event uuid, p_user uuid, p_game uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform app.live_org(p_event, p_user);
  return (select coalesce(jsonb_agg(jsonb_build_object('kind', c.kind, 'epoch', c.epoch, 'data', c.data) order by c.device, c.seq), '[]'::jsonb)
          from public.control_records c
          where c.event_id = p_event and c.kind in ('team_start', 'team') and c.result = 'ok' and (c.data->>'game')::uuid = p_game);
end $$;

create function app.control_team_apply(p_event uuid, p_user uuid, p_game uuid, p_state jsonb, p_complete boolean, p_applied integer) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.live_org(p_event, p_user); v_device text; v_seq integer;
begin
  if jsonb_typeof(p_state) is distinct from 'object' or p_applied is null or p_applied < 1 then raise exception 'fafa:bad_option'; end if;
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_event::text, 0));
  -- 只往前更新：同時有兩次重算時，讀到比較少紀錄的那一次不會蓋掉比較完整的
  update public.quiz_games g set team_state = p_state, offline_applied = p_applied
    where g.id = p_game and g.event_id = p_event and g.source = 'offline' and g.mode = 'stage' and coalesce(g.offline_applied, 0) <= p_applied;
  if not found and not exists (select 1 from public.quiz_games g where g.id = p_game and g.event_id = p_event and g.source = 'offline' and g.mode = 'stage') then
    raise exception 'fafa:quiz_not_found';
  end if;
  -- 有幾步接不上（重算時略過了）：分數只算到接得上的，列進對帳
  if not p_complete then
    select c.device, c.seq into v_device, v_seq from public.control_records c
      where c.event_id = p_event and c.kind = 'team_start' and (c.data->>'game')::uuid = p_game order by c.seq limit 1;
    perform app.reconcile_add(v_org, p_event, 'chain_gap', 'team:' || p_game::text, null, null, null, null, v_device, v_seq,
      jsonb_build_object('reason', 'team', 'kind', 'team'));
  end if;
end $$;

-- 後台：對帳清單。姓名從得獎紀錄與名單帶出來（不另外存）。
create function app.reconcile_list(p_event uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.authorized_org();
begin
  if v_org is null or not exists (select 1 from public.events e where e.id = p_event and e.org_id = v_org) then raise exception 'fafa:event_not_found'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object(
      'id', i.id, 'kind', i.kind, 'status', i.status, 'at', i.created_at, 'decidedAt', i.decided_at, 'detail', i.detail, 'seq', i.seq,
      'winner', (select jsonb_build_object('name', w.name, 'employeeNo', w.employee_no, 'department', w.department,
                    'prize', (select p.name from public.prizes p where p.id = w.prize_id),
                    'voided', app.winner_voided(w.id), 'claimed', (app.winner_claim(w.id)).id is not null)
                 from public.winners w where w.id = i.winner_id),
      'draw', (select jsonb_build_object('prize', (select p.name from public.prizes p where p.id = d.prize_id), 'round', d.round, 'count', d.count,
                    'at', d.started_at, 'cancelled', app.draw_cancelled(d.id),
                    'valid', (select count(*) from public.winners w where w.draw_id = d.id and not app.winner_voided(w.id)))
               from public.draws d where d.id = i.draw_id),
      -- 作廢時真的會作廢幾位（已揭曉、還沒作廢的）、其中幾位已經領獎（有人已領獎就不能作廢，要先取消領取）
      'affected', (select count(*) from unnest(app.reconcile_targets(i)) t(x) join public.winners w on w.id = t.x
                   where app.draw_is_revealed(w.draw_id) and not app.winner_voided(w.id)),
      'claimed', (select count(*) from unnest(app.reconcile_targets(i)) t(x) join public.winners w on w.id = t.x
                  where app.draw_is_revealed(w.draw_id) and not app.winner_voided(w.id) and (app.winner_claim(w.id)).id is not null),
      'device', i.device,
      'cancels', case when i.kind = 'walkin_dup' then i.other_attendee_id end,
      'people', (select coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name, 'category', a.category, 'table', a.table_label,
                    'here', exists (select 1 from app.event_checkins(p_event) c where c.attendee_id = a.id)) order by a.id = i.other_attendee_id, a.id), '[]'::jsonb)
                 from public.attendees a where i.kind = 'walkin_dup' and a.id in (i.attendee_id, i.other_attendee_id))
    ) order by (i.status = 'open') desc, i.created_at, i.id), '[]'::jsonb)
    from public.reconcile_items i where i.event_id = p_event);
end $$;

create function app.reconcile_open(p_event uuid) returns integer
language sql stable security definer set search_path = public, pg_temp as $$
  select count(*)::integer from public.reconcile_items i where i.event_id = p_event and i.status = 'open'
$$;

-- 主辦決定一筆對帳：保留（什麼都不動，只記下決定），或作廢。
--   得獎相關（已移出名單、重複中獎、名額超出）：作廢那一位得獎者（名額空出來，可以重抽）。
--   主控被接手後的抽獎：作廢那一輪所有還有效的得獎者。
--   紀錄不連續：作廢那一台從那一筆之後離線抽出、還有效的得獎者。
--   重複的現場新增：比較晚新增的那一位取消報到（名單上的資料留著）。
-- 已經領獎的不能作廢：要先取消領取。
-- 這一筆對帳作廢時會動到哪些得獎者（作廢與清單上的「影響幾位」用同一個算法）
create function app.reconcile_targets(it public.reconcile_items) returns uuid[]
language sql stable security definer set search_path = public, pg_temp as $$
  select case
    when it.kind in ('removed_winner', 'double_win', 'over_quota') then array[it.winner_id]
    when it.kind = 'stale_epoch' then (select coalesce(array_agg(w.id order by w.position), '{}') from public.winners w where w.draw_id = it.draw_id and w.event_id = it.event_id)
    -- 那一台從這一筆起（含這一筆）離線抽出的
    when it.kind = 'chain_gap' and it.device is not null and it.seq is not null then (
      select coalesce(array_agg(w.id order by c.seq, w.position), '{}')
      from public.control_records c
      join public.draws d on d.id = (c.data->>'draw')::uuid and d.event_id = it.event_id and d.source = 'offline' and d.device = it.device
      join public.winners w on w.draw_id = d.id
      where c.event_id = it.event_id and c.device = it.device and c.seq >= it.seq and c.kind = 'draw' and c.result = 'ok')
    else '{}'::uuid[] end
$$;

create function app.reconcile_decide(p_event uuid, p_item uuid, p_keep boolean) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v_user uuid := app.current_user_id();
  v_epoch integer;
  v_status text;
  it public.reconcile_items;
  v_ids uuid[] := '{}';
  v_who uuid[] := '{}';
  v_done integer := 0;
  x uuid;
begin
  if v_org is null or p_keep is null then raise exception 'fafa:bad_option'; end if;
  select e.control_epoch, e.status into v_epoch, v_status from public.events e where e.id = p_event and e.org_id = v_org for share;
  if not found then raise exception 'fafa:event_not_found'; end if;
  if v_status = 'readonly' then raise exception 'fafa:event_closed'; end if;
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_event::text, 0));
  select * into it from public.reconcile_items i where i.id = p_item and i.event_id = p_event for update;
  if not found then raise exception 'fafa:reconcile_not_found'; end if;
  if it.status <> 'open' then
    if (it.status = 'kept') = p_keep then return jsonb_build_object('status', it.status, 'who', '[]'::jsonb); end if;
    raise exception 'fafa:reconcile_decided';
  end if;

  if not p_keep then
    v_ids := app.reconcile_targets(it);
    if it.kind = 'walkin_dup' then
      if exists (select 1 from app.event_checkins(p_event) c where c.attendee_id = it.other_attendee_id) then
        insert into public.checkin_events (id, org_id, event_id, attendee_id, kind, method, source, actor_user_id, occurred_at)
          values (gen_random_uuid(), v_org, p_event, it.other_attendee_id, 'cancel', 'search', 'online', v_user, now());
        v_who := array[it.other_attendee_id];
      end if;
    end if;
    foreach x in array v_ids loop
      if exists (select 1 from public.winners w where w.id = x and app.draw_is_revealed(w.draw_id)) and not app.winner_voided(x) then
        if (app.winner_claim(x)).id is not null then raise exception 'fafa:winner_claimed'; end if;
        insert into public.winner_actions (winner_id, org_id, event_id, action, reason, return_to_pool, actor_user_id, control_epoch)
          values (x, v_org, p_event, 'void', case when it.kind = 'removed_winner' then 'ineligible' else 'mistake' end, false, v_user, v_epoch);
        v_done := v_done + 1;
        v_who := v_who || (select w.attendee_id from public.winners w where w.id = x);
      end if;
    end loop;
  end if;

  update public.reconcile_items i set status = case when p_keep then 'kept' else 'voided' end, decided_by = v_user, decided_at = now() where i.id = p_item;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, v_user, 'reconcile.decide', jsonb_build_object('item', p_item, 'kind', it.kind, 'keep', p_keep, 'voided', v_done,
                                   'checkinCancelled', coalesce(array_length(v_who, 1), 0) > 0 and it.kind = 'walkin_dup'));
  return jsonb_build_object('status', case when p_keep then 'kept' else 'voided' end, 'who', to_jsonb(v_who),
    'checkin', it.kind = 'walkin_dup' and not p_keep);
end $$;

-- 匯入控台備份檔時驗證檢查碼用的金鑰：只給 API 用（不回傳給瀏覽器），要是這場活動的成員。
create function app.control_file_key(p_event uuid, p_user uuid) returns text
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform app.live_org(p_event, p_user);
  return app.control_key(p_event);
end $$;
revoke all on function app.control_file_key(uuid, uuid) from public;
grant execute on function app.control_file_key(uuid, uuid) to fafa_app;

-- 報到站補傳之後也重掃一次（可能重複的現場新增是在這時候出現的）
create function app.reconcile_rescan(p_event uuid) returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  -- 和入帳、抽獎同一把鎖：兩次重掃不會同時跑
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_event::text, 0));
  perform app.reconcile_scan(p_event);
  return app.reconcile_open(p_event);
end $$;

revoke all on function app.reconcile_add(uuid, uuid, text, text, uuid, uuid, uuid, uuid, text, integer, jsonb) from public;
revoke all on function app.control_apply(uuid, uuid, uuid, text, text, integer, timestamptz, jsonb, boolean) from public;
revoke all on function app.reconcile_scan(uuid) from public;
revoke all on function app.control_ingest(uuid, uuid, text, jsonb) from public;
revoke all on function app.control_sync_state(uuid, uuid, text) from public;
revoke all on function app.control_team_rows(uuid, uuid, uuid) from public;
revoke all on function app.control_team_apply(uuid, uuid, uuid, jsonb, boolean, integer) from public;
revoke all on function app.reconcile_list(uuid) from public;
revoke all on function app.reconcile_open(uuid) from public;
revoke all on function app.reconcile_decide(uuid, uuid, boolean) from public;
revoke all on function app.reconcile_rescan(uuid) from public;
revoke all on function app.reconcile_targets(public.reconcile_items) from public;
revoke all on function app.control_own_winner(uuid, text) from public;
revoke all on function app.control_key(uuid) from public;
revoke all on function app.control_device_tag(uuid, text) from public;
revoke all on function app.control_pack_extra(uuid, uuid, text) from public;
grant execute on function app.control_pack_extra(uuid, uuid, text) to fafa_app;
grant execute on function app.control_ingest(uuid, uuid, text, jsonb) to fafa_app;
grant execute on function app.control_sync_state(uuid, uuid, text) to fafa_app;
grant execute on function app.control_team_rows(uuid, uuid, uuid) to fafa_app;
grant execute on function app.control_team_apply(uuid, uuid, uuid, jsonb, boolean, integer) to fafa_app;
grant execute on function app.reconcile_list(uuid) to fafa_app;
grant execute on function app.reconcile_open(uuid) to fafa_app;
grant execute on function app.reconcile_decide(uuid, uuid, boolean) to fafa_app;
grant execute on function app.reconcile_rescan(uuid) to fafa_app;
