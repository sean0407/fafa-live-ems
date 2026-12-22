-- T15 離線報到站、同步碼與同步檔（AC-OFF-03、AC-OFF-04）
--
-- 報到站可以把最小的名單下載到裝置上（參加者編號、短編號、員工編號、姓名、部門、桌次、葷素、個人碼簽章的雜湊），
-- 沒有網路時在裝置上報到，紀錄先存在裝置、回線後補傳。補傳的每一筆帶著裝置自己產生的編號：重傳不會變兩筆；
-- 時間用裝置當時記的（夾在「活動建立之後、現在之前」），所以同一個人以最早的一筆為準。
--
-- 回滾（還沒有正式資料時）：
--   drop function app.station_sync(text, text, jsonb), app.station_here(text), app.station_pack(text),
--     app.station_here_json(uuid), app.live_sync_key(uuid, uuid, text), app.sync_key(uuid);
--   drop table public.offline_records; delete from public.data_registry where table_name = 'offline_records';
--   再把 app.station_auth 還原成 20261215000008 的版本（過期與停用都回 fafa:station_revoked）。

-- 憑證過期和連結被停用分開回報：
-- 停用是主辦的決定，裝置上的名單要馬上清掉；過期只是要重新輸入 PIN，裝置上還沒上傳的報到紀錄不能跟著不見。
create or replace function app.station_auth(p_token text) returns public.stations
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare s public.stations;
begin
  if p_token is null or length(p_token) > 64 then raise exception 'fafa:station_revoked'; end if;
  select st.* into s from public.stations st join public.staff_links l on l.id = st.link_id
    where st.token_hash = digest(p_token, 'sha256') and l.revoked_at is null;
  if not found then raise exception 'fafa:station_revoked'; end if;
  if s.expires_at <= now() then raise exception 'fafa:station_expired'; end if;
  update public.stations set last_seen_at = now() where id = s.id and last_seen_at < now() - interval '1 minute';
  perform app.auto_open_checkin(s.event_id);
  return s;
end $$;

-- 同步金鑰：同步碼與同步檔的簽章用。從活動金鑰算出來，不另外存；只發給登入的報到站與主控的控台。
create function app.sync_key(p_event uuid) returns text
language sql stable security definer set search_path = public, extensions, pg_temp as $$
  select translate(encode(hmac(convert_to('fafa-sync-code', 'UTF8'), s.secret, 'sha256'), 'base64'), '+/=', '-_')
  from public.event_secrets s where s.event_id = p_event
$$;

-- 主控的控台拿同步金鑰（和離線資料包一起下載）。不是主控就拿不到。
create function app.live_sync_key(p_event uuid, p_user uuid, p_device text) returns text
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform app.live_holder(p_event, p_user, p_device, true);
  return app.sync_key(p_event);
end $$;

-- 裝置補傳上來的離線紀錄：每台裝置一串，照序號排，每筆帶前一筆與自己的雜湊。
-- 報到本身寫進 checkin_events；這裡留的是「這串紀錄連不連續」要用的東西（T17 的對帳畫面會用）。
create table public.offline_records (
  event_id uuid not null,
  org_id uuid not null references public.orgs(id) on delete cascade,
  device text not null check (device ~ '^[0-9a-f]{16}$'),
  seq integer not null check (seq >= 1),
  id uuid not null,
  kind text not null check (kind in ('checkin', 'cancel', 'walk_in')),
  prev text not null check (prev ~ '^[0-9a-f]{64}$'),
  hash text not null check (hash ~ '^[0-9a-f]{64}$'),
  hash_ok boolean not null,            -- API 重算過：內容和它自己的雜湊對得上
  result text not null,                -- 伺服器怎麼處理這一筆（ok、dup、not_found、conflict、roster_limit、bad_row）
  occurred_at timestamptz not null,    -- 裝置回報的時間（原樣，沒有夾過）
  since_sync integer,                  -- 當時距離上次和伺服器對時幾秒（-1：沒對過）
  station_id uuid,
  received_at timestamptz not null default now(),
  primary key (event_id, device, seq),
  foreign key (event_id, org_id) references public.events(id, org_id) on delete cascade
);
create index offline_records_id_idx on public.offline_records(id);
create index offline_records_station_idx on public.offline_records(event_id, station_id);
insert into public.data_registry (table_name, has_personal_data, retention) values
  ('offline_records', false, '活動日後 90 天');
alter table public.offline_records enable row level security;

-- 目前有效的報到：[短編號, 報到時間（epoch 秒）]。
create function app.station_here_json(p_event uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_build_array(a.short_id, floor(extract(epoch from c.occurred_at))::bigint) order by a.short_id), '[]'::jsonb)
  from app.event_checkins(p_event) c join public.attendees a on a.id = c.attendee_id
$$;

-- 報到站下載名單（存到裝置上，沒有網路時用）。只給必要的欄位；個人碼不給，只給簽章的雜湊（掃到 QR 時比對用）。
-- 還沒開放報到也能先下載（活動前一天準備）；活動結束或活動日過了就不給。
-- 每台登記的裝置第一次下載記一筆操作紀錄（名單到了哪一台裝置上）。
create function app.station_pack(p_token text) returns jsonb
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
                                'status', e.status, 'opensAt', e.checkin_opens_at, 'rosterVersion', e.roster_version, 'codeFloor', e.code_floor),
    'station', jsonb_build_object('id', s.id, 'label', app.station_label(s.id)),
    'look', app.look_json(e.id),
    'syncKey', app.sync_key(e.id),
    'roster', coalesce((select jsonb_agg(jsonb_build_object(
        'i', a.id, 's', a.short_id, 'n', a.name, 'e', a.employee_no, 'd', a.department, 't', a.table_label, 'f', a.diet,
        'h', translate(substr(encode(digest(e.id::text || ':' || a.short_id::text || ':' || app.personal_sig(k.secret, a.short_id, a.code_version), 'sha256'), 'base64'), 1, 22), '+/', '-_'))
        order by a.short_id)
      from public.attendees a join public.event_secrets k on k.event_id = a.event_id where a.event_id = e.id), '[]'::jsonb),
    'here', app.station_here_json(e.id))
  into v;
  if not exists (select 1 from public.audit_log l where l.event_id = e.id and l.action = 'station.pack' and l.detail->>'station' = s.id::text) then
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (e.org_id, e.id, null, 'station.pack',
              jsonb_build_object('station', s.id, 'link', s.link_id, 'people', jsonb_array_length(v->'roster')));
  end if;
  return v;
end $$;

-- 報到站定期問：誰已報到、名單與個人碼有沒有換過（換過就要重新下載名單）。now 給裝置對時用。
create function app.station_here(p_token text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  s public.stations := app.station_auth(p_token);
  v jsonb;
begin
  select jsonb_build_object('status', e.status, 'opensAt', e.checkin_opens_at, 'rosterVersion', e.roster_version, 'codeFloor', e.code_floor,
                            'now', now(), 'counts', app.checkin_counts(e.id), 'here', app.station_here_json(e.id))
  into v from public.events e where e.id = s.event_id;
  return v;
end $$;

-- 補傳離線紀錄。p_records 是 API 檢查過形狀的陣列（一次最多 200 筆），照裝置的序號排。
-- 每一筆：{seq, id, kind, s?|w?, method, at, since, prev, hash, hashOk, walkIn?}
--   checkin／cancel：s 是短編號；w 是「這台先前現場新增的那一筆」的編號（那個人當時還沒有短編號）。
--   walk_in：新增來賓並報到。
-- 回傳每一筆的處理結果：ok（寫入了）、dup（這個編號先前就收過，包含線上已經成功的那一次）、
--   not_found（名單上已經沒有這個人）、conflict（這個編號已經用在別的事上）、roster_limit（名額滿了，沒有新增）、
--   bad_row（內容不能用：API 標了 skip，或資料庫不收）。現場新增寫入後另外回報伺服器給的短編號 s。
-- 同一台裝置的同一個序號只收一次：同一筆重送回報當時的結果；不同的一筆回 conflict 並留操作紀錄。
-- 不重新判定「是不是已經報到過」：離線的報到照當時的時間寫入，有效報到一樣是「最後一次取消之後最早的一筆」。
create function app.station_sync(p_token text, p_device text, p_records jsonb) returns jsonb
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
begin
  if p_device is null or p_device !~ '^[0-9a-f]{16}$' or p_records is null or jsonb_typeof(p_records) <> 'array'
     or jsonb_array_length(p_records) > 200 then
    raise exception 'fafa:bad_sync';
  end if;
  -- 鎖的順序和其他報到動作一樣：活動 → 參加者。有現場新增就排隊（一次一批），沒有就和其他報到同時進行
  v_exclusive := exists (select 1 from jsonb_array_elements(p_records) x where x->>'kind' = 'walk_in');
  if v_exclusive then
    select e.status, e.created_at, e.walk_in_lottery into v_status, v_floor, v_lottery from public.events e where e.id = s.event_id for update;
  else
    select e.status, e.created_at, e.walk_in_lottery into v_status, v_floor, v_lottery from public.events e where e.id = s.event_id for share;
  end if;
  -- 活動結束之後還是收：沒有網路時記的報到不能因為回線比較晚就傳不上來。只有還沒開放、已經封存的不收
  if v_status = 'draft' then raise exception 'fafa:checkin_not_open'; end if;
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
    'state', (select jsonb_build_object('status', e.status, 'opensAt', e.checkin_opens_at, 'rosterVersion', e.roster_version, 'codeFloor', e.code_floor,
                                        'now', now(), 'counts', app.checkin_counts(e.id), 'here', app.station_here_json(e.id))
              from public.events e where e.id = s.event_id));
end $$;

revoke all on function
  app.sync_key(uuid), app.live_sync_key(uuid, uuid, text), app.station_here_json(uuid),
  app.station_pack(text), app.station_here(text), app.station_sync(text, text, jsonb)
  from public, anon, authenticated;
grant execute on function
  app.live_sync_key(uuid, uuid, text), app.station_pack(text), app.station_here(text), app.station_sync(text, text, jsonb)
  to fafa_app;
