-- O07：結束活動、重新打開（AC-ONE-15、D9）。
--
-- * 「已結束」的規則（不能報到、抽獎、出題、核銷）本來就有，只是沒有人能按；這裡補上按結束與重新打開。紀錄一筆都不動。
-- * 重新打開：過了使用期限（或已經變成只能查看）不行。
-- * 已經配對的大螢幕在結束後留著（原本會馬上斷線，會場的畫面會突然不見），到只能查看時才斷。新的配對仍然要在結束前。
--
-- 上線順序：先套用這個 migration，再部署 API。舊版 API 配新的資料庫照常能用。
-- 退回：先退回 API，再執行：
--   drop function app.event_end(uuid), app.event_reopen(uuid);
--   並把 app.stage_pairs_valid、app.stage_pair_state 換回 20261217000015 的版本。
--   app.live_control_take、app.set_member_rights 換回 20270218000078 的版本，app.org_open_access 換回 20270118000047 的版本。
--   已經按了結束的活動會停在「已結束」，舊版畫面沒有重新打開的按鈕；紀錄都在。要打開得由平台把 status 改回 checkin_open。

create function app.event_end(p_event uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  e public.events;
begin
  if v_org is null then raise exception 'fafa:not_member'; end if;
  select * into e from public.events where id = p_event and org_id = v_org for update;
  if e.id is null then raise exception 'fafa:event_not_found'; end if;
  if e.rehearsal_of is not null then raise exception 'fafa:is_rehearsal'; end if;
  if not app.member_can(v_org, app.current_user_id(), 'live') then raise exception 'fafa:no_live'; end if;
  if e.status = 'ended' then return jsonb_build_object('status', 'ended', 'changed', false); end if;
  if e.status = 'readonly' then raise exception 'fafa:event_closed'; end if;
  if e.status = 'draft' then raise exception 'fafa:end_early'; end if;
  if e.offline_since is not null then raise exception 'fafa:event_offline'; end if;
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_event::text, 0));
  perform app.round_open(p_event);
  update public.events set status = 'ended' where id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.end', '{}'::jsonb);
  return jsonb_build_object('status', 'ended', 'changed', true);
end $$;

create function app.event_reopen(p_event uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  e public.events;
begin
  if v_org is null then raise exception 'fafa:not_member'; end if;
  select * into e from public.events where id = p_event and org_id = v_org for update;
  if e.id is null then raise exception 'fafa:event_not_found'; end if;
  if e.rehearsal_of is not null then raise exception 'fafa:is_rehearsal'; end if;
  if not app.member_can(v_org, app.current_user_id(), 'live') then raise exception 'fafa:no_live'; end if;
  if e.status in ('checkin_open', 'live') then return jsonb_build_object('status', e.status, 'changed', false); end if;
  if e.status = 'draft' then raise exception 'fafa:end_early'; end if;
  -- 期限到了但排程還沒跑到的也不行（拿到鎖之後的時間）
  if e.status <> 'ended' or e.purged_at is not null or (e.activated_at is not null and e.usable_until <= clock_timestamp()) then raise exception 'fafa:event_closed'; end if;
  update public.events set status = 'checkin_open' where id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.reopen', '{}'::jsonb);
  return jsonb_build_object('status', 'checkin_open', 'changed', true);
end $$;
revoke all on function app.event_end(uuid), app.event_reopen(uuid) from public, anon, authenticated;
grant execute on function app.event_end(uuid), app.event_reopen(uuid) to fafa_app;

create or replace function app.stage_pairs_valid(p_event uuid, p_ids uuid[]) returns setof uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select p.id from public.stage_pairings p join public.events e on e.id = p.event_id
  where p.event_id = p_event and p.id = any(p_ids) and p.paired_at is not null and p.revoked_at is null
    and e.status <> 'readonly'
$$;

create or replace function app.stage_pair_state(p_id uuid, p_secret_hash text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  p public.stage_pairings;
  v_status text;
begin
  select * into p from public.stage_pairings where id = p_id and secret_hash = p_secret_hash;
  if p.id is null then return jsonb_build_object('state', 'void'); end if;
  if p.revoked_at is not null then return jsonb_build_object('state', 'revoked'); end if;
  if p.paired_at is null then
    return jsonb_build_object('state', case when app.stage_pair_pending(p) then 'pending' else 'void' end, 'until', p.expires_at);
  end if;
  select e.status into v_status from public.events e where e.id = p.event_id;
  -- 結束之後還留著（散場的畫面要在），只能查看之後才失效
  if v_status is null or v_status = 'readonly' then return jsonb_build_object('state', 'revoked'); end if;
  if p.last_seen_at is null or p.last_seen_at < now() - interval '30 seconds' then
    update public.stage_pairings set last_seen_at = now() where id = p.id;
  end if;
  return jsonb_build_object('state', 'paired', 'event', p.event_id);
end $$;

-- 結束後原本主控的那台壞了、關機了：別台要能接手換散場的畫面。抽獎、出題另外擋著，接手也不能抽
create or replace function app.live_control_take(p_event uuid, p_user uuid, p_device text, p_expect integer) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  v_hash text;
  e public.events;
begin
  if p_device is null or p_device !~ '^[A-Za-z0-9-]{16,64}$' then raise exception 'fafa:bad_option'; end if;
  v_hash := app.device_hash(p_device);
  select * into e from public.events where id = p_event for update;
  if e.status = 'readonly' then raise exception 'fafa:event_closed'; end if;
  -- 鎖住活動之後才看：和收回權限（app.set_member_rights）同時發生也不會漏
  if not app.member_can(v_org, p_user, 'live') then raise exception 'fafa:no_live'; end if;
  if e.control_device_hash is not distinct from v_hash then
    return jsonb_build_object('epoch', e.control_epoch, 'holder', 'me', 'status', e.status, 'at', e.control_at, 'changed', false, 'offline', app.offline_json(e));
  end if;
  if e.control_device_hash is not null and (p_expect is null or p_expect <> e.control_epoch) then
    raise exception 'fafa:control_held';
  end if;
  update public.events set control_epoch = control_epoch + 1, control_device_hash = v_hash, control_user = p_user, control_at = now()
    where id = p_event returning * into e;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, p_user, 'control.take', jsonb_build_object('epoch', e.control_epoch, 'takeover', p_expect is not null));
  return jsonb_build_object('epoch', e.control_epoch, 'holder', 'me', 'status', e.status, 'at', e.control_at, 'changed', true, 'offline', app.offline_json(e));
end $$;

-- 收回「控制現場」：已經結束的活動也一起放掉主控，不然沒有人換得了畫面
create or replace function app.set_member_rights(p_user uuid, p_edit boolean, p_live boolean, p_undo boolean) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.require_owner();
  m public.org_members;
  v_freed jsonb := '[]'::jsonb;
  v_offline integer := 0;
  r record;
begin
  if p_edit is null or p_live is null or p_undo is null then raise exception 'fafa:bad_option'; end if;
  perform app.lock_org(v_org);
  v_org := app.require_owner();
  select * into m from public.org_members where org_id = v_org and user_id = p_user for update;
  if m.user_id is null then raise exception 'fafa:member_not_found'; end if;
  if m.role = 'owner' then raise exception 'fafa:owner_rights'; end if;
  if (m.can_edit, m.can_live, m.can_undo) is distinct from (p_edit, p_live, p_undo) then
    update public.org_members set can_edit = p_edit, can_live = p_live, can_undo = p_undo where org_id = v_org and user_id = p_user;
    insert into public.audit_log (org_id, actor_user_id, action, detail)
      values (v_org, app.current_user_id(), 'member.rights', jsonb_build_object('user_id', p_user, 'edit', p_edit, 'live', p_live, 'undo', p_undo));
  end if;
  if not p_live then
    -- 先鎖住公司每一場還能用的（結束了也算：還能換散場的畫面），再看是誰在主控：他剛好同時按接手時，不是他等這裡（按下去就被擋），就是這裡等他（收得回來）。
    -- 只鎖「他在主控的」會漏掉還沒寫完的那一場
    perform 1 from public.events e where e.org_id = v_org and e.status <> 'readonly' order by e.id for update;
    for r in select e.id, e.offline_since is not null as off from public.events e
        where e.org_id = v_org and e.control_user = p_user and e.control_device_hash is not null and e.status <> 'readonly' order by e.id loop
      if r.off then v_offline := v_offline + 1; continue; end if;
      update public.events e set control_epoch = e.control_epoch + 1, control_device_hash = null, control_user = null, control_at = now() where e.id = r.id;
      v_freed := v_freed || (select jsonb_build_object('id', e.id, 'epoch', e.control_epoch) from public.events e where e.id = r.id);
    end loop;
  end if;
  return jsonb_build_object('freed', v_freed, 'offline', v_offline);
end $$;

-- 還開著的入口：結束後大螢幕還連著、重新打開後報到站連結會恢復，都要列出來
create or replace function app.org_open_access() returns jsonb
language plpgsql stable security definer set search_path to 'public', 'pg_temp' as $$
declare v_org uuid := app.require_owner();
begin
  return (select coalesce(jsonb_agg(jsonb_build_object('event', x.id, 'name', x.name, 'links', x.links, 'stages', x.stages) order by x.event_date, x.id), '[]'::jsonb)
    from (select e.id, e.name, e.event_date,
        (select coalesce(jsonb_agg(l.id order by l.created_at), '[]'::jsonb) from public.staff_links l where l.event_id = e.id and l.revoked_at is null) as links,
        (select count(*) from public.stage_pairings p where p.event_id = e.id and p.paired_at is not null and p.revoked_at is null) as stages
      from public.events e where e.org_id = v_org and e.status <> 'readonly') x
    where jsonb_array_length(x.links) > 0 or x.stages > 0);
end $$;
