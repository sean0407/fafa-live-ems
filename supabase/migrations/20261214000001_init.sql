-- 發發互動 FaFa Live：第一個 migration（T01 的最小資料模型）
-- 規則：每張有客戶資料的表都有 org_id；應用程式用權限受限的角色 fafa_app 連線，
-- 每筆交易開頭以 set_config(..., true) 設定目前的組織與使用者（只在交易內有效）。

create extension if not exists pgcrypto;

-- 應用程式角色：不能略過資料列權限。這裡建成不能登入；
-- 測試與正式環境部署時用密鑰另外設定登入密碼，本機密碼放在 supabase/seed.sql。
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'fafa_app') then
    create role fafa_app nologin nobypassrls;
  end if;
end $$;

create schema if not exists app;
grant usage on schema app to fafa_app;
grant usage on schema public to fafa_app;

create or replace function app.current_org() returns uuid
language sql stable as $$
  select nullif(current_setting('app.org_id', true), '')::uuid
$$;

create or replace function app.current_user_id() returns uuid
language sql stable as $$
  select nullif(current_setting('app.user_id', true), '')::uuid
$$;

-- 組織與成員 ------------------------------------------------------------
create table public.orgs (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(name) between 1 and 100),
  created_at timestamptz not null default now()
);

create table public.org_members (
  org_id uuid not null references public.orgs(id) on delete cascade,
  user_id uuid not null,
  role text not null check (role in ('owner', 'member')),
  created_at timestamptz not null default now(),
  primary key (org_id, user_id)
);
create index org_members_user_idx on public.org_members(user_id);

-- 活動 ------------------------------------------------------------------
create table public.events (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  code text not null unique check (code ~ '^[a-z0-9]{6,12}$'),
  name text not null check (length(name) between 1 and 100),
  event_date date not null,
  status text not null default 'draft'
    check (status in ('draft', 'checkin_open', 'live', 'ended', 'readonly')),
  control_epoch integer not null default 0,
  created_at timestamptz not null default now()
);
create index events_org_idx on public.events(org_id);

-- 每場活動的簽章金鑰：應用程式角色不能直接讀，只能透過下面的函式使用。
create table public.event_secrets (
  event_id uuid primary key references public.events(id) on delete cascade,
  secret bytea not null default gen_random_bytes(32)
);

-- 參加者 ----------------------------------------------------------------
create table public.attendees (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  event_id uuid not null references public.events(id) on delete cascade,
  short_id integer not null,
  employee_no text,
  name text not null check (length(name) between 1 and 100),
  department text,
  table_label text,
  category text not null default 'employee'
    check (category in ('employee', 'family', 'vendor', 'guest')),
  code_version integer not null default 1,
  source text not null default 'import' check (source in ('import', 'walk_in')),
  created_at timestamptz not null default now(),
  unique (event_id, short_id),
  unique (event_id, employee_no)
);
create index attendees_event_idx on public.attendees(event_id);

-- 操作紀錄（不含個資）--------------------------------------------------
create table public.audit_log (
  id bigint generated always as identity primary key,
  org_id uuid not null references public.orgs(id) on delete cascade,
  event_id uuid references public.events(id) on delete cascade,
  actor_user_id uuid,
  action text not null,
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index audit_log_org_idx on public.audit_log(org_id, created_at);

-- 資料分類表：每張資料表有沒有個資、保存到什麼時候（AC-PLT-06）------------
create table public.data_registry (
  table_name text primary key,
  has_personal_data boolean not null,
  retention text not null
);
insert into public.data_registry (table_name, has_personal_data, retention) values
  ('orgs', false, '組織存在期間'),
  ('org_members', false, '成員存在期間'),
  ('events', false, '長期保留（不含個資）'),
  ('event_secrets', false, '與活動相同'),
  ('attendees', true, '活動日後 90 天'),
  ('audit_log', false, '長期保留（不含個資）'),
  ('data_registry', false, '系統設定');

-- 權限 ------------------------------------------------------------------
alter table public.orgs enable row level security;
alter table public.org_members enable row level security;
alter table public.events enable row level security;
alter table public.event_secrets enable row level security;
alter table public.attendees enable row level security;
alter table public.audit_log enable row level security;
alter table public.data_registry enable row level security;

-- 這個系統不經由 Supabase 的資料 API 讀寫資料：公開金鑰與登入者的權限全部收回，
-- 之後新增的資料表也一樣。所有存取都走 Worker 與 fafa_app。
revoke all on all tables in schema public from anon, authenticated;
revoke all on all functions in schema app from public, anon, authenticated;
grant execute on function app.current_org(), app.current_user_id() to fafa_app;
alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges for role postgres in schema public revoke all on tables from anon, authenticated;

-- 組織與成員只能經由 app.create_org() 建立（T04 再加邀請成員）。
grant select on public.orgs to fafa_app;
grant select on public.org_members to fafa_app;
grant select, insert, update on public.events to fafa_app;
grant select, insert, update on public.attendees to fafa_app;
grant select, insert on public.audit_log to fafa_app;
grant select on public.data_registry to fafa_app;
grant usage on all sequences in schema public to fafa_app;

-- 使用者能看到自己所屬的組織。
create policy orgs_member_read on public.orgs for select to fafa_app
  using (id = app.current_org()
         or exists (select 1 from public.org_members m
                    where m.org_id = orgs.id and m.user_id = app.current_user_id()));

create policy members_read on public.org_members for select to fafa_app
  using (user_id = app.current_user_id() or org_id = app.current_org());
create policy registry_read on public.data_registry for select to fafa_app using (true);

create policy events_org on public.events for all to fafa_app
  using (org_id = app.current_org()) with check (org_id = app.current_org());
create policy attendees_org on public.attendees for all to fafa_app
  using (org_id = app.current_org()) with check (org_id = app.current_org());
create policy audit_org_read on public.audit_log for select to fafa_app
  using (org_id = app.current_org());
create policy audit_org_insert on public.audit_log for insert to fafa_app
  with check (org_id = app.current_org());

-- 依活動代碼找活動，給參加者與報到站用（只回傳不含個資的欄位）。
create or replace function app.event_by_code(p_code text)
returns table (id uuid, org_id uuid, name text, status text)
language sql stable security definer set search_path = public as $$
  select e.id, e.org_id, e.name, e.status from public.events e where e.code = p_code
$$;
revoke all on function app.event_by_code(text) from public;
grant execute on function app.event_by_code(text) to fafa_app;

-- 建立組織，並把建立者設為擁有者。組織編號由資料庫產生，呼叫者無法指定既有的組織。
create or replace function app.create_org(p_name text)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_user uuid := app.current_user_id();
  v_org uuid;
begin
  if v_user is null then
    raise exception 'not signed in' using errcode = '42501';
  end if;
  insert into public.orgs (name) values (p_name) returning id into v_org;
  insert into public.org_members (org_id, user_id, role) values (v_org, v_user, 'owner');
  insert into public.audit_log (org_id, actor_user_id, action) values (v_org, v_user, 'org.create');
  return v_org;
end $$;
revoke all on function app.create_org(text) from public;
grant execute on function app.create_org(text) to fafa_app;

-- 主辦取得自己組織的活動金鑰（用來產生個人連結）。不是自己組織的活動回傳 null。
create or replace function app.event_secret_in_org(p_event_id uuid)
returns bytea
language sql stable security definer set search_path = public as $$
  select s.secret from public.event_secrets s
  join public.events e on e.id = s.event_id
  where s.event_id = p_event_id and e.org_id = app.current_org()
$$;
revoke all on function app.event_secret_in_org(uuid) from public;
grant execute on function app.event_secret_in_org(uuid) to fafa_app;

-- 建立活動時一併建立金鑰。
create or replace function app.create_event_secret() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.event_secrets (event_id) values (new.id);
  return new;
end $$;
create trigger events_secret after insert on public.events
  for each row execute function app.create_event_secret();

-- 參加者用個人碼換身分：簽章在資料庫內驗證，活動金鑰不離開資料庫。
-- 簽章 = HMAC-SHA256(活動金鑰, "短編號.版本") 的 base64url 前 12 字（與 packages/core/src/codes.ts 相同）。
-- 比對前先各自取雜湊，避免逐字比較洩漏時間差。簽章不對回傳零筆。
create or replace function app.attendee_session(p_event_code text, p_short_id integer, p_sig text)
returns table (event_id uuid, event_name text, attendee_id uuid, attendee_name text, table_label text)
language sql stable security definer set search_path = public, extensions as $$
  select e.id, e.name, a.id, a.name, a.table_label
  from public.events e
  join public.event_secrets s on s.event_id = e.id
  join public.attendees a on a.event_id = e.id and a.short_id = p_short_id
  where e.code = p_event_code
    and digest(p_sig, 'sha256') = digest(
      substr(translate(encode(hmac(convert_to(a.short_id::text || '.' || a.code_version::text, 'UTF8'),
                                    s.secret, 'sha256'), 'base64'), '+/', '-_'), 1, 12),
      'sha256')
$$;
revoke all on function app.attendee_session(text, integer, text) from public;
grant execute on function app.attendee_session(text, integer, text) to fafa_app;
