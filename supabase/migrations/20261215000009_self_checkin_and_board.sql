-- T07 自助報到、桌次與座位圖、報到看板、歡迎牆（AC-CHK-04、06）
--
-- 回滾（都還沒有正式資料時）：刪掉這裡新增的函式與表 self_checkin_failures，
-- 拿掉 events 的 self_checkin、welcome_names，event_assets 的 kind 與大小限制改回 20261215000007 的版本
-- （先刪掉 kind = 'seatmap' 的列），
-- 再把 app.attendee_session、app.set_event_asset、app.delete_event_asset 還原成 20261215000007 的版本，
-- app.copy_event、app.checkin_summary、app.station_attendee_json 還原成 20261215000008 的版本。

alter table public.events
  add column self_checkin text not null default 'static' check (self_checkin in ('off', 'static', 'dynamic')),
  add column welcome_names text not null default 'masked' check (welcome_names in ('off', 'masked', 'full'));

-- 座位圖：和 logo、背景圖放同一張表，用同一個公開端點讀（知道活動編號才讀得到）。
alter table public.event_assets drop constraint event_assets_kind_check;
alter table public.event_assets add constraint event_assets_kind_check check (kind in ('logo', 'bg', 'bg_small', 'seatmap'));
alter table public.event_assets drop constraint event_assets_size;
alter table public.event_assets add constraint event_assets_size check (
  octet_length(bytes) between 1 and (case kind when 'logo' then 102400 when 'bg' then 614400 when 'seatmap' then 614400 else 61440 end)
);

-- 自助報到的失敗次數：依「被查的員工編號」與「這支手機」各自計算（AC-CHK-04），不看網路位址。
-- 只存雜湊；成功就清掉。放超過 10 分鐘的不再算「連續」，暫停也早就過了：每次有人打開活動連結或報到時順手清掉（所有活動一起清）。
-- 一場活動最多留 20,000 筆：滿了就先暫停這場的「員工編號＋姓名」報到（個人 QR 與報到站不受影響），等舊的清掉。
create table public.self_checkin_failures (
  event_id uuid not null,
  org_id uuid not null references public.orgs(id) on delete cascade,
  kind text not null check (kind in ('emp', 'device')),
  key_hash bytea not null,
  failures integer not null default 0,
  locked_until timestamptz,
  updated_at timestamptz not null default now(),
  primary key (event_id, kind, key_hash),
  foreign key (event_id, org_id) references public.events(id, org_id) on delete cascade
);
create index self_checkin_failures_age_idx on public.self_checkin_failures(updated_at);
alter table public.self_checkin_failures enable row level security;
revoke all on public.self_checkin_failures from anon, authenticated, fafa_app;
insert into public.data_registry (table_name, has_personal_data, retention) values
  ('self_checkin_failures', false, '成功報到或 10 分鐘沒有再失敗就清除；與活動同時刪除');

-- 座位圖 ---------------------------------------------------------------------
create or replace function app.set_event_asset(p_event uuid, p_kind text, p_type text, p_bytes bytea) returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.lock_open_event(p_event);
  v_hash text := substr(encode(sha256(p_bytes), 'hex'), 1, 16);
begin
  if p_kind not in ('logo', 'seatmap') then raise exception 'fafa:bad_asset'; end if; -- 背景圖走 set_event_background
  insert into public.event_assets (event_id, org_id, kind, content_type, bytes, hash)
    values (p_event, v_org, p_kind, p_type, p_bytes, v_hash)
  on conflict (event_id, kind) do update
    set content_type = excluded.content_type, bytes = excluded.bytes, hash = excluded.hash, updated_at = now();
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.branding', jsonb_build_object('item', p_kind));
  return v_hash;
end $$;

create or replace function app.delete_event_asset(p_event uuid, p_kind text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.lock_open_event(p_event);
begin
  if p_kind not in ('logo', 'bg', 'seatmap') then raise exception 'fafa:bad_asset'; end if;
  delete from public.event_assets where event_id = p_event and (kind = p_kind or (p_kind = 'bg' and kind = 'bg_small'));
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.branding', jsonb_build_object('item', p_kind, 'removed', true));
end $$;

-- 複製活動：帶走自助報到與歡迎牆的設定；座位圖跟著場地走，不複製。
create or replace function app.copy_event(p_event uuid, p_code text, p_name text, p_date date) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v_id uuid;
begin
  insert into public.events (org_id, code, name, event_date, settings, primary_color, walk_in_lottery, self_checkin, welcome_names, copied_from)
  select e.org_id, p_code, p_name, p_date, e.settings, e.primary_color, e.walk_in_lottery, e.self_checkin, e.welcome_names, e.id
    from public.events e where e.id = p_event and e.org_id = v_org
  returning id into v_id;
  if v_id is null then raise exception 'fafa:event_not_found'; end if;
  insert into public.event_assets (event_id, org_id, kind, content_type, bytes, hash)
    select v_id, a.org_id, a.kind, a.content_type, a.bytes, a.hash
    from public.event_assets a where a.event_id = p_event and a.org_id = v_org and a.kind <> 'seatmap';
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, v_id, app.current_user_id(), 'event.copy', jsonb_build_object('from_event', p_event));
  return v_id;
end $$;

-- 報到站回傳的參加者資料多帶活動編號：API 要用它通知這場活動的房間更新人數。
create or replace function app.station_attendee_json(a public.attendees) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object('id', a.id, 'eventId', a.event_id, 'name', a.name, 'employeeNo', a.employee_no, 'department', a.department,
                            'table', a.table_label, 'diet', a.diet, 'note', a.note, 'category', a.category, 'source', a.source)
$$;

-- 設定 -----------------------------------------------------------------------
-- 自助報到（關閉／固定 QR／動態 QR）與歡迎牆要不要顯示剛報到的人（不顯示／遮名／全名）。活動進行中也能改。
create function app.set_live_options(p_event uuid, p_self text, p_welcome text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v_status text;
begin
  select status into v_status from public.events where id = p_event and org_id = v_org for update;
  if not found then raise exception 'fafa:event_not_found'; end if;
  if v_status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  if p_self not in ('off', 'static', 'dynamic') or p_welcome not in ('off', 'masked', 'full') then
    raise exception 'fafa:bad_option';
  end if;
  update public.events set self_checkin = p_self, welcome_names = p_welcome where id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.live_options',
            jsonb_build_object('self_checkin', p_self, 'welcome_names', p_welcome));
end $$;

-- 後台的報到面板：多了活動代碼、自助報到與歡迎牆的設定。
create or replace function app.checkin_summary(p_event uuid) returns jsonb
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
    'code', e.code, 'selfCheckin', e.self_checkin, 'welcomeNames', e.welcome_names,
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

-- 參加者換身分：多回傳「報到了沒」、自助報到的設定與活動狀態。
drop function app.attendee_session(text, integer, text);
create function app.attendee_session(p_event_code text, p_short_id integer, p_sig text)
returns table (event_id uuid, event_name text, attendee_id uuid, attendee_name text, table_label text, roster_size integer,
               shard_count integer, look jsonb, checked_in boolean, self_checkin text, status text)
language sql security definer set search_path = public, extensions, pg_temp as $$
  -- 定時開放的時間到了：掃過座位卡的手機來換身分時也會把報到打開
  select app.auto_open_checkin(e.id) from public.events e
    where e.code = p_event_code and e.status = 'draft' and e.checkin_opens_at <= now();
  select e.id, e.name, a.id, a.name, a.table_label,
         (select count(*)::integer from public.attendees x where x.event_id = e.id),
         e.shard_count,
         app.look_json(e.id),
         (app.attendee_checkin(a.id)).id is not null,
         e.self_checkin,
         e.status
  from public.events e
  join public.event_secrets s on s.event_id = e.id
  join public.attendees a on a.event_id = e.id and a.short_id = p_short_id
  where e.code = p_event_code
    and digest(p_sig, 'sha256') = digest(app.personal_sig(s.secret, a.short_id, a.code_version), 'sha256')
$$;

-- 自助報到 -------------------------------------------------------------------
-- 還沒有身分的手機打開活動連結時先問：這場活動叫什麼、能不能自助報到。
create function app.self_failures_sweep() returns void
language sql security definer set search_path = public, pg_temp as $$
  delete from public.self_checkin_failures
    where updated_at < now() - interval '10 minutes' and (locked_until is null or locked_until < now())
$$;

create function app.self_gate(p_code text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_id uuid;
begin
  select id into v_id from public.events where code = p_code;
  if not found then return null; end if;
  perform app.auto_open_checkin(v_id);
  perform app.self_failures_sweep();
  return (select jsonb_build_object('eventId', e.id, 'name', e.name, 'mode', e.self_checkin, 'status', e.status, 'look', app.look_json(e.id))
          from public.events e where e.id = v_id);
end $$;

-- 自助報到共用的前半段：找到活動、確認已開放並鎖住（和報到站同一個順序：活動 → 參加者）、確認自助報到開著。
-- 回傳 null 表示可以繼續；否則是要直接回給手機的結果。
create function app.self_checkin_gate(p_code text, p_pass_ok boolean, out e public.events, out stop jsonb)
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  select * into e from public.events where code = p_code;
  if not found then stop := jsonb_build_object('status', 'bad_event'); return; end if;
  perform app.auto_open_checkin(e.id);
  perform app.station_require_open(e.id, 'share');
  select * into e from public.events where id = e.id;
  if e.self_checkin = 'off' then stop := jsonb_build_object('status', 'off'); return; end if;
  if e.self_checkin = 'dynamic' and not coalesce(p_pass_ok, false) then stop := jsonb_build_object('status', 'need_qr'); return; end if;
end $$;

-- 報到寫入（T06 的同一個函式）多一個參數：自助報到不需要整場人數，不必每次都算（歡迎牆的人數由房間合併查詢）。
drop function app.checkin_record(uuid, uuid, uuid, text, uuid);
create function app.checkin_record(p_event uuid, p_attendee uuid, p_id uuid, p_method text, p_station uuid, p_counts boolean default true) returns jsonb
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
  if not p_counts then return jsonb_build_object('result', v_result); end if;
  return jsonb_build_object('result', v_result, 'at', v_at, 'station', app.station_label(v_station),
                            'attendee', app.station_attendee_json(a), 'counts', app.checkin_counts(p_event));
end $$;

-- 自助報到寫入後回給手機的內容：只有自己的姓名與桌次，加上個人碼（這支手機之後用它換身分）。
create function app.self_checkin_done(p_event public.events, p_attendee uuid, p_id uuid) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  r jsonb := app.checkin_record(p_event.id, p_attendee, p_id, 'self', null, false);
  a public.attendees;
begin
  select * into a from public.attendees where id = p_attendee;
  return jsonb_build_object(
    'status', 'ok', 'result', r->>'result', 'eventId', p_event.id, 'attendeeId', a.id,
    'name', a.name, 'table', a.table_label, 'code', app.personal_code(p_event.id, a.short_id, a.code_version));
end $$;

-- 用員工編號＋姓名報到。比對時忽略全形半形、大小寫與空白。
-- 失敗也要記次數，所以用回傳的 status 表示結果，不丟例外（丟了次數就跟著交易一起取消）：
-- ok、mismatch（資料不符；不透露員工編號存不存在）、locked（連續 5 次失敗，暫停 1 分鐘）、
-- off（主辦關閉了自助報到）、need_qr（動態 QR：要先掃大螢幕上的 QR）、bad_event。
-- 「活動還沒開放報到」「活動已結束」照舊用規則錯誤回報（那時還沒有記任何次數）。
create function app.self_checkin(p_code text, p_emp text, p_name text, p_device text, p_id uuid, p_pass_ok boolean) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  e public.events;
  g record;
  v_emp text := app.norm_employee_no(left(coalesce(p_emp, ''), 60));
  v_name text := app.norm_key(left(coalesce(p_name, ''), 120));
  v_keys bytea[];
  v_kinds text[] := array['device', 'emp'];
  v_locks bigint[];
  v_until timestamptz;
  v_attendee uuid;
  v_fail public.self_checkin_failures;
  v_n integer;
  v_worst integer := 0;
  i integer;
begin
  if p_id is null then raise exception 'fafa:bad_checkin_id'; end if;
  if p_device is null or p_device !~ '^[A-Za-z0-9_-]{16,64}$' then return jsonb_build_object('status', 'mismatch', 'left', 0); end if;
  select * into g from app.self_checkin_gate(p_code, p_pass_ok);
  if g.stop is not null then return g.stop; end if;
  e := g.e;

  v_keys := array[digest('device:' || p_device, 'sha256'), digest('emp:' || coalesce(v_emp, ''), 'sha256')];
  -- 同一支手機、同一個員工編號的嘗試一次只處理一個：同時送很多個也不能多猜。兩把鎖照數字大小拿，不會互相卡死。
  select array_agg(k order by k) into v_locks
    from unnest(array[hashtextextended(e.id::text || ':d:' || p_device, 0),
                      hashtextextended(e.id::text || ':e:' || coalesce(v_emp, ''), 0)]) as t(k);
  perform pg_advisory_xact_lock(v_locks[1]);
  perform pg_advisory_xact_lock(v_locks[2]);

  -- 有人灌了大量假的嘗試：在比對之前就擋下（比對之後才擋的話，等於可以不限次數地猜）
  perform app.self_failures_sweep();
  if (select count(*) from (select 1 from public.self_checkin_failures f where f.event_id = e.id limit 20000) x) >= 20000 then
    return jsonb_build_object('status', 'locked', 'retryAfter', 60);
  end if;

  select max(f.locked_until) into v_until from public.self_checkin_failures f
    where f.event_id = e.id and f.locked_until > now()
      and ((f.kind = 'device' and f.key_hash = v_keys[1]) or (f.kind = 'emp' and f.key_hash = v_keys[2]));
  if v_until is not null then
    return jsonb_build_object('status', 'locked', 'retryAfter', greatest(1, ceil(extract(epoch from v_until - now()))::integer));
  end if;

  if v_emp is not null and v_name <> '' then
    select a.id into v_attendee from public.attendees a
      where a.event_id = e.id and a.employee_no = v_emp and app.norm_key(a.name) = v_name
      for update of a;
  end if;

  if v_attendee is null then
    for i in 1..2 loop
      select * into v_fail from public.self_checkin_failures where event_id = e.id and kind = v_kinds[i] and key_hash = v_keys[i];
      -- 暫停過了就重新算；放超過 10 分鐘的也不算「連續」
      v_n := case when not found or v_fail.locked_until is not null or v_fail.updated_at < now() - interval '10 minutes'
                  then 1 else v_fail.failures + 1 end;
      insert into public.self_checkin_failures (event_id, org_id, kind, key_hash, failures, locked_until, updated_at)
        values (e.id, e.org_id, v_kinds[i], v_keys[i], v_n, case when v_n >= 5 then now() + interval '1 minute' end, now())
      on conflict (event_id, kind, key_hash) do update
        set failures = excluded.failures, locked_until = excluded.locked_until, updated_at = excluded.updated_at;
      v_worst := greatest(v_worst, v_n);
    end loop;
    if v_worst >= 5 then return jsonb_build_object('status', 'locked', 'retryAfter', 60); end if;
    return jsonb_build_object('status', 'mismatch', 'left', 5 - v_worst);
  end if;

  delete from public.self_checkin_failures
    where event_id = e.id and ((kind = 'device' and key_hash = v_keys[1]) or (kind = 'emp' and key_hash = v_keys[2]));
  return app.self_checkin_done(e, v_attendee, p_id);
end $$;

-- 已經有身分的手機（掃過座位卡上的個人 QR）按「我到了」。個人碼無效回 not_found。
create function app.self_checkin_code(p_code text, p_short integer, p_sig text, p_id uuid, p_pass_ok boolean) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  e public.events;
  g record;
  v_attendee uuid;
begin
  if p_id is null then raise exception 'fafa:bad_checkin_id'; end if;
  select * into g from app.self_checkin_gate(p_code, p_pass_ok);
  if g.stop is not null then return g.stop; end if;
  e := g.e;
  select a.id into v_attendee
    from public.attendees a join public.event_secrets k on k.event_id = a.event_id
    where a.event_id = e.id and a.short_id = p_short
      and digest(coalesce(p_sig, ''), 'sha256') = digest(app.personal_sig(k.secret, a.short_id, a.code_version), 'sha256')
    for update of a;
  if v_attendee is null then return jsonb_build_object('status', 'not_found'); end if;
  return app.self_checkin_done(e, v_attendee, p_id);
end $$;

-- 舞台、控台 -----------------------------------------------------------------
-- 舞台要顯示活動 QR：活動代碼、自助報到的設定與狀態。
-- p_user 是連線憑證上的使用者：被移除的成員手上還沒過期的憑證拿不到（回 null）。
create function app.live_self_qr(p_event uuid, p_user uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_user is null or not exists (select 1 from app.event_members(p_event, array[p_user])) then return null; end if;
  perform app.auto_open_checkin(p_event);
  return (select jsonb_build_object('code', e.code, 'mode', e.self_checkin, 'status', e.status) from public.events e where e.id = p_event);
end $$;

-- 歡迎牆的資料（房間物件讀）：報到人數、總人數、剛報到的幾位（主辦關閉顯示時不回傳姓名）、分片數。
-- p_who：剛有報到或取消的人；here 回報其中現在是已報到的（房間用它通知當事人的手機，不靠呼叫端說的先後順序）。
create function app.welcome_feed(p_event uuid, p_who uuid[]) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  with c as materialized (select v.attendee_id, v.occurred_at, v.seq from app.event_checkins(p_event) v)
  select jsonb_build_object(
    'n', (select count(*) from c),
    'total', (select count(*) from public.attendees a where a.event_id = e.id),
    'mode', e.welcome_names,
    'here', coalesce((select jsonb_agg(c.attendee_id) from c where c.attendee_id = any(p_who)), '[]'::jsonb),
    'recent', case when e.welcome_names = 'off' then '[]'::jsonb else coalesce((
      select jsonb_agg(left(r.name, 20) order by r.occurred_at desc, r.seq desc)
      from (select a.name, c.occurred_at, c.seq from c join public.attendees a on a.id = c.attendee_id
            order by c.occurred_at desc, c.seq desc limit 6) r), '[]'::jsonb) end)
  from public.events e where e.id = p_event
$$;

-- 控台的報到看板：全部與各部門的報到率、還沒到的人（預設列 300 位，可以只看一個部門，也可以要求列更多，最多 3,000 位）。
create function app.checkin_board(p_event uuid, p_department text, p_limit integer) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v jsonb;
begin
  perform 1 from public.events where id = p_event and org_id = v_org;
  if not found then return null; end if;
  with c as materialized (select v.attendee_id from app.event_checkins(p_event) v),
  people as materialized (
    select a.id, a.name, a.employee_no, coalesce(a.department, '') as department, a.table_label, a.short_id,
           c.attendee_id is not null as here
    from public.attendees a left join c on c.attendee_id = a.id where a.event_id = p_event
  ),
  missing as (
    select p.* from people p where not p.here and (p_department is null or p.department = p_department)
  )
  select jsonb_build_object(
    'total', (select count(*) from people),
    'checkedIn', (select count(*) from people where here),
    'departments', coalesce((
      select jsonb_agg(jsonb_build_object('name', d.department, 'total', d.total, 'checkedIn', d.here) order by d.department)
      from (select department, count(*) as total, count(*) filter (where here) as here from people group by department) d), '[]'::jsonb),
    'missingTotal', (select count(*) from missing),
    'missing', coalesce((
      select jsonb_agg(jsonb_build_object('name', m.name, 'employeeNo', m.employee_no, 'department', m.department, 'table', m.table_label)
                       order by m.department, m.short_id)
      from (select * from missing order by department, short_id limit least(greatest(coalesce(p_limit, 300), 1), 3000)) m), '[]'::jsonb))
  into v;
  return v;
end $$;

-- 權限 -----------------------------------------------------------------------
revoke all on function
  app.set_event_asset(uuid, text, text, bytea), app.delete_event_asset(uuid, text), app.copy_event(uuid, text, text, date),
  app.set_live_options(uuid, text, text), app.checkin_summary(uuid), app.attendee_session(text, integer, text),
  app.self_gate(text), app.self_checkin_gate(text, boolean), app.self_checkin_done(public.events, uuid, uuid),
  app.self_checkin(text, text, text, text, uuid, boolean), app.self_checkin_code(text, integer, text, uuid, boolean),
  app.live_self_qr(uuid, uuid), app.welcome_feed(uuid, uuid[]), app.checkin_board(uuid, text, integer), app.station_attendee_json(public.attendees),
  app.self_failures_sweep(), app.checkin_record(uuid, uuid, uuid, text, uuid, boolean)
  from public, anon, authenticated;
grant execute on function
  app.set_event_asset(uuid, text, text, bytea), app.delete_event_asset(uuid, text), app.copy_event(uuid, text, text, date),
  app.set_live_options(uuid, text, text), app.checkin_summary(uuid), app.attendee_session(text, integer, text),
  app.self_gate(text),
  app.self_checkin(text, text, text, text, uuid, boolean), app.self_checkin_code(text, integer, text, uuid, boolean),
  app.live_self_qr(uuid, uuid), app.welcome_feed(uuid, uuid[]), app.checkin_board(uuid, text, integer)
  to fafa_app;
