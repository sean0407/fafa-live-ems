-- T19：資料保存與刪除、支援模式（AC-PLT-06、AC-PLT-07、AC-PLT-08）。
--
-- * 資料分類表（data_registry）多一欄 purge：每張表的資料怎麼清。刪除排程照這一欄做，測試逐表檢查
--   （有個資的表一定要是 event、winner_snapshot、short 其中一種，新表沒登記或沒寫怎麼清，測試就不過）。
--     event            活動日後 90 天（台北時間第 91 天 00:00）連同主辦提早刪除一起清
--     winner_snapshot  得獎者的姓名、員工編號、部門，留到活動日所屬年度的隔年 3 月 31 日
--     short            自己的短期規則（邀請、自助報到失敗次數、匯入草稿）
--     with_event       跟著活動一起刪（試用活動整場刪除、彩排分身）；本身沒有個資
--     keep             長期保留（不含個資）
--     system           系統設定
-- * 試用活動建立後 30 天沒有開通就整場刪除（P19）；已回報匯款或已付款的不刪（等平台處理）。
-- * 每次刪除都寫進 deletion_log（不接活動的外鍵：活動整場刪了紀錄還在），主辦可下載自己組織的。
-- * 支援模式：主辦開啟後平台管理員在期限內（預設 24 小時，最多 72 小時）讀得到名單與中獎資料，每次讀取都記進
--   組織的操作紀錄（主辦看得到）。沒開啟時平台函式一律讀不到個資。
--
-- 回滾（都還沒有正式資料時），依序：
-- 1. 刪掉這裡新增的函式：purge_event、purge_winners、retention_run、retention_run_now、event_delete、
--    support_open、support_close、support_view、deletion_list。platform_events 換回 20261221000019 的版本。
-- 2. 刪掉 deletion_log、support_grants 兩張表與 data_registry 裡的兩列；刪 events.purged_at、events.winners_purged_at、
--    data_registry.purge 欄位；control_records、reconcile_items 的 has_personal_data 改回 false。

-- 資料分類表：怎麼清 -----------------------------------------------------------
alter table public.data_registry add column purge text;

create table public.deletion_log (
  id bigint generated always as identity primary key,
  org_id uuid references public.orgs(id) on delete cascade, -- null：整個平台的排程執行紀錄
  event_id uuid,                                            -- 不接外鍵：整場刪掉的活動也留著紀錄
  event_name text,
  kind text not null check (kind in ('event_data', 'winners', 'trial', 'host_purge', 'host_delete', 'short', 'run')),
  counts jsonb not null default '{}'::jsonb,
  actor_user_id uuid,                                       -- null：排程
  created_at timestamptz not null default now()
);
create index deletion_log_org_idx on public.deletion_log(org_id, id desc);

create table public.support_grants (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  event_id uuid not null,
  opened_by uuid not null,
  opened_at timestamptz not null default now(),
  expires_at timestamptz not null,
  closed_at timestamptz,
  closed_by uuid,
  foreign key (event_id, org_id) references public.events(id, org_id) on delete cascade
);
create index support_grants_event_idx on public.support_grants(event_id, opened_at desc);

-- 房間物件（Durable Object）的暫存要清的清單：資料庫刪除時在同一個交易寫進來，Worker 清完才標記完成；
-- 沒清完（逾時、Worker 中斷）的每小時排程再試。不接活動的外鍵：整場刪掉的活動也要清房間。
create table public.room_wipes (
  event_id uuid primary key,
  shards integer not null default 0,
  created_at timestamptz not null default now(),
  tries integer not null default 0,
  done_at timestamptz
);
create index room_wipes_pending_idx on public.room_wipes(created_at) where done_at is null;

insert into public.data_registry (table_name, has_personal_data, retention) values
  ('deletion_log', false, '長期保留（不含個資：只有種類、筆數、活動名稱）'),
  ('support_grants', false, '與活動相同'),
  ('room_wipes', false, '長期保留（只有活動編號與分片數）');

-- 對帳細節與控台離線紀錄的內容會帶姓名（現場新增、離線抽出的得獎者）：算有個資，和名單一起清
update public.data_registry set has_personal_data = true,
  retention = '活動日後 90 天清掉內容（只留雜湊與處理結果）' where table_name = 'control_records';
update public.data_registry set has_personal_data = true,
  retention = '活動日後 90 天清掉細節（只留種類與決定）' where table_name = 'reconcile_items';

update public.data_registry set purge = case
  when table_name in ('attendees', 'checkin_events', 'checkin_replays', 'quiz_answers', 'stations', 'staff_links', 'stage_pairings',
                      'import_batches', 'control_records', 'control_holders', 'reconcile_items', 'offline_records', 'self_checkin_failures') then 'event'
  when table_name = 'winners' then 'winner_snapshot'
  when table_name in ('org_invites', 'import_rows') then 'short'
  when table_name in ('event_assets', 'event_secrets', 'questions', 'quizzes', 'question_images', 'prize_images', 'support_grants') then 'with_event'
  when table_name in ('data_registry', 'platform_admins', 'price_tiers', 'room_wipes') then 'system'
  else 'keep' end;
alter table public.data_registry alter column purge set not null;
alter table public.data_registry add constraint data_registry_purge_check
  check (purge in ('event', 'winner_snapshot', 'short', 'with_event', 'keep', 'system'));
-- 有個資的表一定要說明怎麼清
alter table public.data_registry add constraint data_registry_personal_purge_check
  check (not has_personal_data or purge in ('event', 'winner_snapshot', 'short'));

alter table public.deletion_log enable row level security;
alter table public.support_grants enable row level security;
alter table public.room_wipes enable row level security;
revoke all on public.deletion_log, public.support_grants, public.room_wipes from fafa_app;
grant select on public.deletion_log, public.support_grants to fafa_app;
create policy deletion_log_org_read on public.deletion_log for select to fafa_app using (org_id = (select app.authorized_org()));
create policy support_grants_org_read on public.support_grants for select to fafa_app using (org_id = (select app.authorized_org()));

-- 這場的個資清掉了沒有（應用程式角色沒有寫入權）
alter table public.events add column purged_at timestamptz, add column winners_purged_at timestamptz;

-- 個資清掉之後不能再寫進來：和刪除用同一把活動的鎖。正在寫的（例如問答截止時寫作答）會讓刪除等它寫完再刪；
-- 刪除先拿到鎖的，寫入等刪完看到 purged_at 就擋下。這樣不會有刪完才寫進來、之後又沒人清的資料。
create function app.guard_not_purged() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare v timestamptz;
begin
  select e.purged_at into v from public.events e where e.id = new.event_id for share;
  if v is not null then raise exception 'fafa:event_closed'; end if;
  return new;
end $$;
create trigger attendees_not_purged before insert on public.attendees for each row execute function app.guard_not_purged();
create trigger checkin_events_not_purged before insert on public.checkin_events for each row execute function app.guard_not_purged();
create trigger quiz_answers_not_purged before insert on public.quiz_answers for each row execute function app.guard_not_purged();
create trigger control_records_not_purged before insert on public.control_records for each row execute function app.guard_not_purged();
create trigger offline_records_not_purged before insert on public.offline_records for each row execute function app.guard_not_purged();
create trigger reconcile_items_not_purged before insert on public.reconcile_items for each row execute function app.guard_not_purged();

-- 記下要清的房間（v 是 [{id, shards}]）
create function app.room_wipe_add(v jsonb) returns void
language sql security definer set search_path = public, pg_temp as $$
  insert into public.room_wipes (event_id, shards)
    select (x->>'id')::uuid, coalesce((x->>'shards')::integer, 0) from jsonb_array_elements(coalesce(v, '[]'::jsonb)) x
  on conflict (event_id) do update set shards = greatest(public.room_wipes.shards, excluded.shards), done_at = null, tries = 0
$$;

-- 還沒清完的房間（排程再試）；每次取出就把嘗試次數加一
create function app.room_wipes_pending(p_limit integer) returns jsonb
language sql security definer set search_path = public, pg_temp as $$
  with x as (
    update public.room_wipes w set tries = w.tries + 1
    where w.event_id in (select event_id from public.room_wipes where done_at is null order by created_at limit least(greatest(p_limit, 1), 100))
    returning w.event_id, w.shards
  )
  select coalesce(jsonb_agg(jsonb_build_object('id', event_id, 'shards', shards)), '[]'::jsonb) from x
$$;

create function app.room_wipes_done(p_ids uuid[]) returns void
language sql security definer set search_path = public, pg_temp as $$
  update public.room_wipes set done_at = now() where event_id = any(p_ids) and done_at is null
$$;

-- 整場刪掉前，把支援模式的紀錄改記在組織層級（活動的操作紀錄會跟著活動刪掉；主辦要看得到平台讀過名單）
create function app.keep_support_audit(p_event uuid, p_name text) returns void
language sql security definer set search_path = public, pg_temp as $$
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail, created_at)
    select a.org_id, null, a.actor_user_id, a.action, a.detail || jsonb_build_object('name', p_name), a.created_at
    from public.audit_log a where a.event_id = p_event and a.action like 'support.%'
$$;

-- 清掉一場活動的個資 ------------------------------------------------------------
-- 名單、報到、作答、報到站、匯入快照、控台離線紀錄的內容、對帳細節；活動轉成唯讀。
-- 彩排分身整場刪掉（裡面是名單的複本）。回傳 {counts, wipe: [{id, shards}]}：Worker 照 wipe 清房間物件的暫存。
-- 只給這個檔案裡的其他函式呼叫（不授權給應用程式角色）。
create function app.purge_event(p_event uuid, p_kind text, p_actor uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  e public.events;
  c jsonb := '{}'::jsonb;
  n integer;
  v_wipe jsonb;
begin
  select * into e from public.events where id = p_event for update;
  if e.id is null or e.rehearsal_of is not null then return null; end if;
  select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'shards', coalesce(x.shard_count, 0))), '[]'::jsonb) into v_wipe
    from public.events x where x.id = p_event or x.rehearsal_of = p_event;
  delete from public.events where rehearsal_of = p_event; get diagnostics n = row_count; c := c || jsonb_build_object('rehearsals', n);
  delete from public.checkin_events where event_id = p_event; get diagnostics n = row_count; c := c || jsonb_build_object('checkins', n);
  delete from public.checkin_replays where event_id = p_event;
  delete from public.quiz_answers where event_id = p_event; get diagnostics n = row_count; c := c || jsonb_build_object('answers', n);
  delete from public.stations where event_id = p_event;
  delete from public.staff_links where event_id = p_event;
  delete from public.stage_pairings where event_id = p_event;
  delete from public.self_checkin_failures where event_id = p_event;
  delete from public.import_batches where event_id = p_event; get diagnostics n = row_count; c := c || jsonb_build_object('imports', n);
  update public.control_records set data = '{}'::jsonb where event_id = p_event and data <> '{}'::jsonb;
  get diagnostics n = row_count; c := c || jsonb_build_object('offline_records', n);
  delete from public.control_holders where event_id = p_event;
  delete from public.offline_records where event_id = p_event;
  update public.reconcile_items set detail = '{}'::jsonb where event_id = p_event and detail <> '{}'::jsonb;
  delete from public.attendees where event_id = p_event; get diagnostics n = row_count; c := c || jsonb_build_object('attendees', n);
  -- 座位圖可能印著姓名（主視覺的 logo、背景留著）
  delete from public.event_assets where event_id = p_event and kind = 'seatmap';
  update public.events set purged_at = now(), status = 'readonly' where id = p_event;
  perform app.room_wipe_add(v_wipe);
  insert into public.deletion_log (org_id, event_id, event_name, kind, counts, actor_user_id)
    values (e.org_id, e.id, e.name, p_kind, c, p_actor);
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (e.org_id, e.id, p_actor, 'data.purge', c || jsonb_build_object('kind', p_kind));
  return jsonb_build_object('counts', c, 'wipe', v_wipe);
end $$;

-- 清掉得獎者的姓名、員工編號、部門（清冊只剩獎項、順位與身分類別；得獎者表只允許這一種修改，見 20261215000010）
create function app.purge_winners(p_event uuid, p_kind text, p_actor uuid) returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare e public.events; n integer;
begin
  select * into e from public.events where id = p_event for update;
  if e.id is null then return 0; end if;
  update public.winners set name = null, employee_no = null, department = null
    where event_id = p_event and (name is not null or employee_no is not null or department is not null);
  get diagnostics n = row_count;
  update public.events set winners_purged_at = now() where id = p_event;
  if p_kind = 'winners' then
    insert into public.deletion_log (org_id, event_id, event_name, kind, counts, actor_user_id)
      values (e.org_id, e.id, e.name, 'winners', jsonb_build_object('winners', n), p_actor);
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (e.org_id, e.id, p_actor, 'data.purge', jsonb_build_object('kind', 'winners', 'winners', n));
  end if;
  return n;
end $$;

-- 到期刪除的時間（台北時間）
create function app.purge_due(p_date date) returns timestamptz
language sql immutable set search_path = public, pg_temp as $$
  select ((p_date + 91)::timestamp at time zone 'Asia/Taipei')
$$;
create function app.winners_due(p_date date) returns timestamptz
language sql immutable set search_path = public, pg_temp as $$
  select (make_date(extract(year from p_date)::integer + 1, 4, 1)::timestamp at time zone 'Asia/Taipei')
$$;
create function app.trial_due(p_created timestamptz) returns timestamptz
language sql immutable set search_path = public, pg_temp as $$
  select p_created + interval '30 days'
$$;

-- 試用活動能不能整場刪：沒開通、沒有已回報匯款或已付款的訂單。呼叫前要先鎖住活動與它的訂單
-- （回報匯款鎖的是訂單：先鎖訂單再判斷，就不會刪到剛回報的）。
create function app.trial_deletable(p_event uuid) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform 1 from public.orders o where o.event_id = p_event for update;
  return exists (select 1 from public.events e where e.id = p_event and e.activated_at is null and e.rehearsal_of is null)
     and not exists (select 1 from public.orders o where o.event_id = p_event and o.status in ('reported', 'paid'));
end $$;

-- 試用活動整場刪除（排程與主辦共用）。回傳要清的房間。
create function app.trial_delete(p_event uuid, p_kind text, p_actor uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare e public.events; v_wipe jsonb; n integer;
begin
  select * into e from public.events where id = p_event;
  select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'shards', coalesce(x.shard_count, 0))), '[]'::jsonb) into v_wipe
    from public.events x where x.id = e.id or x.rehearsal_of = e.id;
  select count(*) into n from public.attendees a where a.event_id = e.id;
  insert into public.deletion_log (org_id, event_id, event_name, kind, counts, actor_user_id)
    values (e.org_id, e.id, e.name, p_kind, jsonb_build_object('attendees', n), p_actor);
  perform app.keep_support_audit(e.id, e.name);
  -- 整場刪掉後活動的操作紀錄也跟著刪；組織層級留一筆（不接活動）
  insert into public.audit_log (org_id, actor_user_id, action, detail)
    values (e.org_id, p_actor, 'event.delete', jsonb_build_object('name', e.name, 'attendees', n, 'kind', p_kind));
  perform app.room_wipe_add(v_wipe);
  delete from public.events where id = e.id;
  return v_wipe;
end $$;

-- 刪除排程：可調的時鐘只給管理者與測試；排程用 retention_run_now。
-- 一次最多處理 200 場（三種合計），短期資料各最多 5000 筆；沒做完的下一小時接著做。
-- 每場各自一個子交易：一場出錯（記進 deletion_log 的 run）不影響其他場，也不會每小時卡在同一批。
-- 候選用 for update skip locked：別的交易正在改的活動這次跳過；拿到鎖時資料庫會用最新的資料重新檢查條件
-- （例如剛把活動日改到未來，就不會被選中）。
create function app.retention_run(p_now timestamptz) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  r record;
  v jsonb;
  v_wipe jsonb := '[]'::jsonb;
  v_budget integer := 200;
  v_events integer := 0;
  v_winners integer := 0;
  v_trials integer := 0;
  v_failed integer := 0;
  v_short jsonb;
  n1 integer; n2 integer; n3 integer;
begin
  -- 試用 30 天沒開通：整場刪掉（已回報匯款或已付款的留給平台處理）
  for r in
    select e.id from public.events e
    where e.rehearsal_of is null and e.activated_at is null and app.trial_due(e.created_at) <= p_now
    order by e.created_at limit v_budget
    for update of e skip locked
  loop
    begin
      if app.trial_deletable(r.id) then
        v_wipe := v_wipe || app.trial_delete(r.id, 'trial', null);
        v_trials := v_trials + 1;
      end if;
    exception when others then
      v_failed := v_failed + 1;
      raise warning 'retention trial % failed: %', r.id, sqlerrm;
    end;
  end loop;
  v_budget := v_budget - v_trials;

  -- 活動日後 90 天：清名單等個資
  if v_budget > 0 then
    for r in
      select e.id from public.events e
      where e.rehearsal_of is null and e.purged_at is null and app.purge_due(e.event_date) <= p_now
      order by e.event_date limit v_budget
      for update of e skip locked
    loop
      begin
        v := app.purge_event(r.id, 'event_data', null);
        if v is not null then v_wipe := v_wipe || (v->'wipe'); v_events := v_events + 1; end if;
      exception when others then
        v_failed := v_failed + 1;
        raise warning 'retention purge % failed: %', r.id, sqlerrm;
      end;
    end loop;
    v_budget := v_budget - v_events;
  end if;

  -- 隔年 3 月 31 日：清中獎清冊的姓名
  if v_budget > 0 then
    for r in
      select e.id from public.events e
      where e.rehearsal_of is null and e.winners_purged_at is null and app.winners_due(e.event_date) <= p_now
      order by e.event_date limit v_budget
      for update of e skip locked
    loop
      begin
        perform app.purge_winners(r.id, 'winners', null);
        v_winners := v_winners + 1;
      exception when others then
        v_failed := v_failed + 1;
        raise warning 'retention winners % failed: %', r.id, sqlerrm;
      end;
    end loop;
  end if;

  -- 短期規則：處理完 30 天的邀請、放超過 1 天的匯入草稿與自助報到失敗次數
  delete from public.org_invites where id in (select i.id from public.org_invites i
    where coalesce(i.accepted_at, i.closed_at, i.expires_at) + interval '30 days' <= p_now limit 5000);
  get diagnostics n1 = row_count;
  delete from public.import_batches where id in (select b.id from public.import_batches b
    where b.status = 'draft' and b.created_at + interval '1 day' <= p_now limit 5000);
  get diagnostics n2 = row_count;
  delete from public.self_checkin_failures where ctid in (select f.ctid from public.self_checkin_failures f
    where f.updated_at + interval '1 day' <= p_now limit 5000);
  get diagnostics n3 = row_count;
  v_short := jsonb_build_object('invites', n1, 'drafts', n2, 'self_checkin_failures', n3);

  insert into public.deletion_log (kind, counts)
    values ('run', jsonb_build_object('trials', v_trials, 'events', v_events, 'winners', v_winners, 'failed', v_failed) || v_short);
  return jsonb_build_object('trials', v_trials, 'events', v_events, 'winners', v_winners, 'failed', v_failed, 'short', v_short, 'wipe', v_wipe);
end $$;

create function app.retention_run_now() returns jsonb
language sql security definer set search_path = public, pg_temp as $$
  select app.retention_run(now())
$$;

-- 主辦提早刪除（只有擁有者；要打活動名稱確認）---------------------------------
-- 試用、沒有回報匯款或付款的：整場刪掉。其餘：清掉名單等個資與中獎清冊的姓名，活動轉成唯讀。
-- p_whole：主辦在畫面上看到、同意的範圍。確認期間範圍變了（例如平台剛取消了已回報的訂單），就不刪、要重新確認。
create function app.event_delete(p_event uuid, p_confirm_name text, p_whole boolean) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.require_owner();
  e public.events;
  v jsonb;
  n integer;
  v_whole boolean;
begin
  select * into e from public.events where id = p_event and org_id = v_org for update;
  if e.id is null then raise exception 'fafa:event_not_found'; end if;
  if e.rehearsal_of is not null then raise exception 'fafa:is_rehearsal'; end if;
  if p_confirm_name is null or btrim(p_confirm_name) <> btrim(e.name) then raise exception 'fafa:confirm_name'; end if;
  v_whole := app.trial_deletable(e.id);
  if p_whole is distinct from v_whole then raise exception 'fafa:scope_changed'; end if;
  if v_whole then
    return jsonb_build_object('deleted', true, 'wipe', app.trial_delete(e.id, 'host_delete', app.current_user_id()));
  end if;
  if e.purged_at is not null and e.winners_purged_at is not null then raise exception 'fafa:already_purged'; end if;
  if e.purged_at is null then v := app.purge_event(e.id, 'host_purge', app.current_user_id()); end if;
  n := app.purge_winners(e.id, 'host_purge', app.current_user_id());
  if v is null then
    -- 名單早就自動清掉了，這次只清中獎清冊
    insert into public.deletion_log (org_id, event_id, event_name, kind, counts, actor_user_id)
      values (e.org_id, e.id, e.name, 'host_purge', jsonb_build_object('winners', n), app.current_user_id());
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (e.org_id, e.id, app.current_user_id(), 'data.purge', jsonb_build_object('kind', 'host_purge', 'winners', n));
  else
    update public.deletion_log set counts = counts || jsonb_build_object('winners', n)
      where id = (select max(id) from public.deletion_log where event_id = e.id and kind = 'host_purge');
  end if;
  return jsonb_build_object('deleted', false, 'wipe', coalesce(v->'wipe', '[]'::jsonb));
end $$;

-- 主辦畫面用：試用活動什麼時候會被整場刪（有已回報匯款或已付款的訂單時不會刪，回 null）
create function app.trial_delete_at(p_event uuid) returns timestamptz
language sql stable security definer set search_path = public, pg_temp as $$
  select app.trial_due(e.created_at) from public.events e
  where e.id = p_event and e.org_id = app.authorized_org() and e.activated_at is null and e.rehearsal_of is null
    and not exists (select 1 from public.orders o where o.event_id = e.id and o.status in ('reported', 'paid'))
$$;

-- 刪除紀錄（主辦下載自己組織的）。操作人用 Email 顯示（已離開的只給編號前 8 碼，和操作紀錄一樣）。
-- 多取一筆讓匯出知道有沒有截斷。
create function app.deletion_list(p_limit integer) returns table (created_at timestamptz, kind text, event_id uuid, event_name text, counts jsonb,
  actor_user_id uuid, actor_email text)
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.require_owner();
begin
  return query select d.created_at, d.kind, d.event_id, d.event_name, d.counts, d.actor_user_id,
      (select u.email::text from public.org_members m join auth.users u on u.id = m.user_id where m.org_id = v_org and m.user_id = d.actor_user_id)
    from public.deletion_log d where d.org_id = v_org order by d.id desc limit least(greatest(p_limit, 1), 50001);
end $$;

-- 支援模式 -----------------------------------------------------------------------
-- 開啟只限擁有者（把名單開給平台看是組織層級的決定）；關閉任何成員都可以（只會縮小存取）。
create function app.support_open(p_event uuid, p_hours integer) returns timestamptz
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.require_owner(); e public.events; v_until timestamptz;
begin
  if p_hours is null or p_hours < 1 or p_hours > 72 then raise exception 'fafa:bad_option'; end if;
  select * into e from public.events where id = p_event and org_id = v_org for update;
  if e.id is null then raise exception 'fafa:event_not_found'; end if;
  if e.rehearsal_of is not null then raise exception 'fafa:is_rehearsal'; end if;
  update public.support_grants set closed_at = now(), closed_by = app.current_user_id()
    where event_id = p_event and closed_at is null and expires_at > now();
  v_until := now() + make_interval(hours => p_hours);
  insert into public.support_grants (org_id, event_id, opened_by, expires_at) values (v_org, p_event, app.current_user_id(), v_until);
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'support.open', jsonb_build_object('hours', p_hours));
  return v_until;
end $$;

create function app.support_close(p_event uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.authorized_org(); n integer;
begin
  if v_org is null then raise exception 'fafa:not_member' using errcode = '42501'; end if;
  if not exists (select 1 from public.events where id = p_event and org_id = v_org) then raise exception 'fafa:event_not_found'; end if;
  perform 1 from public.events where id = p_event for update;
  update public.support_grants set closed_at = now(), closed_by = app.current_user_id()
    where event_id = p_event and closed_at is null and expires_at > now();
  get diagnostics n = row_count;
  if n > 0 then
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (v_org, p_event, app.current_user_id(), 'support.close', '{}'::jsonb);
  end if;
end $$;

-- 平台管理員在支援模式期間讀名單與中獎資料；每次讀取記進組織的操作紀錄（主辦看得到）與平台紀錄。
-- 授權列用 for share 鎖住：主辦同時關閉時，關閉會等這次讀完，之後的讀取就讀不到；期限用實際時鐘比。
-- 得獎者只列已揭曉、沒作廢的（和正式中獎清冊相同）：轉動動畫期間、整輪取消的都看不到。
create function app.support_view(p_event uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_user uuid := app.platform_check(); e public.events; g public.support_grants; v_total integer;
begin
  select * into e from public.events where id = p_event and rehearsal_of is null;
  if e.id is null then raise exception 'fafa:event_not_found'; end if;
  select * into g from public.support_grants s
    where s.event_id = p_event and s.closed_at is null order by s.opened_at desc limit 1 for share;
  if g.id is null or g.closed_at is not null or g.expires_at <= clock_timestamp() then raise exception 'fafa:support_not_granted'; end if;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (e.org_id, e.id, v_user, 'support.access', jsonb_build_object('by', 'platform'));
  perform app.platform_log('support.access', e.org_id, e.id::text, '{}'::jsonb);
  select count(*) into v_total from public.attendees where event_id = e.id;
  return jsonb_build_object(
    'event', jsonb_build_object('id', e.id, 'name', e.name, 'date', e.event_date, 'until', g.expires_at),
    'total', v_total, 'truncated', v_total > 5000,
    'attendees', (select coalesce(jsonb_agg(jsonb_build_object('name', a.name, 'employeeNo', a.employee_no, 'department', a.department,
        'table', a.table_label, 'category', a.category, 'source', a.source,
        'checkedIn', exists (select 1 from public.checkin_events c where c.attendee_id = a.id and c.kind = 'checkin'
                             and not exists (select 1 from public.checkin_events u where u.attendee_id = a.id and u.kind = 'cancel' and u.seq > c.seq)))
        order by a.short_id), '[]'::jsonb) from (select * from public.attendees x where x.event_id = e.id order by x.short_id limit 5000) a),
    'winners', (select coalesce(jsonb_agg(jsonb_build_object('prize', p.name, 'position', w.position, 'name', w.name,
        'employeeNo', w.employee_no, 'department', w.department) order by d.seq, w.position), '[]'::jsonb)
      from public.winners w
      join public.draws d on d.id = w.draw_id
      join public.draw_actions r on r.draw_id = d.id and r.action = 'reveal'
      join public.prizes p on p.id = w.prize_id
      left join public.winner_actions v on v.winner_id = w.id and v.action = 'void'
      where w.event_id = e.id and v.id is null));
end $$;

-- 平台活動清單多列支援模式到什麼時候（不含個資）
drop function app.platform_events();
create function app.platform_events() returns table (
  id uuid, org_id uuid, org_name text, name text, event_date date, status text, trial boolean,
  attendee_limit integer, roster integer, walk_ins integer, activated_at timestamptz, usable_until timestamptz, created_at timestamptz,
  support_until timestamptz, purged boolean)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform app.platform_check();
  return query
    select e.id, e.org_id, o.name, e.name, e.event_date, e.status, e.activated_at is null,
           e.attendee_limit,
           (select count(*)::integer from public.attendees a where a.event_id = e.id and a.source <> 'walk_in'),
           (select count(*)::integer from public.attendees a where a.event_id = e.id and a.source = 'walk_in'),
           e.activated_at, e.usable_until, e.created_at,
           (select max(s.expires_at) from public.support_grants s where s.event_id = e.id and s.closed_at is null and s.expires_at > now()),
           e.purged_at is not null
    from public.events e join public.orgs o on o.id = e.org_id
    where e.rehearsal_of is null
    order by e.event_date desc, e.created_at desc, e.id limit 500;
end $$;

-- 下載刪除紀錄也要留操作紀錄（AC-PLT-08）
create or replace function app.audit_write(p_action text, p_event uuid, p_detail jsonb) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.authorized_org();
begin
  if v_org is null then raise exception 'fafa:not_member'; end if;
  if p_action not in ('event.create', 'event.update', 'audit.export', 'roster.export_links', 'checkin.export',
                      'winners.export', 'draw_audit.export', 'quiz.export', 'deletions.export') then
    raise exception 'fafa:bad_action';
  end if;
  if p_event is not null and not exists (select 1 from public.events e where e.id = p_event and e.org_id = v_org) then
    raise exception 'fafa:event_not_found';
  end if;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), p_action, coalesce(p_detail, '{}'::jsonb));
end $$;

-- 權限 ---------------------------------------------------------------------------
revoke all on function
  app.purge_event(uuid, text, uuid), app.purge_winners(uuid, text, uuid), app.purge_due(date), app.winners_due(date),
  app.trial_due(timestamptz), app.retention_run(timestamptz), app.retention_run_now(), app.event_delete(uuid, text, boolean),
  app.deletion_list(integer), app.support_open(uuid, integer), app.support_close(uuid), app.support_view(uuid), app.platform_events(),
  app.guard_not_purged(), app.room_wipe_add(jsonb), app.room_wipes_pending(integer), app.room_wipes_done(uuid[]),
  app.keep_support_audit(uuid, text), app.trial_deletable(uuid), app.trial_delete(uuid, text, uuid), app.trial_delete_at(uuid)
  from public, anon, authenticated;
grant execute on function
  app.purge_due(date), app.winners_due(date), app.trial_due(timestamptz), app.retention_run_now(), app.event_delete(uuid, text, boolean),
  app.deletion_list(integer), app.support_open(uuid, integer), app.support_close(uuid), app.support_view(uuid), app.platform_events(),
  app.room_wipes_pending(integer), app.room_wipes_done(uuid[]), app.trial_delete_at(uuid)
  to fafa_app;
