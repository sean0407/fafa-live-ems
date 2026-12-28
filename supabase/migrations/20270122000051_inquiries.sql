-- 線上洽詢：官網的訪客留下聯絡方式，平台管理員在平台後台處理。
--
-- * 寫：沒登入的人經由 app.inquiry_add（API 先檢查過，這裡再擋一次）。讀與處理：只有平台管理員，每次處理都記在 platform_audit（不含個資）。
-- * 結案：姓名、聯絡方式、公司、內容馬上清掉，留人數與日期。刪除：只留編號，還原舊備份時才知道要再清一次（scripts/ops/deletions.mjs）。
-- * 滿 1 年整筆刪除。來源只存加了密鑰的雜湊，1 天後清掉。
-- * 通知信：排程取出還沒通知的（app.inquiry_notice），只拿得到人數。
--
-- 回滾（先回滾前端與 API）：
--   retention_run_now 換回 20270109000038 的版本；
--   drop function app.inquiry_add(uuid, text, text, text, text, integer, date, text, text), app.platform_inquiries(), app.platform_inquiry_set(uuid, text),
--     app.inquiry_wipe(uuid, text), app.inquiry_notice(), app.inquiry_noticed(uuid), app.inquiries_prune(timestamptz);
--   drop table public.inquiries, public.inquiry_mails; delete from public.data_registry where table_name in ('inquiries', 'inquiry_mails');

-- 通知信：只記有幾筆、各是多少人，沒有個資
create table public.inquiry_mails (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  people integer[] not null,
  tries smallint not null default 0,
  after timestamptz not null default now(),
  sent_at timestamptz
);
create table public.inquiries (
  id uuid primary key,
  created_at timestamptz not null default now(),
  status text not null default 'new' check (status in ('new', 'contacted', 'closed', 'deleted')),
  name text check (length(name) between 1 and 60),
  company text check (length(company) between 1 and 80),
  email text check (length(email) between 3 and 254),
  phone text check (length(phone) between 6 and 30),
  people integer check (people between 1 and 99999),
  event_date date,
  message text check (length(message) between 1 and 1000),
  source text check (source ~ '^[0-9a-f]{64}$'),
  changed_at timestamptz,
  notified_at timestamptz,
  mail uuid references public.inquiry_mails(id) on delete set null,
  -- 還在處理的一定聯絡得到人；結案或刪除的一定沒有個資
  constraint inquiries_state check (case when status in ('new', 'contacted')
    then name is not null and people is not null and (email is not null or phone is not null)
    else name is null and company is null and email is null and phone is null and message is null end),
  constraint inquiries_deleted check (status <> 'deleted' or (people is null and event_date is null))
);
create index inquiries_created_idx on public.inquiries(created_at);
create index inquiries_mail_idx on public.inquiries(mail);
insert into public.data_registry (table_name, has_personal_data, retention, purge) values
  ('inquiries', true, '結案時清掉；最久 1 年', 'short'),
  ('inquiry_mails', false, '寄出後 7 天', 'system');
alter table public.inquiries enable row level security;
alter table public.inquiry_mails enable row level security;
revoke all on public.inquiries, public.inquiry_mails from public, anon, authenticated, fafa_app;

-- 送出一筆。同一張表單原封不動重送只算一筆；回傳 false 是這張已經送過、這次的內容不一樣（或已經結案刪除，比不出來），沒有存。
-- 每個來源每小時最多 5 筆，全站每小時最多 200 筆。
create function app.inquiry_add(p_id uuid, p_name text, p_company text, p_email text, p_phone text, p_people integer, p_date date, p_message text, p_source text) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
declare v public.inquiries;
begin
  -- 排隊寫：同時送的各自數各自的，上限就守不住
  perform pg_advisory_xact_lock(hashtextextended('inquiries', 0));
  select * into v from public.inquiries i where i.id = p_id;
  if found then
    return v.status in ('new', 'contacted') and (v.name, v.company, v.email, v.phone, v.people, v.event_date, v.message)
      is not distinct from (p_name, p_company, p_email, p_phone, p_people, p_date, p_message);
  end if;
  if (select count(*) from public.inquiries i where i.source = p_source and i.created_at > now() - interval '1 hour') >= 5
    or (select count(*) from public.inquiries i where i.created_at > now() - interval '1 hour') >= 200 then
    raise exception 'fafa:inquiry_busy';
  end if;
  insert into public.inquiries (id, name, company, email, phone, people, event_date, message, source)
    values (p_id, p_name, p_company, p_email, p_phone, p_people, p_date, p_message, p_source);
  return true;
end $$;

-- 未處理的先來的排前面（量太多時，等最久的一定看得到），其他的新的排前面。fresh：全部有幾筆未處理
create function app.platform_inquiries() returns table (
  id uuid, created_at timestamptz, status text, name text, company text, email text, phone text, people integer, event_date date, message text, changed_at timestamptz, notified boolean, fresh integer)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform app.platform_check();
  return query select i.id, i.created_at, i.status, i.name, i.company, i.email, i.phone, i.people, i.event_date, i.message, i.changed_at, i.notified_at is not null,
      (count(*) filter (where i.status = 'new') over ())::integer
    from public.inquiries i where i.status <> 'deleted'
    order by array_position(array['new', 'contacted', 'closed'], i.status), case when i.status = 'new' then i.created_at end, i.created_at desc limit 500;
end $$;

-- 清掉一筆的個資。來源的雜湊留到滿 1 天才清：馬上清掉的話，處理掉洽詢就等於放寬那個來源的上限。
-- 平台後台與還原後的補刪共用；已經清過的不動。回傳有沒有清到。
create function app.inquiry_wipe(p_id uuid, p_status text) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_status is null or p_status not in ('closed', 'deleted') then raise exception 'fafa:bad_option'; end if;
  update public.inquiries i set status = p_status, name = null, company = null, email = null, phone = null, message = null, changed_at = now(),
      people = case when p_status = 'closed' then i.people end, event_date = case when p_status = 'closed' then i.event_date end
    where i.id = p_id and i.status <> 'deleted' and i.status <> p_status;
  return found;
end $$;

create function app.platform_inquiry_set(p_id uuid, p_status text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_old text;
begin
  perform app.platform_check();
  if p_status is null or p_status not in ('new', 'contacted', 'closed', 'deleted') then raise exception 'fafa:bad_option'; end if;
  select i.status into v_old from public.inquiries i where i.id = p_id for update;
  if v_old is null or v_old = 'deleted' then raise exception 'fafa:inquiry_not_found'; end if;
  if v_old = p_status then return; end if;
  if p_status in ('closed', 'deleted') then
    perform app.inquiry_wipe(p_id, p_status);
  elsif v_old = 'closed' then
    raise exception 'fafa:inquiry_closed';
  else
    update public.inquiries i set status = p_status, changed_at = now() where i.id = p_id;
  end if;
  perform app.platform_log('inquiry.' || p_status, null, p_id::text, jsonb_build_object('from', v_old));
end $$;

-- 要寄的那一封（沒有就是空的）。一次只有一封在寄，內容固定下來：重寄時筆數、級距都一樣，寄信服務才認得出是同一封。
-- 寄不到就隔 2、4、8…最多 60 分鐘再試。寄信服務只記得 24 小時內寄過什麼，超過 23 小時的那一封作廢，還沒處理的併進下一封，不會漏。
-- 15 分鐘內寄過就先等，下一封一起說：有人大量送出時，信箱和寄信額度不會被塞滿。
create function app.inquiry_notice() returns table (id uuid, people integer[])
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_id uuid; v_people integer[];
begin
  perform pg_advisory_xact_lock(hashtextextended('inquiry_mails', 0));
  delete from public.inquiry_mails m where m.sent_at is null and m.created_at <= now() - interval '23 hours';
  if not exists (select 1 from public.inquiry_mails m where m.sent_at is null) then
    if exists (select 1 from public.inquiry_mails m where m.sent_at > now() - interval '15 minutes')
      or not exists (select 1 from public.inquiries i where i.status = 'new' and i.notified_at is null) then return; end if;
    insert into public.inquiry_mails (people) values ('{}') returning inquiry_mails.id into v_id;
    with picked as (
      update public.inquiries i set mail = v_id where i.status = 'new' and i.notified_at is null returning i.people
    ) select coalesce(array_agg(p.people), '{}') into v_people from picked p;
    -- 挑的時候剛好都被處理掉了：不留空的一封擋住後面
    if v_people = '{}' then delete from public.inquiry_mails m where m.id = v_id; return; end if;
    update public.inquiry_mails m set people = v_people where m.id = v_id;
  end if;
  return query update public.inquiry_mails m set tries = m.tries + 1, after = now() + least(60, power(2, least(m.tries + 1, 6))) * interval '1 minute'
    where m.sent_at is null and m.after <= now() returning m.id, m.people;
end $$;
create function app.inquiry_noticed(p_id uuid) returns void
language sql security definer set search_path = public, pg_temp as $$
  update public.inquiries set notified_at = now() where mail = p_id and notified_at is null;
  update public.inquiry_mails set sent_at = now() where id = p_id and sent_at is null;
$$;

create function app.inquiries_prune(p_now timestamptz) returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare n integer;
begin
  delete from public.inquiry_mails where sent_at + interval '7 days' <= p_now;
  update public.inquiries set source = null where source is not null and created_at + interval '1 day' <= p_now;
  delete from public.inquiries where id in (select i.id from public.inquiries i where i.created_at + interval '1 year' <= p_now limit 5000);
  get diagnostics n = row_count;
  return n;
end $$;

-- 同 20270109000038，多刪到期的洽詢
create or replace function app.retention_run_now() returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v jsonb; n integer; d integer; q integer;
begin
  v := app.retention_run(now());
  begin
    n := app.error_events_prune(now());
  exception when others then
    n := -1;
  end;
  begin
    d := app.device_errors_prune(now());
  exception when others then
    d := -1;
  end;
  begin
    q := app.inquiries_prune(now());
    v := jsonb_set(v, '{short,inquiries}', to_jsonb(q));
  exception when others then
    -- 個資沒刪成要算失敗：排程會記錯誤、通知
    v := jsonb_set(v, '{failed}', to_jsonb((v->>'failed')::integer + 1));
    raise warning 'retention inquiries failed: %', sqlerrm;
  end;
  return v || jsonb_build_object('errors', n, 'deviceErrors', d);
end $$;

revoke all on function app.inquiry_add(uuid, text, text, text, text, integer, date, text, text), app.platform_inquiries(), app.platform_inquiry_set(uuid, text),
  app.inquiry_wipe(uuid, text), app.inquiry_notice(), app.inquiry_noticed(uuid), app.inquiries_prune(timestamptz) from public, anon, authenticated;
grant execute on function app.inquiry_add(uuid, text, text, text, text, integer, date, text, text), app.platform_inquiries(), app.platform_inquiry_set(uuid, text),
  app.inquiry_notice(), app.inquiry_noticed(uuid) to fafa_app;
