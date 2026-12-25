-- 帳號與現場入口的補強。
--
-- * 移除成員、離開、擁有者改成一般成員時，他發出而還沒人接受的邀請一起關掉。
-- * 擁有者看得到公司還開著哪些報到站連結與已配對的舞台（app.org_open_access），移除成員後可以一起停用。
-- * 舞台配對：等待中的配對碼滿了，換掉同一個來源最舊的一組，不再擋住後面的人。
-- * 自助報到：同一個姓名連續對錯也會暫停（原本只看手機與員工編號）。
-- * 到期刪除名單時，舞台問答的自訂隊名換成「第 N 隊」。
--
-- 上線順序：先套用這個 migration，再部署 API（舊版 API 可以照常運作）。
--
-- 回滾（先回滾前端與 API，再在同一個交易裡做完下面幾步）：
--   1. drop function app.org_open_access(), app.close_invites_by(uuid, uuid), app.live_holder_lock(uuid, uuid, text)。
--   2. app.remove_member、leave_org、set_member_role、stage_pair_begin、self_checkin、purge_event 換回各自前一次的版本（git log -S 函式名稱）。
--   3. delete from public.self_checkin_failures where kind = 'who'，再把 kind 的檢查換回 ('emp', 'name', 'device')。

alter table public.self_checkin_failures drop constraint self_checkin_failures_kind_check;
alter table public.self_checkin_failures add constraint self_checkin_failures_kind_check check (kind in ('emp', 'name', 'device', 'who'));

create function app.close_invites_by(p_org uuid, p_user uuid) returns void
language sql security definer set search_path to 'public', 'pg_temp' as $$
  update public.org_invites i set closed_at = now(), closed_reason = 'revoked'
  where i.org_id = p_org and i.invited_by = p_user and i.accepted_at is null and i.closed_at is null
$$;
revoke all on function app.close_invites_by(uuid, uuid) from public;

-- 之前已經移除或不再是擁有者的人發出、還沒人接受的邀請，一次關掉
update public.org_invites i set closed_at = now(), closed_reason = 'revoked'
  where i.accepted_at is null and i.closed_at is null
    and not exists (select 1 from public.org_members m where m.org_id = i.org_id and m.user_id = i.invited_by and m.role = 'owner');

-- 之前已經到期刪除名單的活動，自訂隊名一起換掉
update public.quiz_games g set
    teams = (select jsonb_agg('第 ' || t.i || ' 隊' order by t.i) from jsonb_array_elements(g.teams) with ordinality as t(v, i)),
    team_state = case when g.team_state ? 'teams' then jsonb_set(g.team_state, '{teams}',
      (select coalesce(jsonb_agg('第 ' || t.i || ' 隊' order by t.i), '[]'::jsonb) from jsonb_array_elements(g.team_state->'teams') with ordinality as t(v, i))) else g.team_state end
  from public.events e
  where e.id = g.event_id and e.purged_at is not null and jsonb_typeof(g.teams) = 'array' and jsonb_array_length(g.teams) > 0;

-- 現在的主控才能做、離線進行時也可以的動作（舞台配對與解除）：先鎖住活動那一列再確認，主控同時換手也不會漏
create function app.live_holder_lock(p_event uuid, p_user uuid, p_device text) returns integer
language plpgsql security definer set search_path to 'public', 'pg_temp' as $$
begin
  perform 1 from public.events e where e.id = p_event and e.org_id = app.live_org(p_event, p_user) for update;
  return app.live_holder(p_event, p_user, p_device, true);
end $$;
revoke all on function app.live_holder_lock(uuid, uuid, text) from public;
grant execute on function app.live_holder_lock(uuid, uuid, text) to fafa_app;

-- 還開著的入口：報到站連結與已配對的舞台。連結不綁個人，知道連結和 PIN 的人都能用，所以人離開時要看得到。只給擁有者。
create function app.org_open_access() returns jsonb
language plpgsql stable security definer set search_path to 'public', 'pg_temp' as $$
declare v_org uuid := app.require_owner();
begin
  return (select coalesce(jsonb_agg(jsonb_build_object('event', x.id, 'name', x.name, 'links', x.links, 'stages', x.stages) order by x.event_date, x.id), '[]'::jsonb)
    from (select e.id, e.name, e.event_date,
        (select coalesce(jsonb_agg(l.id order by l.created_at), '[]'::jsonb) from public.staff_links l where l.event_id = e.id and l.revoked_at is null) as links,
        (select count(*) from public.stage_pairings p where p.event_id = e.id and p.paired_at is not null and p.revoked_at is null) as stages
      from public.events e where e.org_id = v_org and e.status not in ('ended', 'readonly')) x
    where jsonb_array_length(x.links) > 0 or x.stages > 0);
end $$;
revoke all on function app.org_open_access() from public;
grant execute on function app.org_open_access() to fafa_app;

CREATE OR REPLACE FUNCTION app.remove_member(p_user uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_org uuid := app.require_owner();
  v_role text;
begin
  perform app.lock_org(v_org);
  -- 上鎖後再確認一次自己還是擁有者
  v_org := app.require_owner();
  if p_user = app.current_user_id() then raise exception 'fafa:use_leave'; end if;
  select role into v_role from public.org_members where org_id = v_org and user_id = p_user;
  if v_role is null then raise exception 'fafa:member_not_found'; end if;
  delete from public.org_members where org_id = v_org and user_id = p_user;
  perform app.close_invites_for(v_org, p_user);
  perform app.close_invites_by(v_org, p_user);
  insert into public.audit_log (org_id, actor_user_id, action, detail)
    values (v_org, app.current_user_id(), 'member.remove', jsonb_build_object('user_id', p_user, 'role', v_role));
end $function$;

CREATE OR REPLACE FUNCTION app.leave_org()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_org uuid := app.authorized_org();
  v_user uuid := app.current_user_id();
  v_role text;
begin
  if v_org is null then raise exception 'fafa:not_member' using errcode = '42501'; end if;
  perform app.lock_org(v_org);
  select role into v_role from public.org_members where org_id = v_org and user_id = v_user;
  if v_role is null then raise exception 'fafa:not_member' using errcode = '42501'; end if;
  if v_role = 'owner' and (select count(*) from public.org_members where org_id = v_org and role = 'owner') <= 1 then
    raise exception 'fafa:last_owner';
  end if;
  -- 先寫紀錄再離開（離開後就不是成員，寫不進去）
  insert into public.audit_log (org_id, actor_user_id, action, detail)
    values (v_org, v_user, 'member.leave', jsonb_build_object('user_id', v_user, 'role', v_role));
  delete from public.org_members where org_id = v_org and user_id = v_user;
  perform app.close_invites_for(v_org, v_user);
  perform app.close_invites_by(v_org, v_user);
end $function$;

CREATE OR REPLACE FUNCTION app.set_member_role(p_user uuid, p_role text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_org uuid := app.require_owner();
  v_old text;
begin
  if p_role not in ('owner', 'member') then raise exception 'fafa:bad_role'; end if;
  perform app.lock_org(v_org);
  v_org := app.require_owner();
  select role into v_old from public.org_members where org_id = v_org and user_id = p_user;
  if v_old is null then raise exception 'fafa:member_not_found'; end if;
  if v_old = p_role then return; end if;
  if v_old = 'owner' and (select count(*) from public.org_members where org_id = v_org and role = 'owner') <= 1 then
    raise exception 'fafa:last_owner';
  end if;
  -- 一個人只能擁有一個組織
  if p_role = 'owner' and exists (select 1 from public.org_members where user_id = p_user and role = 'owner') then
    raise exception 'fafa:already_owner';
  end if;
  begin
    update public.org_members set role = p_role where org_id = v_org and user_id = p_user;
  exception when unique_violation then
    -- 同一時間他在別處成了擁有者
    raise exception 'fafa:already_owner';
  end;
  if p_role = 'member' then perform app.close_invites_by(v_org, p_user); end if;
  insert into public.audit_log (org_id, actor_user_id, action, detail)
    values (v_org, app.current_user_id(), 'member.role', jsonb_build_object('user_id', p_user, 'from', v_old, 'to', p_role));
end $function$;

CREATE OR REPLACE FUNCTION app.stage_pair_begin(p_event uuid, p_secret_hash text, p_source_hash text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
declare
  e public.events;
  v_code text;
  v_n bigint;
  v_id uuid;
  v_until timestamptz := now() + interval '5 minutes';
begin
  if p_secret_hash is null or p_secret_hash !~ '^[0-9a-f]{64}$' then raise exception 'fafa:bad_option'; end if;
  -- 這個端點不用登入：先不鎖地看一次，活動不存在、已結束就直接回絕，
  -- 不讓外面的人靠一直打這裡去佔住活動那一列的鎖（抽獎、主控切換都要鎖同一列）。
  -- 不存在與已結束回同一個結果：沒經過控台確認的人不該分得出來。
  if not exists (select 1 from public.events x where x.id = p_event and x.status not in ('ended', 'readonly')) then
    raise exception 'fafa:event_not_found';
  end if;
  -- 鎖住活動那一列：同時來的請求排隊，才數得準等待中的數量、配對碼也不會重複
  select * into e from public.events where id = p_event for update;
  if e.id is null or e.status in ('ended', 'readonly') then raise exception 'fafa:event_not_found'; end if;
  -- 沒配對成功的舊紀錄放一天就清掉
  delete from public.stage_pairings p where p.event_id = p_event and p.paired_at is null and p.created_at < now() - interval '1 day';
  -- 等待中的滿了：同一個來源滿 10 組，換掉它最舊的；整場滿 30 組，換掉佔最多的那個來源最舊的。
  -- 不回絕新來的：不然有人一直要配對碼，真正的舞台就要不到。被換掉的那台畫面會自己換一組新的
  update public.stage_pairings p set expires_at = now() where p.id in (
    select x.id from public.stage_pairings x
    where x.event_id = p_event and x.source_hash is not distinct from p_source_hash and app.stage_pair_pending(x)
    order by x.created_at desc, x.id offset 9);
  if (select count(*) from public.stage_pairings p where p.event_id = p_event and app.stage_pair_pending(p)) >= 30 then
    update public.stage_pairings p set expires_at = now() where p.id = (
      select x.id from (select y.id, y.created_at, count(*) over (partition by y.source_hash) as n
        from public.stage_pairings y where y.event_id = p_event and app.stage_pair_pending(y)) x
      order by x.n desc, x.created_at, x.id limit 1);
  end if;
  loop
    -- 6 碼數字：取 4 個亂數位元組，超出整除範圍的丟掉重取（每個數字機率一樣）
    v_n := ('x' || encode(gen_random_bytes(4), 'hex'))::bit(32)::bigint;
    continue when v_n >= 4294000000;
    v_code := lpad((v_n % 1000000)::text, 6, '0');
    exit when not exists (select 1 from public.stage_pairings p
      where p.event_id = p_event and p.code_hash = app.device_hash(p_event::text || ':' || v_code) and app.stage_pair_pending(p));
  end loop;
  insert into public.stage_pairings (org_id, event_id, code_hash, secret_hash, source_hash, expires_at)
    values (e.org_id, p_event, app.device_hash(p_event::text || ':' || v_code), p_secret_hash, p_source_hash, v_until)
    returning id into v_id;
  return jsonb_build_object('id', v_id, 'code', v_code, 'until', v_until);
end $function$;

CREATE OR REPLACE FUNCTION app.self_checkin(p_code text, p_emp text, p_name text, p_device text, p_id uuid, p_pass_ok boolean, p_verify text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
declare
  e public.events;
  g record;
  v_emp text := app.norm_employee_no(left(coalesce(p_emp, ''), 60));
  v_name text := app.norm_key(left(coalesce(p_name, ''), 120));
  v_code text := app.norm_employee_no(left(coalesce(p_verify, ''), 40));
  v_by_name boolean := v_emp is null and v_name <> '' and v_code is not null;
  v_secret bytea;
  v_hash bytea;
  v_hits uuid[];
  v_keys bytea[];
  v_kinds text[] := array['device', case when v_by_name then 'name' else 'emp' end];
  -- 帶員工編號時，姓名也算一筆：只知道姓名的人不能換手機一直試員工編號
  v_who boolean := v_emp is not null and v_name <> '';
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

  v_secret := app.verify_secret(e.id);
  v_hash := app.verify_hash(v_secret, v_code);
  v_keys := array[digest('device:' || p_device, 'sha256'),
                  -- 姓名比較好猜，雜湊加上活動的金鑰
                  case when v_by_name then hmac(convert_to('fafa-self-name:' || v_name, 'UTF8'), v_secret, 'sha256')
                       else digest('emp:' || coalesce(v_emp, ''), 'sha256') end];
  if v_who then
    v_kinds := v_kinds || 'who'::text;
    v_keys := v_keys || hmac(convert_to('fafa-self-who:' || v_name, 'UTF8'), v_secret, 'sha256');
  end if;
  -- 同一支手機、同一個員工編號（或姓名）的嘗試一次只處理一個：同時送很多個也不能多猜。鎖照數字大小拿，不會互相卡死。
  select array_agg(k order by k) into v_locks
    from unnest(array[hashtextextended(e.id::text || ':d:' || p_device, 0),
                      hashtextextended(e.id::text || case when v_by_name then ':n:' || v_name else ':e:' || coalesce(v_emp, '') end, 0),
                      case when v_who then hashtextextended(e.id::text || ':w:' || v_name, 0) end]) as t(k) where k is not null;
  for i in 1..cardinality(v_locks) loop perform pg_advisory_xact_lock(v_locks[i]); end loop;

  -- 有人灌了大量假的嘗試：在比對之前就擋下（比對之後才擋的話，等於可以不限次數地猜）
  perform app.self_failures_sweep();
  if (select count(*) from (select 1 from public.self_checkin_failures f where f.event_id = e.id limit 20000) x) >= 20000 then
    return jsonb_build_object('status', 'locked', 'retryAfter', 60);
  end if;

  select max(f.locked_until) into v_until from public.self_checkin_failures f
    where f.event_id = e.id and f.locked_until > now()
      and ((f.kind = 'device' and f.key_hash = v_keys[1]) or (f.kind = v_kinds[2] and f.key_hash = v_keys[2]) or (v_who and f.kind = 'who' and f.key_hash = v_keys[3]));
  if v_until is not null then
    return jsonb_build_object('status', 'locked', 'retryAfter', greatest(1, ceil(extract(epoch from v_until - now()))::integer));
  end if;

  if v_emp is not null and (v_name <> '' or v_code is not null) then
    select a.id into v_attendee from public.attendees a
      where a.event_id = e.id and a.employee_no = v_emp and (v_name = '' or app.norm_key(a.name) = v_name)
        and (v_code is null or exists (select 1 from public.attendee_verify_codes v where v.attendee_id = a.id and v.code_hash = v_hash))
      for update of a;
  elsif v_by_name then
    -- 剛好一個人符合才算；寫入時不收姓名和驗證碼都一樣的兩個人，這裡再擋一次
    select array_agg(x.id) into v_hits from (
      select a.id from public.attendees a
      where a.event_id = e.id and app.norm_key(a.name) = v_name
        and exists (select 1 from public.attendee_verify_codes v where v.attendee_id = a.id and v.code_hash = v_hash)
      limit 2) x;
    if cardinality(v_hits) = 1 then
      select a.id into v_attendee from public.attendees a where a.id = v_hits[1] for update of a;
    end if;
  end if;

  if v_attendee is null then
    for i in 1..cardinality(v_kinds) loop
      select * into v_fail from public.self_checkin_failures where event_id = e.id and kind = v_kinds[i] and key_hash = v_keys[i];
      -- 暫停過了就重新算；放超過 10 分鐘的也不算「連續」
      v_n := case when not found or v_fail.locked_until is not null or v_fail.updated_at < now() - interval '10 minutes'
                  then 1 else v_fail.failures + 1 end;
      insert into public.self_checkin_failures (event_id, org_id, kind, key_hash, failures, locked_until, updated_at)
        values (e.id, e.org_id, v_kinds[i], v_keys[i], v_n, case when v_n >= case when v_kinds[i] = 'who' then 10 else 5 end then now() + interval '1 minute' end, now())
      on conflict (event_id, kind, key_hash) do update
        set failures = excluded.failures, locked_until = excluded.locked_until, updated_at = excluded.updated_at;
      -- 姓名那一筆 10 次才暫停：同名的人各自打錯幾次不會互相卡住
      v_worst := greatest(v_worst, case when v_kinds[i] = 'who' then v_n - 5 else v_n end);
    end loop;
    if v_worst >= 5 then return jsonb_build_object('status', 'locked', 'retryAfter', 60); end if;
    return jsonb_build_object('status', 'mismatch', 'left', 5 - v_worst);
  end if;

  -- 姓名那一筆成功也不清：同名的人可以用自己的驗證碼報到，把猜別人的次數歸零。留著自然過期（10 分鐘）。
  -- 員工編號只對到一個人，照舊清掉
  delete from public.self_checkin_failures
    where event_id = e.id and ((kind = 'device' and key_hash = v_keys[1]) or (kind = 'emp' and not v_by_name and key_hash = v_keys[2]));
  return app.self_checkin_done(e, v_attendee, p_id);
end $function$;

CREATE OR REPLACE FUNCTION app.purge_event(p_event uuid, p_kind text, p_actor uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
  -- 出場頁有姓名與照片
  delete from public.intros where event_id = p_event;
  -- 座位圖可能印著姓名（主視覺的 logo、背景留著）
  delete from public.event_assets where event_id = p_event and kind = 'seatmap';
  -- 自訂的隊名可能是人名：換成第幾隊
  update public.quiz_games g set
      teams = (select jsonb_agg('第 ' || t.i || ' 隊' order by t.i) from jsonb_array_elements(g.teams) with ordinality as t(v, i)),
      team_state = case when g.team_state ? 'teams' then jsonb_set(g.team_state, '{teams}',
        (select coalesce(jsonb_agg('第 ' || t.i || ' 隊' order by t.i), '[]'::jsonb) from jsonb_array_elements(g.team_state->'teams') with ordinality as t(v, i))) else g.team_state end
    where g.event_id = p_event and jsonb_typeof(g.teams) = 'array' and jsonb_array_length(g.teams) > 0;
  update public.events set purged_at = now(), status = 'readonly' where id = p_event;
  perform app.room_wipe_add(v_wipe);
  insert into public.deletion_log (org_id, event_id, event_name, kind, counts, actor_user_id)
    values (e.org_id, e.id, e.name, p_kind, c, p_actor);
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (e.org_id, e.id, p_actor, 'data.purge', c || jsonb_build_object('kind', p_kind));
  return jsonb_build_object('counts', c, 'wipe', v_wipe);
end $function$;
