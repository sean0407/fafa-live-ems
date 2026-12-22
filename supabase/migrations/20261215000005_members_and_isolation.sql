-- T04：成員邀請與移除、組織隔離的第二層防線、操作紀錄防偽造。
--
-- 組織隔離原本只看交易裡設定的「目前組織」（由 Worker 依登入者決定）。這裡加上第二層：
-- 資料庫自己確認「目前使用者是目前組織的成員」才放行。Worker 就算帶錯組織，也讀寫不到別家的資料。
-- 回復方式：照 20261214000001_init.sql 重建舊的政策、app.create_org 與 app.event_secret_in_org，還給 fafa_app 對 audit_log 的 insert，
-- 刪掉這裡新增的函式、org_invites、三個約束（events_id_org_key、attendees_event_org_fkey、audit_log_event_org_fkey）與 org_members_one_owner_idx。

-- 目前使用者在目前組織的身分 -------------------------------------------------
create function app.authorized_org() returns uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select m.org_id from public.org_members m
  where m.org_id = app.current_org() and m.user_id = app.current_user_id()
$$;

create function app.authorized_role() returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select m.role from public.org_members m
  where m.org_id = app.current_org() and m.user_id = app.current_user_id()
$$;

revoke all on function app.authorized_org(), app.authorized_role() from public, anon, authenticated;
grant execute on function app.authorized_org(), app.authorized_role() to fafa_app;

-- 政策改成要通過成員檢查（用子查詢包起來，每句查詢只算一次）---------------------
drop policy orgs_member_read on public.orgs;
create policy orgs_member_read on public.orgs for select to fafa_app
  using (exists (select 1 from public.org_members m
                 where m.org_id = orgs.id and m.user_id = app.current_user_id()));

drop policy members_read on public.org_members;
create policy members_read on public.org_members for select to fafa_app
  using (user_id = app.current_user_id() or org_id = (select app.authorized_org()));

drop policy events_org on public.events;
create policy events_org on public.events for all to fafa_app
  using (org_id = (select app.authorized_org())) with check (org_id = (select app.authorized_org()));

drop policy attendees_org on public.attendees;
create policy attendees_org on public.attendees for all to fafa_app
  using (org_id = (select app.authorized_org())) with check (org_id = (select app.authorized_org()));

-- 操作紀錄只有擁有者能看（裡面有所有成員的動作）；應用程式不能直接寫入，只能經由下面的函式。
drop policy audit_org_read on public.audit_log;
create policy audit_org_read on public.audit_log for select to fafa_app
  using (org_id = (select app.authorized_org()) and (select app.authorized_role()) = 'owner');
drop policy audit_org_insert on public.audit_log;
revoke insert on public.audit_log from fafa_app;

-- 資料庫自己保證「活動與它底下的資料屬於同一個組織」（外鍵檢查不受資料列權限限制，所以要寫在外鍵裡）。
alter table public.events add constraint events_id_org_key unique (id, org_id);
alter table public.attendees add constraint attendees_event_org_fkey
  foreign key (event_id, org_id) references public.events(id, org_id) on delete cascade;
alter table public.audit_log add constraint audit_log_event_org_fkey
  foreign key (event_id, org_id) references public.events(id, org_id) on delete cascade;

-- 一個人只能擁有一個組織：由資料庫保證，同時操作也擋得住。
create unique index org_members_one_owner_idx on public.org_members(user_id) where role = 'owner';

create or replace function app.event_secret_in_org(p_event_id uuid)
returns bytea
language sql stable security definer set search_path = public, pg_temp as $$
  select s.secret from public.event_secrets s
  join public.events e on e.id = s.event_id
  where s.event_id = p_event_id and e.org_id = app.authorized_org()
$$;

-- 一個人只能擁有一個組織（可以被邀請加入別的組織）。
create or replace function app.create_org(p_name text)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_user uuid := app.current_user_id();
  v_org uuid;
begin
  if v_user is null then
    raise exception 'fafa:not_signed_in' using errcode = '42501';
  end if;
  -- 同一個人同時送兩次時只會成功一次
  perform pg_advisory_xact_lock(hashtextextended('fafa:create_org:' || v_user::text, 0));
  if exists (select 1 from public.org_members where user_id = v_user and role = 'owner') then
    raise exception 'fafa:already_owner';
  end if;
  insert into public.orgs (name) values (p_name) returning id into v_org;
  begin
    insert into public.org_members (org_id, user_id, role) values (v_org, v_user, 'owner');
  exception when unique_violation then
    -- 同一時間別的組織把他設成擁有者
    raise exception 'fafa:already_owner';
  end;
  insert into public.audit_log (org_id, actor_user_id, action) values (v_org, v_user, 'org.create');
  return v_org;
end $$;

-- 邀請 ------------------------------------------------------------------------
-- 不寄信：擁有者登記對方的 Email，對方用同一個 Email 登入（登入時已驗證信箱）後看到邀請並接受。
create table public.org_invites (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  email text not null check (email = lower(email) and email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' and length(email) <= 254),
  invited_by uuid not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '14 days',
  accepted_at timestamptz,
  closed_at timestamptz,
  closed_reason text check (closed_reason in ('revoked', 'declined'))
);
create unique index org_invites_pending_idx on public.org_invites(org_id, email)
  where accepted_at is null and closed_at is null;
create index org_invites_email_idx on public.org_invites(email);
alter table public.org_invites enable row level security;
revoke all on public.org_invites from anon, authenticated;
grant select on public.org_invites to fafa_app;
-- 組織的擁有者看得到自己組織的邀請；受邀的人經由 app.my_invites() 看。
create policy invites_owner_read on public.org_invites for select to fafa_app
  using (org_id = (select app.authorized_org()) and (select app.authorized_role()) = 'owner');

insert into public.data_registry (table_name, has_personal_data, retention) values
  ('org_invites', true, '接受、撤回或到期後 30 天（含受邀者的 Email）');

-- 目前使用者已驗證的 Email（Supabase Auth 的資料表；應用程式角色不能直接讀）。
create function app.current_user_email() returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select lower(u.email) from auth.users u
  where u.id = app.current_user_id() and u.email_confirmed_at is not null
$$;
revoke all on function app.current_user_email() from public, anon, authenticated;

create function app.require_owner() returns uuid
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.authorized_org();
begin
  if v_org is null then raise exception 'fafa:not_member' using errcode = '42501'; end if;
  if app.authorized_role() <> 'owner' then raise exception 'fafa:not_owner' using errcode = '42501'; end if;
  return v_org;
end $$;
revoke all on function app.require_owner() from public, anon, authenticated;

-- 異動成員或邀請時鎖住這個組織：邀請、接受、移除、離開、改角色一次只做一件，
-- 不會出現「剛移除又被舊邀請加回來」或「兩個人互相移除後沒有擁有者」。
create function app.lock_org(p_org uuid) returns void
language sql security definer set search_path = public, pg_temp as $$
  select pg_advisory_xact_lock(hashtextextended('fafa:org_members:' || p_org::text, 0))
$$;
revoke all on function app.lock_org(uuid) from public, anon, authenticated;

-- 把某個人在這個組織還沒接受的邀請關掉（移除或離開時用，免得他拿舊邀請再加入）。
create function app.close_invites_for(p_org uuid, p_user uuid) returns void
language sql security definer set search_path = public, pg_temp as $$
  update public.org_invites i set closed_at = now(), closed_reason = 'revoked'
  from auth.users u
  where u.id = p_user and i.org_id = p_org and i.email = lower(u.email)
    and i.accepted_at is null and i.closed_at is null
$$;
revoke all on function app.close_invites_for(uuid, uuid) from public, anon, authenticated;

create function app.invite_member(p_email text) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.require_owner();
  v_email text := lower(btrim(p_email));
  v_id uuid;
begin
  if v_email is null or v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' or length(v_email) > 254 then
    raise exception 'fafa:bad_email';
  end if;
  perform app.lock_org(v_org);
  v_org := app.require_owner();
  if exists (select 1 from public.org_members m join auth.users u on u.id = m.user_id
             where m.org_id = v_org and lower(u.email) = v_email) then
    raise exception 'fafa:already_member';
  end if;
  -- 同一個 Email 的舊邀請（含已到期的）先關掉，再開新的
  update public.org_invites set closed_at = now(), closed_reason = 'revoked'
    where org_id = v_org and email = v_email and accepted_at is null and closed_at is null;
  if (select count(*) from public.org_invites
      where org_id = v_org and accepted_at is null and closed_at is null and expires_at > now()) >= 50 then
    raise exception 'fafa:too_many_invites';
  end if;
  insert into public.org_invites (org_id, email, invited_by) values (v_org, v_email, app.current_user_id())
    returning id into v_id;
  insert into public.audit_log (org_id, actor_user_id, action, detail)
    values (v_org, app.current_user_id(), 'member.invite', jsonb_build_object('invite_id', v_id));
  return v_id;
end $$;

create function app.revoke_invite(p_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.require_owner();
begin
  update public.org_invites set closed_at = now(), closed_reason = 'revoked'
    where id = p_id and org_id = v_org and accepted_at is null and closed_at is null;
  if not found then raise exception 'fafa:invite_not_found'; end if;
  insert into public.audit_log (org_id, actor_user_id, action, detail)
    values (v_org, app.current_user_id(), 'member.invite_revoke', jsonb_build_object('invite_id', p_id));
end $$;

-- 給受邀的人看：還有效、Email 與自己已驗證的 Email 相同的邀請。
create function app.my_invites()
returns table (id uuid, org_id uuid, org_name text, expires_at timestamptz)
language sql stable security definer set search_path = public, pg_temp as $$
  select i.id, i.org_id, o.name, i.expires_at
  from public.org_invites i join public.orgs o on o.id = i.org_id
  where i.email = app.current_user_email()
    and i.accepted_at is null and i.closed_at is null and i.expires_at > now()
  order by i.created_at
$$;

create function app.accept_invite(p_id uuid) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_user uuid := app.current_user_id();
  v_email text := app.current_user_email();
  v_org uuid;
  v_joined boolean;
begin
  select org_id into v_org from public.org_invites
    where id = p_id and email = v_email and accepted_at is null and closed_at is null and expires_at > now();
  if v_org is null then raise exception 'fafa:invite_not_found'; end if;
  perform app.lock_org(v_org);
  -- 上鎖後再確認一次：等鎖的時候邀請可能已經被撤回或用掉，帳號的信箱也可能換了（所以重新讀，不用上面那個值）
  update public.org_invites set accepted_at = now()
    where id = p_id and org_id = v_org and email = app.current_user_email()
      and accepted_at is null and closed_at is null and expires_at > now();
  if not found then raise exception 'fafa:invite_not_found'; end if;
  insert into public.org_members (org_id, user_id, role) values (v_org, v_user, 'member')
    on conflict (org_id, user_id) do nothing;
  v_joined := found;
  -- 這個人在這個組織的其他邀請一併關掉
  perform app.close_invites_for(v_org, v_user);
  if v_joined then
    insert into public.audit_log (org_id, actor_user_id, action, detail)
      values (v_org, v_user, 'member.join', jsonb_build_object('invite_id', p_id, 'user_id', v_user));
  end if;
  return v_org;
end $$;

create function app.decline_invite(p_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid;
begin
  update public.org_invites set closed_at = now(), closed_reason = 'declined'
    where id = p_id and email = app.current_user_email()
      and accepted_at is null and closed_at is null
    returning org_id into v_org;
  if v_org is null then raise exception 'fafa:invite_not_found'; end if;
  insert into public.audit_log (org_id, actor_user_id, action, detail)
    values (v_org, app.current_user_id(), 'member.invite_decline', jsonb_build_object('invite_id', p_id));
end $$;

-- 成員 ------------------------------------------------------------------------
create function app.org_member_list()
returns table (user_id uuid, email text, role text, created_at timestamptz)
language sql stable security definer set search_path = public, pg_temp as $$
  select m.user_id, u.email::text, m.role, m.created_at
  from public.org_members m left join auth.users u on u.id = m.user_id
  where m.org_id = app.authorized_org()
  order by m.created_at
$$;

create function app.remove_member(p_user uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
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
  insert into public.audit_log (org_id, actor_user_id, action, detail)
    values (v_org, app.current_user_id(), 'member.remove', jsonb_build_object('user_id', p_user, 'role', v_role));
end $$;

create function app.set_member_role(p_user uuid, p_role text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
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
  insert into public.audit_log (org_id, actor_user_id, action, detail)
    values (v_org, app.current_user_id(), 'member.role', jsonb_build_object('user_id', p_user, 'from', v_old, 'to', p_role));
end $$;

create function app.leave_org() returns void
language plpgsql security definer set search_path = public, pg_temp as $$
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
end $$;

-- 操作紀錄：只給擁有者。紀錄本身只存編號、不存個資；顯示時附上 Email，
-- 但只附「現在還是這個組織成員」的人的：已經離開的人之後換了信箱，不該被原組織看到。
create function app.audit_list(p_event uuid, p_before bigint, p_limit integer)
returns table (id bigint, created_at timestamptz, action text, detail jsonb, event_id uuid,
               actor_user_id uuid, actor_email text, target_user_id uuid, target_email text)
language sql stable security definer set search_path = public, pg_temp as $$
  select a.id, a.created_at, a.action, a.detail, a.event_id,
         a.actor_user_id, au.email::text,
         t.target, tu.email::text
  from public.audit_log a
  left join lateral (
    select case when a.detail->>'user_id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                then (a.detail->>'user_id')::uuid end as target
  ) t on true
  left join public.org_members am on am.org_id = a.org_id and am.user_id = a.actor_user_id
  left join auth.users au on au.id = am.user_id
  left join public.org_members tm on tm.org_id = a.org_id and tm.user_id = t.target
  left join auth.users tu on tu.id = tm.user_id
  where a.org_id = app.authorized_org() and app.authorized_role() = 'owner'
    and (p_event is null or a.event_id = p_event)
    and (p_before is null or a.id < p_before)
  order by a.id desc
  limit least(greatest(coalesce(p_limit, 100), 1), 5000)
$$;

-- 應用程式寫操作紀錄的唯一入口：操作人、組織、時間由資料庫決定，動作限定在清單內，
-- 活動必須屬於目前組織。成員異動的紀錄由上面各個函式自己寫，不走這裡。
create function app.audit_write(p_action text, p_event uuid, p_detail jsonb) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.authorized_org();
begin
  if v_org is null then raise exception 'fafa:not_member' using errcode = '42501'; end if;
  if p_action not in ('event.create', 'audit.export') then raise exception 'fafa:bad_action'; end if;
  if p_event is not null and not exists (select 1 from public.events where id = p_event and org_id = v_org) then
    raise exception 'fafa:event_not_found';
  end if;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), p_action, coalesce(p_detail, '{}'::jsonb));
end $$;

-- 給房間物件用：這幾個人裡面，誰現在還是這場活動所屬組織的成員。
-- 房間每 30 秒問一次，被移除的人就算通知沒送到，開著的控台也會在 1 分鐘內被切斷。
-- 這是組織隔離的一個明講的例外：它不看「目前使用者」（房間物件代表的是整場活動，不是某個人），
-- 所以只回答「問到的人裡誰是成員」，不回傳其他任何資料；呼叫端（room.ts）只會拿已驗證憑證裡的活動與使用者來問。
create function app.event_members(p_event_id uuid, p_users uuid[]) returns setof uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select m.user_id from public.events e
  join public.org_members m on m.org_id = e.org_id
  where e.id = p_event_id and m.user_id = any(p_users)
$$;

revoke all on function
  app.invite_member(text), app.revoke_invite(uuid), app.my_invites(), app.accept_invite(uuid), app.decline_invite(uuid),
  app.org_member_list(), app.remove_member(uuid), app.set_member_role(uuid, text), app.leave_org(),
  app.audit_list(uuid, bigint, integer), app.audit_write(text, uuid, jsonb), app.event_members(uuid, uuid[])
  from public, anon, authenticated;
grant execute on function
  app.invite_member(text), app.revoke_invite(uuid), app.my_invites(), app.accept_invite(uuid), app.decline_invite(uuid),
  app.org_member_list(), app.remove_member(uuid), app.set_member_role(uuid, text), app.leave_org(),
  app.audit_list(uuid, bigint, integer), app.audit_write(text, uuid, jsonb), app.event_members(uuid, uuid[])
  to fafa_app;

-- 操作紀錄只增不改：不給 update、delete；truncate 也收回。
revoke update, delete, truncate on public.audit_log from fafa_app;

-- 新函式預設會開放給所有人執行（PostgreSQL 的全域預設，schema 層級收不回來），所以每個函式都要明確 revoke；
-- apps/api/test/members.test.ts 會檢查 app 底下沒有任何函式開放給公開金鑰或一般登入者。
revoke all on function app.create_event_secret() from public, anon, authenticated;

-- 控台與舞台只知道活動編號：查這場活動屬於哪個組織，而且只有該組織的成員查得到。
create function app.my_event_org(p_event_id uuid) returns uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select e.org_id from public.events e
  join public.org_members m on m.org_id = e.org_id and m.user_id = app.current_user_id()
  where e.id = p_event_id
$$;
revoke all on function app.my_event_org(uuid) from public, anon, authenticated;
grant execute on function app.my_event_org(uuid) to fafa_app;
