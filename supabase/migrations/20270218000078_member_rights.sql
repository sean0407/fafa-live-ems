-- O05：每位成員三個開關（AC-ONE-14、D10）：改設定（預設開）、控制現場（預設開）、退回並清除（預設關）。適用公司所有活動。
--
-- * 只有擁有者能改；擁有者自己永遠三個都有。原本的成員照預設值，行為和現在一樣。
-- * 改設定、階段切換由 API 的同一個入口擋（app.ts 的 orgScoped）；抽獎、問答、接手主控由這裡擋（app.live_holder、app.live_control_take）。
-- * 關掉「控制現場」時，他正在主控的活動一起收回（世代編號加一），其他人馬上可以接手。
--   離線進行中的不收：那台電腦手上有還沒傳回來的紀錄，回到線上之後才擋。
--
-- 上線順序：先套用這個 migration，再部署 API。舊版 API 配新的資料庫照常能用。
-- 退回：先退回舊版 API，再把 app.live_holder、live_control_take 換回 20261217000015、app.live_offline_set 換回 20270120000049、app.live_control 換回 20270126000055 的版本；
--   drop function app.room_live(uuid, uuid), app.set_member_rights(uuid, boolean, boolean, boolean), app.member_can(uuid, uuid, text), app.member_rights(uuid, uuid), app.org_member_rights(), app.live_need(uuid, uuid), app.rights_of(public.org_members);
--   drop trigger org_members_reset_rights on public.org_members; drop function app.reset_member_rights();
--   org_members 的 can_edit、can_live、can_undo 拿掉。

do $$ begin perform set_config('lock_timeout', '15s', true); end $$;
alter table public.org_members
  add column can_edit boolean not null default true,
  add column can_live boolean not null default true,
  add column can_undo boolean not null default false;

/* 唯一的算法：擁有者三個都有，其他人看開關。只看拿進來的那一列，不查資料 */
create function app.rights_of(m public.org_members) returns jsonb
language sql immutable set search_path = public, pg_temp as $$
  select jsonb_build_object('edit', m.role = 'owner' or m.can_edit, 'live', m.role = 'owner' or m.can_live, 'undo', m.role = 'owner' or m.can_undo)
$$;
revoke all on function app.rights_of(public.org_members) from public, anon, authenticated;
grant execute on function app.rights_of(public.org_members) to fafa_app;

create function app.member_rights(p_org uuid, p_user uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select app.rights_of(m) from public.org_members m where m.org_id = p_org and m.user_id = p_user
$$;
create function app.member_can(p_org uuid, p_user uuid, p_what text) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce((app.member_rights(p_org, p_user)->>p_what)::boolean, false)
$$;
revoke all on function app.member_rights(uuid, uuid), app.member_can(uuid, uuid, text) from public, anon, authenticated;

/* 成員頁：同公司的人看得到彼此的開關（不是秘密，按不下去時才知道找誰） */
create function app.org_member_rights() returns table (user_id uuid, rights jsonb)
language sql stable security definer set search_path = public, pg_temp as $$
  select m.user_id, app.rights_of(m) from public.org_members m where m.org_id = app.authorized_org()
$$;
revoke all on function app.org_member_rights() from public, anon, authenticated;
grant execute on function app.org_member_rights() to fafa_app;

/* 角色換了：開關回到預設。擁有者改回成員時，不會突然帶著很久以前關掉的開關（那時他手上的主控權沒有收回） */
create function app.reset_member_rights() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  new.can_edit := true; new.can_live := true; new.can_undo := false;
  return new;
end $$;
revoke all on function app.reset_member_rights() from public, anon, authenticated;
create trigger org_members_reset_rights before update of role on public.org_members
  for each row when (old.role is distinct from new.role) execute function app.reset_member_rights();

/* 不用是主控、但會改變現場的操作（照片牆拿掉照片、停止某人上傳）：也要有「控制現場」 */
create function app.live_need(p_event uuid, p_user uuid) returns boolean
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if not app.member_can(app.live_org(p_event, p_user), p_user, 'live') then raise exception 'fafa:no_live'; end if;
  return true;
end $$;
revoke all on function app.live_need(uuid, uuid) from public, anon, authenticated;
grant execute on function app.live_need(uuid, uuid) to fafa_app;

/* 擁有者改一位成員的開關。回傳收回主控權的活動（API 要告訴房間），以及他離線進行中、暫時收不回的場數 */
create function app.set_member_rights(p_user uuid, p_edit boolean, p_live boolean, p_undo boolean) returns jsonb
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
    -- 先鎖住公司每一場還沒結束的，再看是誰在主控：他剛好同時按接手時，不是他等這裡（按下去就被擋），就是這裡等他（收得回來）。
    -- 只鎖「他在主控的」會漏掉還沒寫完的那一場
    perform 1 from public.events e where e.org_id = v_org and e.status not in ('ended', 'readonly') order by e.id for update;
    for r in select e.id, e.offline_since is not null as off from public.events e
        where e.org_id = v_org and e.control_user = p_user and e.control_device_hash is not null and e.status not in ('ended', 'readonly') order by e.id loop
      if r.off then v_offline := v_offline + 1; continue; end if;
      update public.events e set control_epoch = e.control_epoch + 1, control_device_hash = null, control_user = null, control_at = now() where e.id = r.id;
      v_freed := v_freed || (select jsonb_build_object('id', e.id, 'epoch', e.control_epoch) from public.events e where e.id = r.id);
    end loop;
  end if;
  return jsonb_build_object('freed', v_freed, 'offline', v_offline);
end $$;
revoke all on function app.set_member_rights(uuid, boolean, boolean, boolean) from public, anon, authenticated;
grant execute on function app.set_member_rights(uuid, boolean, boolean, boolean) to fafa_app;

-- 其餘同 20261217000015
create or replace function app.live_holder(p_event uuid, p_user uuid, p_device text, p_offline_ok boolean default false) returns integer
language plpgsql stable security definer set search_path = public, extensions, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  v_epoch integer;
  v_offline boolean;
  v_his boolean;
begin
  select e.control_epoch, e.offline_since is not null, e.control_user = p_user into v_epoch, v_offline, v_his from public.events e
    where e.id = p_event and p_device is not null and e.control_device_hash = app.device_hash(p_device);
  -- 離線進行中、本來就由他主控的那台要能回到線上、把紀錄傳回來；其他的（同一台電腦換別人登入也是）都要有「控制現場」
  if not (v_epoch is not null and v_offline and coalesce(v_his, false)) and not app.member_can(v_org, p_user, 'live') then raise exception 'fafa:no_live'; end if;
  if v_epoch is null then raise exception 'fafa:not_holder'; end if;
  if v_offline and not coalesce(p_offline_ok, false) then raise exception 'fafa:event_offline'; end if;
  return v_epoch;
end $$;

-- 其餘同 20261217000015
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
  if e.status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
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

-- 其餘同 20270126000055；多回這個人的三個開關
create or replace function app.live_control(p_event uuid, p_user uuid, p_device text) returns jsonb
language plpgsql stable security definer set search_path = public, extensions, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
begin
  return (select jsonb_build_object(
    'epoch', e.control_epoch, 'status', e.status, 'at', e.control_at,
    'holder', case when e.control_device_hash is null then 'none'
                   when p_device is not null and e.control_device_hash = app.device_hash(p_device)
                     -- 是這台，但登入的人不能控制現場：只能看
                     and (app.member_can(v_org, p_user, 'live') or (e.offline_since is not null and e.control_user = p_user)) then 'me' else 'other' end,
    'offline', app.offline_json(e), 'rehearsal', e.rehearsal_of is not null, 'of', e.rehearsal_of, 'can', app.member_rights(v_org, p_user))
    from public.events e where e.id = p_event);
end $$;

-- 其餘同 20270120000049
CREATE OR REPLACE FUNCTION app.live_offline_set(p_event uuid, p_user uuid, p_device text, p_epoch integer, p_on boolean, p_source text, p_since timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_org uuid := app.live_org(p_event, p_user);
  e public.events;
begin
  select * into e from public.events where id = p_event for update;
  if e.status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  -- 沒帶裝置編號的憑證（只能看的控台）一律不是主控。注意 null 的比較：不能寫成 <>（結果是 null，if 不會進去）
  if p_device is null or e.control_device_hash is null or e.control_device_hash is distinct from app.device_hash(p_device) then
    raise exception 'fafa:not_holder';
  end if;
  if p_epoch is distinct from e.control_epoch then raise exception 'fafa:control_lost'; end if;
  if p_on is null then raise exception 'fafa:bad_option'; end if;
  -- 切成離線要有「控制現場」；已經在離線的那台一定能回到線上
  if p_on and e.offline_since is null and not app.member_can(v_org, p_user, 'live') then raise exception 'fafa:no_live'; end if;
  -- 這台電腦的時鐘可能快幾秒：五分鐘內當作現在。差更多的由 API 先換算
  if p_on and p_since is not null and (p_since > now() + interval '5 minutes' or p_since <= now() - interval '24 hours') then raise exception 'fafa:bad_option'; end if;
  if p_on then
    if p_source is null or p_source not in ('synced', 'all') then raise exception 'fafa:bad_option'; end if;
    if e.offline_since is null then
      update public.events set offline_source = p_source, offline_since = least(coalesce(p_since, now()), now())
        where id = p_event returning * into e;
      insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
        values (v_org, p_event, p_user, 'offline.enter', jsonb_build_object('source', p_source, 'epoch', e.control_epoch,
          'since', e.offline_since, 'late', p_since is not null));
    elsif e.offline_source <> p_source then
      -- 離線中改資料來源：也記下來（這會放寬或收緊「已報到才抽得到」）
      update public.events set offline_source = p_source where id = p_event returning * into e;
      insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
        values (v_org, p_event, p_user, 'offline.source', jsonb_build_object('source', p_source, 'epoch', e.control_epoch));
    end if;
  elsif e.offline_since is not null then
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (v_org, p_event, p_user, 'offline.leave', jsonb_build_object('source', e.offline_source, 'since', e.offline_since, 'epoch', e.control_epoch));
    update public.events set offline_since = null, offline_source = null where id = p_event returning * into e;
  end if;
  return jsonb_build_object('offline', e.offline_since is not null, 'since', e.offline_since, 'source', e.offline_source, 'epoch', e.control_epoch);
end $function$;

/* 房間要換畫面、音樂、音效、音量之前問的：現在的主控，加上按的這個人能不能控制現場。
   房間只認得裝置，同一台電腦換別人登入、離線時被關掉開關後回到線上，都靠這裡擋。離線進行中本來就由他主控的放行 */
create function app.room_live(p_event uuid, p_user uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select app.room_live(p_event) || jsonb_build_object('may', app.member_can(e.org_id, p_user, 'live') or (e.offline_since is not null and e.control_user is not distinct from p_user))
  from public.events e where e.id = p_event
$$;
revoke all on function app.room_live(uuid, uuid) from public, anon, authenticated;
grant execute on function app.room_live(uuid, uuid) to fafa_app;
