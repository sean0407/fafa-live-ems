-- O01：正式開始＝開放報到（AC-ONE-03、04）。
--
-- * 彩排的分身不受這個限制：還沒放名單也可以先彩排畫面、音樂與出場。
-- * 名單完全是空的就不能開放：手動（app.open_checkin）與定時（app.auto_open_checkin）都擋。定時的時間到了還沒有名單就先不開，放進名單後才開。
-- * 每分鐘的排程（app.opened_recently）跳過名單是空的那幾場，不會每分鐘白做一次。
-- * 準備進度（app.event_ready）多兩個欄位：還沒有座位的人數、定時開放的時間。
--
-- 上線順序：先套用這個檔，再部署同一個 commit 的 Worker。舊的 Worker 照常能用（名單是空的時候只會顯示一般的錯誤訊息）。
-- 回滾：先回滾 Worker，再把 app.open_checkin、app.auto_open_checkin 還原成 20261215000008 的版本，
--   app.opened_recently 還原成 20270115000044 的版本，app.event_ready 還原成 20270211000071 的版本。沒有改資料表。

create or replace function app.open_checkin(p_event uuid) returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v_status text;
  v_clone boolean;
  v_shards integer;
begin
  select status, rehearsal_of is not null into v_status, v_clone from public.events where id = p_event and org_id = v_org for update;
  if not found then raise exception 'fafa:event_not_found'; end if;
  if v_status <> 'draft' then raise exception 'fafa:already_open'; end if;
  if not v_clone and not exists (select 1 from public.attendees a where a.event_id = p_event) then raise exception 'fafa:no_roster'; end if;
  update public.events set status = 'checkin_open', shard_count = app.checkin_shards(id), checkin_opened_at = now()
    where id = p_event returning shard_count into v_shards;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.open_checkin', jsonb_build_object('shards', v_shards));
  return v_shards;
end $$;

create or replace function app.auto_open_checkin(p_event uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid;
  v_shards integer;
begin
  -- 先鎖住活動再看名單：同一時間有人正在刪掉最後一位時，要等他刪完再看，不能用刪之前的樣子判斷。還沒到時間的不鎖
  perform 1 from public.events e
    where e.id = p_event and e.status = 'draft' and e.checkin_opens_at is not null and e.checkin_opens_at <= now() for update;
  if not found then return; end if;
  update public.events e set status = 'checkin_open', shard_count = app.checkin_shards(e.id), checkin_opened_at = now()
    where e.id = p_event and e.status = 'draft' and e.checkin_opens_at is not null and e.checkin_opens_at <= now()
      and exists (select 1 from public.attendees a where a.event_id = e.id)
    returning e.org_id, e.shard_count into v_org, v_shards;
  if found then
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (v_org, p_event, null, 'event.open_checkin', jsonb_build_object('shards', v_shards, 'auto', true));
  end if;
end $$;

create or replace function app.opened_recently() returns table(id uuid)
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_id uuid;
begin
  for v_id in select e.id from public.events e
    where e.status = 'draft' and e.checkin_opens_at is not null and e.checkin_opens_at <= now()
      and exists (select 1 from public.attendees a where a.event_id = e.id)
    order by e.checkin_opens_at
  loop
    begin
      -- 這一場正被別的動作鎖著：先做別場，下一分鐘再來
      perform 1 from public.events e where e.id = v_id for update skip locked;
      continue when not found;
      perform app.auto_open_checkin(v_id);
    exception when others then
      perform app.error_record('scheduled', 'scheduled/open_event', 'OpenCheckin', sqlstate, '定時開放報到沒有成功，下一分鐘再試', v_id);
    end;
  end loop;
  return query select e.id from public.events e
    where e.status = 'checkin_open' and e.checkin_opened_at > now() - interval '3 minutes'
    order by e.checkin_opened_at desc limit 200;
end $$;

create or replace function app.event_ready(p_event uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'status', e.status,
    'roster', (select count(*) from public.attendees a where a.event_id = e.id and a.source <> 'walk_in'),
    'checkin', app.checkin_counts(e.id),
    -- 排過座位的活動，還有幾位沒有座位；整場都沒排是 0（不排座位的活動不催）
    'unseated', (select case when count(a.table_label) > 0 then count(*) - count(a.table_label) else 0 end from public.attendees a where a.event_id = e.id),
    'opensAt', e.checkin_opens_at,
    -- 控台現場加碼的不算準備好的獎項
    'prizes', (select count(*) from public.prizes p where p.event_id = e.id and p.kind = 'normal'),
    'questions', (select count(*) from public.questions q where q.event_id = e.id and q.kind <> 'task'),
    'stations', (select count(*) from public.staff_links l where l.event_id = e.id and l.revoked_at is null),
    'selfCheckin', e.self_checkin,
    -- 個資刪除後報到與名單都清空了，那時的 0 不是到場人數
    'purged', e.purged_at is not null,
    -- 還有幾筆離線紀錄要主辦決定
    'reconcile', (select count(*) from public.reconcile_items r where r.event_id = e.id and r.status = 'open'),
    'rehearsing', exists (select 1 from public.events c where c.rehearsal_of = e.id),
    'rehearsed', exists (select 1 from public.audit_log a where a.org_id = e.org_id and a.event_id = e.id and a.action = 'rehearsal.start'),
    -- 主控的那台電腦（代號的前 8 碼，和房間記的一樣）；null 是還沒有人開場。只給 API 對照，不送到畫面
    'holder', left(e.control_device_hash, 8),
    'clone', (select jsonb_build_object('id', c.id, 'holder', left(c.control_device_hash, 8)) from public.events c where c.rehearsal_of = e.id limit 1))
  from public.events e where e.id = p_event and e.org_id = app.authorized_org()
$$;
