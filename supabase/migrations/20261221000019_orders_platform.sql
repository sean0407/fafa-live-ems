-- T18：價格表、訂單與匯款開通、使用期限、平台後台。
--
-- * 金額在資料庫算（app.order_price），和 packages/core 的 pricing.ts 是同一套規則；API 測試逐一比對兩邊。
-- * 只有平台管理員（platform_admins，只能直接在資料庫維護）能確認收款、設定組織折扣、開放人數級距。
-- * 開通、級距上限、唯讀只能經由這裡的函式改（應用程式角色對 events 只有幾個欄位的寫入權）。
-- * 開通時把使用期限（活動日後第 7 天結束，台北時間）存進 events.usable_until；之後改活動日期不會延長。
--   到期由每分鐘的排程轉成唯讀（app.expire_events），彩排分身跟著正式活動。
--
-- 回滾（都還沒有正式資料時），依序：
-- 1. 刪掉這裡新增的函式：order_price、order_create、order_report、order_cancel、price_tiers_public、is_platform_admin、
--    platform_check、platform_orgs、platform_events、platform_orders、platform_tiers、platform_set_discount、
--    platform_confirm、platform_cancel、platform_tier_set、expire_events、expire_events_now、usable_until、platform_log。
--    live_gate、room_gate、rehearsal_end 換回 20261217000015 的版本。
-- 2. 刪掉 orders、price_tiers、platform_admins、platform_audit 四張表與 data_registry 裡的四列，再刪 orgs.discount、events.usable_until 欄位。

-- 平台管理員 -----------------------------------------------------------------
create table public.platform_admins (
  user_id uuid primary key,
  note text,
  created_at timestamptz not null default now()
);

-- 平台管理員的操作（開放級距、組織折扣、確認收款）。組織那邊的操作紀錄另外也會寫一筆。
create table public.platform_audit (
  id bigint generated always as identity primary key,
  actor_user_id uuid not null,
  action text not null,
  org_id uuid,
  target text,
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

-- 人數級距：人數與價格和 core 的 TIERS 一樣；open 由平台管理員開，開的時候要填驗證依據（AC-PLT-14）
create table public.price_tiers (
  key text primary key check (key in ('t100', 't300', 't500', 't1000', 't2000', 't3000')),
  max_people integer not null,
  price integer not null,
  open boolean not null default false,
  report text,
  rehearsal_date date,
  changed_by uuid,
  changed_at timestamptz,
  check (not open or (report is not null and rehearsal_date is not null))
);
insert into public.price_tiers (key, max_people, price) values
  ('t100', 100, 6800), ('t300', 300, 12800), ('t500', 500, 18800),
  ('t1000', 1000, 28800), ('t2000', 2000, 42800), ('t3000', 3000, 58800);

alter table public.orgs add column discount text not null default 'none' check (discount in ('none', 'five', 'ten'));

create table public.orders (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  event_id uuid not null,
  tier text not null references public.price_tiers(key),
  people integer not null,
  addons text[] not null default '{}',
  base_price integer not null,
  discount text check (discount in ('early', 'five', 'ten')),
  rate numeric(3, 2) not null,
  session_fee integer not null,
  addon_total integer not null,
  total integer not null,
  status text not null default 'pending' check (status in ('pending', 'reported', 'paid', 'cancelled')),
  transfer_last5 text check (transfer_last5 ~ '^[0-9]{5}$'),
  reported_at timestamptz,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  confirmed_by uuid,
  confirmed_at timestamptz,
  cancelled_at timestamptz,
  foreign key (event_id, org_id) references public.events(id, org_id) on delete cascade
);
-- 一場活動同時只有一張還沒付款的訂單，付過款的也只有一張
create unique index orders_open_idx on public.orders(event_id) where status in ('pending', 'reported');
create unique index orders_paid_idx on public.orders(event_id) where status = 'paid';
create index orders_status_idx on public.orders(status, created_at);

insert into public.data_registry (table_name, has_personal_data, retention) values
  ('platform_admins', false, '系統設定'),
  ('platform_audit', false, '長期保留（不含個資）'),
  ('price_tiers', false, '系統設定'),
  ('orders', false, '長期保留（交易紀錄，不含參加者個資）');

alter table public.platform_admins enable row level security;
alter table public.platform_audit enable row level security;
alter table public.price_tiers enable row level security;
alter table public.orders enable row level security;
revoke all on public.platform_admins, public.platform_audit, public.price_tiers from fafa_app;
-- 主辦看得到自己組織的訂單；寫入只能經由下面的函式
grant select on public.orders to fafa_app;
revoke insert, update, delete, truncate on public.orders from fafa_app;
create policy orders_org_read on public.orders for select to fafa_app using (org_id = (select app.authorized_org()));

-- 開通、級距上限、唯讀：應用程式角色本來就只能寫 events 的名稱、日期、開始時間、設定（20261215000006），
-- 所以只能經由這裡的函式改。usable_until 也一樣（沒有授權給應用程式角色）：開通時定下，主辦改活動日期不會延長。
alter table public.events add column usable_until timestamptz;

-- 價格（和 core 的 quote 同一套規則）-------------------------------------------
-- 折扣不疊加、取較優惠的一個（一樣時標示早鳥）；只打在場次費；四捨五入到元。早鳥看下單時間。
create function app.order_price(p_tier text, p_addons text[], p_org_discount text, p_at timestamptz)
returns table (base_price integer, discount text, rate numeric, session_fee integer, addon_total integer, total integer, addons text[])
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_price integer;
  v_rate numeric := 1;
  v_kind text;
  v_org numeric := case p_org_discount when 'five' then 0.8 when 'ten' then 0.7 else 1 end;
  v_addons text[];
  v_addon_total integer;
begin
  select t.price into v_price from public.price_tiers t where t.key = p_tier;
  if v_price is null then raise exception 'fafa:bad_tier'; end if;
  if p_at < timestamptz '2027-04-01 00:00:00+08' then v_rate := 0.8; v_kind := 'early'; end if;
  if v_org < v_rate then v_rate := v_org; v_kind := p_org_discount; end if;
  select coalesce(array_agg(k order by o), '{}'), coalesce(sum(p), 0)::integer into v_addons, v_addon_total
    from (values ('setup', 3000, 1), ('remote', 6000, 2), ('onsite', 15000, 3)) as a(k, p, o)
    where k = any(coalesce(p_addons, '{}'));
  return query select v_price, v_kind, v_rate, round(v_price * v_rate)::integer, v_addon_total,
                      round(v_price * v_rate)::integer + v_addon_total, v_addons;
end $$;

-- 開通後的使用期限：活動日後第 8 天 00:00（台北時間）
create function app.usable_until(p_date date) returns timestamptz
language sql immutable set search_path = public, pg_temp as $$
  select ((p_date + 8)::timestamp at time zone 'Asia/Taipei')
$$;

-- 官網與下單頁：每個級距的人數、價格、有沒有開放（不含驗證依據與操作者）
create function app.price_tiers_public() returns table (key text, max_people integer, price integer, open boolean)
language sql stable security definer set search_path = public, pg_temp as $$
  select t.key, t.max_people, t.price, t.open from public.price_tiers t order by t.max_people
$$;

-- 主辦下單 -------------------------------------------------------------------
create function app.order_create(p_event uuid, p_tier text, p_addons text[]) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  e record;
  t record;
  v_roster integer;
  v_discount text;
  p record;
  v_id uuid;
begin
  if v_org is null then raise exception 'fafa:not_member' using errcode = '42501'; end if;
  select * into e from public.events where id = p_event and org_id = v_org for update;
  if e.id is null then raise exception 'fafa:event_not_found'; end if;
  if e.rehearsal_of is not null then raise exception 'fafa:is_rehearsal'; end if;
  if e.status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  if e.activated_at is not null then raise exception 'fafa:already_paid'; end if;
  -- 活動日已經過了使用期限：付了錢也用不到
  if app.usable_until(e.event_date) <= now() then raise exception 'fafa:event_expired'; end if;
  if exists (select 1 from public.orders o where o.event_id = p_event and o.status in ('pending', 'reported')) then
    raise exception 'fafa:order_open';
  end if;
  select * into t from public.price_tiers where key = p_tier;
  if t.key is null or not t.open then raise exception 'fafa:tier_closed'; end if;
  select count(*) into v_roster from public.attendees a where a.event_id = p_event and a.source <> 'walk_in';
  if v_roster > t.max_people then raise exception 'fafa:tier_too_small'; end if;
  if p_addons is not null and exists (select 1 from unnest(p_addons) x where x not in ('setup', 'remote', 'onsite')) then
    raise exception 'fafa:bad_addon';
  end if;
  select o.discount into v_discount from public.orgs o where o.id = v_org;
  select * into p from app.order_price(p_tier, p_addons, v_discount, now());
  insert into public.orders (org_id, event_id, tier, people, addons, base_price, discount, rate, session_fee, addon_total, total, created_by)
    values (v_org, p_event, p_tier, t.max_people, p.addons, p.base_price, p.discount, p.rate, p.session_fee, p.addon_total, p.total, app.current_user_id())
    returning id into v_id;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'order.create', jsonb_build_object('tier', p_tier, 'total', p.total));
  return v_id;
end $$;

-- 回報匯款末五碼（還沒確認前可以改）
create function app.order_report(p_order uuid, p_last5 text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.authorized_org(); o record;
begin
  if v_org is null then raise exception 'fafa:not_member' using errcode = '42501'; end if;
  if p_last5 is null or p_last5 !~ '^[0-9]{5}$' then raise exception 'fafa:bad_last5'; end if;
  select * into o from public.orders where id = p_order and org_id = v_org for update;
  if o.id is null then raise exception 'fafa:order_not_found'; end if;
  if o.status not in ('pending', 'reported') then raise exception 'fafa:order_closed'; end if;
  update public.orders set status = 'reported', transfer_last5 = p_last5, reported_at = now() where id = p_order;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, o.event_id, app.current_user_id(), 'order.report', '{}'::jsonb);
end $$;

-- 主辦取消還沒匯款的訂單（例如要改級距）。已回報匯款的只能由平台取消（錢可能已經匯了，要人工退款）。
create function app.order_cancel(p_order uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.authorized_org(); o record;
begin
  if v_org is null then raise exception 'fafa:not_member' using errcode = '42501'; end if;
  select * into o from public.orders where id = p_order and org_id = v_org for update;
  if o.id is null then raise exception 'fafa:order_not_found'; end if;
  if o.status = 'reported' then raise exception 'fafa:order_reported'; end if;
  if o.status <> 'pending' then raise exception 'fafa:order_closed'; end if;
  update public.orders set status = 'cancelled', cancelled_at = now() where id = p_order;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, o.event_id, app.current_user_id(), 'order.cancel', '{}'::jsonb);
end $$;

-- 平台管理員 -----------------------------------------------------------------
create function app.is_platform_admin() returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from public.platform_admins p where p.user_id = app.current_user_id())
$$;

create function app.platform_check() returns uuid
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_user uuid := app.current_user_id();
begin
  if v_user is null or not exists (select 1 from public.platform_admins p where p.user_id = v_user) then
    raise exception 'fafa:not_platform_admin' using errcode = '42501';
  end if;
  return v_user;
end $$;

create function app.platform_log(p_action text, p_org uuid, p_target text, p_detail jsonb) returns void
language sql security definer set search_path = public, pg_temp as $$
  insert into public.platform_audit (actor_user_id, action, org_id, target, detail)
    values (app.platform_check(), p_action, p_org, p_target, coalesce(p_detail, '{}'::jsonb))
$$;

-- 清單都不含參加者個資：只有人數。組織只列擁有者的信箱（聯絡收款用）。
create function app.platform_orgs() returns table (
  id uuid, name text, discount text, owner_email text, members integer, events integer, created_at timestamptz)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform app.platform_check();
  return query
    select o.id, o.name, o.discount,
           (select u.email::text from public.org_members m join auth.users u on u.id = m.user_id
             where m.org_id = o.id and m.role = 'owner' limit 1),
           (select count(*)::integer from public.org_members m where m.org_id = o.id),
           (select count(*)::integer from public.events e where e.org_id = o.id and e.rehearsal_of is null),
           o.created_at
    from public.orgs o order by o.created_at desc, o.id;
end $$;

create function app.platform_events() returns table (
  id uuid, org_id uuid, org_name text, name text, event_date date, status text, trial boolean,
  attendee_limit integer, roster integer, walk_ins integer, activated_at timestamptz, usable_until timestamptz, created_at timestamptz)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform app.platform_check();
  return query
    select e.id, e.org_id, o.name, e.name, e.event_date, e.status, e.activated_at is null,
           e.attendee_limit,
           -- 名單人數和下單頁同一個算法（不含現場新增）；現場新增另外列
           (select count(*)::integer from public.attendees a where a.event_id = e.id and a.source <> 'walk_in'),
           (select count(*)::integer from public.attendees a where a.event_id = e.id and a.source = 'walk_in'),
           e.activated_at, e.usable_until,
           e.created_at
    from public.events e join public.orgs o on o.id = e.org_id
    where e.rehearsal_of is null
    order by e.event_date desc, e.created_at desc, e.id limit 500;
end $$;

create function app.platform_orders() returns table (
  id uuid, org_id uuid, org_name text, event_id uuid, event_name text, event_date date, tier text, people integer,
  addons text[], base_price integer, discount text, session_fee integer, addon_total integer, total integer,
  status text, transfer_last5 text, reported_at timestamptz, created_at timestamptz, confirmed_at timestamptz)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform app.platform_check();
  return query
    select r.id, r.org_id, o.name, r.event_id, e.name, e.event_date, r.tier, r.people, r.addons, r.base_price, r.discount,
           r.session_fee, r.addon_total, r.total, r.status, r.transfer_last5, r.reported_at, r.created_at, r.confirmed_at
    from public.orders r join public.orgs o on o.id = r.org_id join public.events e on e.id = r.event_id
    where r.status in ('pending', 'reported')
       or r.id in (select x.id from public.orders x where x.status not in ('pending', 'reported') order by x.created_at desc, x.id limit 500)
    -- 待確認的全部列出（不截斷）；已完成的只列最近 500 張
    order by (r.status = 'reported') desc, (r.status = 'pending') desc, r.created_at desc, r.id;
end $$;

create function app.platform_tiers() returns table (
  key text, max_people integer, price integer, open boolean, report text, rehearsal_date date, changed_at timestamptz)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform app.platform_check();
  return query select t.key, t.max_people, t.price, t.open, t.report, t.rehearsal_date, t.changed_at
    from public.price_tiers t order by t.max_people;
end $$;

create function app.platform_set_discount(p_org uuid, p_kind text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_user uuid := app.platform_check(); v_old text;
begin
  if p_kind is null or p_kind not in ('none', 'five', 'ten') then raise exception 'fafa:bad_discount'; end if;
  select discount into v_old from public.orgs where id = p_org for update;
  if v_old is null then raise exception 'fafa:org_not_found'; end if;
  update public.orgs set discount = p_kind where id = p_org;
  perform app.platform_log('org.discount', p_org, p_org::text, jsonb_build_object('from', v_old, 'to', p_kind));
  insert into public.audit_log (org_id, actor_user_id, action, detail)
    values (p_org, v_user, 'org.discount', jsonb_build_object('discount', p_kind, 'by', 'platform'));
end $$;

-- 確認收款：訂單付款、活動開通（試用字樣消失、名單上限變成級距人數），彩排分身一起
-- p_last5 是平台管理員對帳時畫面上看到的末五碼：主辦剛好更正過就擋下，請重新對帳。
create function app.platform_confirm(p_order uuid, p_last5 text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_user uuid := app.platform_check(); o record; v_status text; v_date date;
begin
  select * into o from public.orders where id = p_order for update;
  if o.id is null then raise exception 'fafa:order_not_found'; end if;
  if o.status not in ('pending', 'reported') then raise exception 'fafa:order_closed'; end if;
  -- 一定要主辦先回報匯款末五碼，才能對帳確認
  if o.status <> 'reported' or o.transfer_last5 is null then raise exception 'fafa:order_not_reported'; end if;
  if p_last5 is distinct from o.transfer_last5 then raise exception 'fafa:order_changed'; end if;
  select status, event_date into v_status, v_date from public.events where id = o.event_id for update;
  if v_status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  if app.usable_until(v_date) <= now() then raise exception 'fafa:event_expired'; end if;
  update public.orders set status = 'paid', confirmed_by = v_user, confirmed_at = now() where id = p_order;
  update public.events set activated_at = now(), attendee_limit = o.people, usable_until = app.usable_until(v_date)
    where id = o.event_id or rehearsal_of = o.event_id;
  perform app.platform_log('order.paid', o.org_id, p_order::text, jsonb_build_object('event', o.event_id, 'total', o.total));
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (o.org_id, o.event_id, v_user, 'order.paid', jsonb_build_object('tier', o.tier, 'total', o.total, 'by', 'platform'));
end $$;

create function app.platform_cancel(p_order uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_user uuid := app.platform_check(); o record;
begin
  select * into o from public.orders where id = p_order for update;
  if o.id is null then raise exception 'fafa:order_not_found'; end if;
  if o.status not in ('pending', 'reported') then raise exception 'fafa:order_closed'; end if;
  update public.orders set status = 'cancelled', cancelled_at = now() where id = p_order;
  perform app.platform_log('order.cancel', o.org_id, p_order::text, '{}'::jsonb);
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (o.org_id, o.event_id, v_user, 'order.cancel', jsonb_build_object('by', 'platform'));
end $$;

-- 開放或關閉人數級距。開放要填驗證依據：壓測報告（名稱或連結）與實機彩排日期（AC-PLT-14）
create function app.platform_tier_set(p_tier text, p_open boolean, p_report text, p_rehearsal date) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_user uuid := app.platform_check();
begin
  if not exists (select 1 from public.price_tiers where key = p_tier) then raise exception 'fafa:bad_tier'; end if;
  -- 實機彩排要已經做過：日期不能是未來（台北時間）
  if p_open and (p_report is null or length(btrim(p_report)) = 0 or length(p_report) > 300 or p_rehearsal is null
                 or p_rehearsal > (now() at time zone 'Asia/Taipei')::date) then
    raise exception 'fafa:tier_evidence';
  end if;
  update public.price_tiers set open = p_open,
    report = case when p_open then btrim(p_report) else report end,
    rehearsal_date = case when p_open then p_rehearsal else rehearsal_date end,
    changed_by = v_user, changed_at = now()
    where key = p_tier;
  perform app.platform_log(case when p_open then 'tier.open' else 'tier.close' end, null, p_tier,
    case when p_open then jsonb_build_object('report', btrim(p_report), 'rehearsal', p_rehearsal) else '{}'::jsonb end);
end $$;

-- 使用期限：開通時定下的 usable_until 到了就轉成唯讀。彩排分身看正式活動的期限（分身建立後改正式活動日期也一樣）。
-- 排程每分鐘跑一次。
create function app.expire_events(p_now timestamptz default now()) returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_n integer;
begin
  with gone as (
    update public.events e set status = 'readonly'
    from public.events m
    where m.id = coalesce(e.rehearsal_of, e.id)
      and m.activated_at is not null and m.usable_until <= p_now and e.status <> 'readonly'
    returning e.id, e.org_id, e.rehearsal_of
  ), logged as (
    insert into public.audit_log (org_id, event_id, action, detail)
      select g.org_id, g.id, 'event.expire', '{}'::jsonb from gone g where g.rehearsal_of is null
  )
  select count(*) into v_n from gone;
  return v_n;
end $$;

-- 排程用：只能拿現在的時間跑（可調時鐘的那個版本只給測試以管理者身分呼叫）
create function app.expire_events_now() returns integer
language sql security definer set search_path = public, pg_temp as $$
  select app.expire_events(now())
$$;

-- 唯讀後主控那台也不能再寫（揭曉、取消、問答等經由 live_gate／room_gate 的操作），也不能清掉彩排分身。
-- 內容和 20261217000015 一樣，只多了唯讀的檢查。
create or replace function app.live_gate(p_event uuid, p_user uuid, p_device text, p_epoch integer) returns integer
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  e public.events;
begin
  select * into e from public.events where id = p_event for share;
  if p_device is null or e.control_device_hash is null or e.control_device_hash is distinct from app.device_hash(p_device) then
    raise exception 'fafa:not_holder';
  end if;
  if e.status = 'readonly' then raise exception 'fafa:event_closed'; end if;
  if e.offline_since is not null then raise exception 'fafa:event_offline'; end if;
  if p_epoch is not null and p_epoch <> e.control_epoch then raise exception 'fafa:control_lost'; end if;
  return e.control_epoch;
end $$;

create or replace function app.room_gate(p_event uuid, p_epoch integer) returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  e public.events;
begin
  select * into e from public.events where id = p_event for share;
  if e.id is null or e.control_device_hash is null or p_epoch is null or p_epoch <> e.control_epoch then raise exception 'fafa:control_lost'; end if;
  if e.status = 'readonly' then raise exception 'fafa:event_closed'; end if;
  if e.offline_since is not null then raise exception 'fafa:event_offline'; end if;
  return e.control_epoch;
end $$;

create or replace function app.rehearsal_end(p_event uuid, p_expect uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  e public.events;
  c public.events;
  v_draws integer;
  v_games integer;
begin
  if v_org is null then raise exception 'fafa:not_member'; end if;
  select * into e from public.events where id = p_event and org_id = v_org;
  if e.id is null then raise exception 'fafa:event_not_found'; end if;
  -- 一律先鎖正式活動再鎖分身（和開始彩排同一個順序）
  perform 1 from public.events where id = coalesce(e.rehearsal_of, e.id) for update;
  -- 過了使用期限（正式活動已唯讀）就不能再清掉分身，分身的紀錄留著查看與匯出
  if exists (select 1 from public.events m where m.id = coalesce(e.rehearsal_of, e.id) and m.status = 'readonly') then
    raise exception 'fafa:event_closed';
  end if;
  select * into c from public.events x where x.org_id = v_org and x.rehearsal_of is not null
    and (x.id = p_event or x.rehearsal_of = p_event) for update;
  if c.id is null then return null; end if;
  if p_expect is null then raise exception 'fafa:bad_option'; end if;
  if c.id <> p_expect then raise exception 'fafa:rehearsal_changed'; end if;
  select count(*) into v_draws from public.draws d where d.event_id = c.id;
  select count(*) into v_games from public.quiz_games g where g.event_id = c.id;
  -- 只會刪到分身：條件再寫一次 rehearsal_of is not null，正式活動不可能被這裡刪掉
  delete from public.events where id = c.id and rehearsal_of is not null;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, c.rehearsal_of, app.current_user_id(), 'rehearsal.end', jsonb_build_object('draws', v_draws, 'games', v_games));
  return jsonb_build_object('id', c.id, 'code', c.code, 'shards', c.shard_count, 'of', c.rehearsal_of);
end $$;

-- 權限 -----------------------------------------------------------------------
revoke all on function
  app.order_price(text, text[], text, timestamptz), app.usable_until(date), app.price_tiers_public(),
  app.order_create(uuid, text, text[]), app.order_report(uuid, text), app.order_cancel(uuid),
  app.is_platform_admin(), app.platform_check(), app.platform_log(text, uuid, text, jsonb),
  app.platform_orgs(), app.platform_events(), app.platform_orders(), app.platform_tiers(),
  app.platform_set_discount(uuid, text), app.platform_confirm(uuid, text), app.platform_cancel(uuid),
  app.platform_tier_set(text, boolean, text, date), app.expire_events(timestamptz), app.expire_events_now()
  from public, anon, authenticated;
grant execute on function
  app.order_price(text, text[], text, timestamptz), app.usable_until(date), app.price_tiers_public(),
  app.order_create(uuid, text, text[]), app.order_report(uuid, text), app.order_cancel(uuid),
  app.is_platform_admin(), app.platform_check(),
  app.platform_orgs(), app.platform_events(), app.platform_orders(), app.platform_tiers(),
  app.platform_set_discount(uuid, text), app.platform_confirm(uuid, text), app.platform_cancel(uuid),
  app.platform_tier_set(text, boolean, text, date), app.expire_events_now()
  to fafa_app;
