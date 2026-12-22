-- T05 主視覺（AC-PLT-09）：每場活動的主色、logo、背景圖。
--
-- 做法：圖片存在資料庫（logo 100 KB、背景 600 KB、手機用的小背景 60 KB 以內），由 API 讀出來給瀏覽器。
--   不另外開檔案儲存服務：少一套權限要管，隔離規則和其他資料表一樣，活動刪除時圖片一起刪。
--   寫入只能經由下面的函式（確認是這個組織的成員、活動還沒結束、內容真的是圖片）。
--   主色、logo、背景本來就會投在大螢幕上，不是機密：知道活動編號就能讀（舞台與參加者手機不必登入）。
--
-- 回復方式：刪掉這裡新增的函式、event_assets 與 events.primary_color；
--   把 20261215000006 的 app.copy_event、app.attendee_session、app.audit_write 建回來。

alter table public.events
  add column primary_color text check (primary_color is null or primary_color ~ '^#[0-9a-f]{6}$');

create table public.event_assets (
  event_id uuid not null references public.events(id) on delete cascade,
  org_id uuid not null references public.orgs(id) on delete cascade,
  kind text not null check (kind in ('logo', 'bg', 'bg_small')),
  content_type text not null check (content_type in ('image/png', 'image/jpeg', 'image/webp')),
  bytes bytea not null,
  hash text not null,
  updated_at timestamptz not null default now(),
  primary key (event_id, kind),
  constraint event_assets_size check (
    octet_length(bytes) between 1 and (case kind when 'logo' then 102400 when 'bg' then 614400 else 61440 end)
  ),
  -- 檔案開頭要真的是這種圖片（不收 SVG、HTML 或其他改了副檔名的東西）
  constraint event_assets_is_image check (
    (content_type = 'image/png' and substring(bytes from 1 for 8) = '\x89504e470d0a1a0a'::bytea)
    or (content_type = 'image/jpeg' and substring(bytes from 1 for 3) = '\xffd8ff'::bytea)
    or (content_type = 'image/webp' and substring(bytes from 1 for 4) = '\x52494646'::bytea and substring(bytes from 9 for 4) = '\x57454250'::bytea)
  )
);
alter table public.event_assets enable row level security;
revoke all on public.event_assets from anon, authenticated;
-- 不給 fafa_app 直接權限：讀寫都經由下面的函式。
insert into public.data_registry (table_name, has_personal_data, retention) values
  ('event_assets', false, '活動的 logo 與背景圖；與活動同時刪除');

-- 一場活動的主視覺（內部用）。
create function app.look_json(p_event uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'primary', e.primary_color,
    'trial', e.activated_at is null,
    'assets', coalesce((select jsonb_object_agg(a.kind, a.hash) from public.event_assets a where a.event_id = e.id), '{}'::jsonb))
  from public.events e where e.id = p_event
$$;

-- 公開：舞台與後台預覽用活動編號讀名稱與主視覺。
create function app.event_look(p_event uuid) returns table (name text, look jsonb)
language sql stable security definer set search_path = public, pg_temp as $$
  select e.name, app.look_json(e.id) from public.events e where e.id = p_event
$$;

-- 公開：讀一張圖。網址裡的指紋要和現在這張一樣才給（換過或移除的圖，舊網址讀不到，也不會把圖從資料庫搬出來）。
create function app.event_asset(p_event uuid, p_kind text, p_hash text) returns table (content_type text, bytes bytea)
language sql stable security definer set search_path = public, pg_temp as $$
  select a.content_type, a.bytes from public.event_assets a
  where a.event_id = p_event and a.kind = p_kind and a.hash = p_hash
$$;

-- 確認活動屬於目前的組織、還沒結束，並鎖住它。
create function app.lock_open_event(p_event uuid) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v_status text;
begin
  select e.status into v_status from public.events e where e.id = p_event and e.org_id = v_org for update;
  if not found then raise exception 'fafa:event_not_found'; end if;
  if v_status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  return v_org;
end $$;

create function app.set_event_color(p_event uuid, p_primary text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.lock_open_event(p_event);
begin
  if p_primary is not null and p_primary !~ '^#[0-9a-f]{6}$' then raise exception 'fafa:bad_color'; end if;
  update public.events set primary_color = p_primary where id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.branding', jsonb_build_object('item', 'color'));
end $$;

-- 換 logo。
create function app.set_event_asset(p_event uuid, p_kind text, p_type text, p_bytes bytea) returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.lock_open_event(p_event);
  v_hash text := substr(encode(sha256(p_bytes), 'hex'), 1, 16);
begin
  if p_kind <> 'logo' then raise exception 'fafa:bad_asset'; end if; -- 背景圖走 set_event_background
  insert into public.event_assets (event_id, org_id, kind, content_type, bytes, hash)
    values (p_event, v_org, p_kind, p_type, p_bytes, v_hash)
  on conflict (event_id, kind) do update
    set content_type = excluded.content_type, bytes = excluded.bytes, hash = excluded.hash, updated_at = now();
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.branding', jsonb_build_object('item', p_kind));
  return v_hash;
end $$;

-- 換背景：大螢幕用的大圖和手機用的小圖一次寫入，要嘛兩張都換、要嘛都不換（不會出現只換一半）。
create function app.set_event_background(p_event uuid, p_type text, p_bytes bytea, p_small_type text, p_small bytea) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.lock_open_event(p_event);
begin
  if p_bytes is null or p_small is null then raise exception 'fafa:bad_asset'; end if;
  insert into public.event_assets (event_id, org_id, kind, content_type, bytes, hash)
    values (p_event, v_org, 'bg', p_type, p_bytes, substr(encode(sha256(p_bytes), 'hex'), 1, 16)),
           (p_event, v_org, 'bg_small', p_small_type, p_small, substr(encode(sha256(p_small), 'hex'), 1, 16))
  on conflict (event_id, kind) do update
    set content_type = excluded.content_type, bytes = excluded.bytes, hash = excluded.hash, updated_at = now();
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.branding', jsonb_build_object('item', 'bg'));
end $$;

-- 移除一張圖；移除背景時連手機用的小背景一起移除。
create function app.delete_event_asset(p_event uuid, p_kind text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.lock_open_event(p_event);
begin
  if p_kind not in ('logo', 'bg') then raise exception 'fafa:bad_asset'; end if;
  delete from public.event_assets where event_id = p_event and (kind = p_kind or (p_kind = 'bg' and kind = 'bg_small'));
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.branding', jsonb_build_object('item', p_kind, 'removed', true));
end $$;

-- 複製活動（AC-PLT-13）：主視覺一起帶走。
create or replace function app.copy_event(p_event uuid, p_code text, p_name text, p_date date) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v_id uuid;
begin
  insert into public.events (org_id, code, name, event_date, settings, primary_color, copied_from)
  select e.org_id, p_code, p_name, p_date, e.settings, e.primary_color, e.id
    from public.events e where e.id = p_event and e.org_id = v_org
  returning id into v_id;
  if v_id is null then raise exception 'fafa:event_not_found'; end if;
  insert into public.event_assets (event_id, org_id, kind, content_type, bytes, hash)
    select v_id, a.org_id, a.kind, a.content_type, a.bytes, a.hash
    from public.event_assets a where a.event_id = p_event and a.org_id = v_org;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, v_id, app.current_user_id(), 'event.copy', jsonb_build_object('from_event', p_event));
  return v_id;
end $$;

-- 參加者換身分時一併回傳主視覺，手機不必再多問一次。
drop function app.attendee_session(text, integer, text);
create function app.attendee_session(p_event_code text, p_short_id integer, p_sig text)
returns table (event_id uuid, event_name text, attendee_id uuid, attendee_name text, table_label text, roster_size integer, shard_count integer, look jsonb)
language sql stable security definer set search_path = public, extensions, pg_temp as $$
  select e.id, e.name, a.id, a.name, a.table_label,
         (select count(*)::integer from public.attendees x where x.event_id = e.id),
         e.shard_count,
         app.look_json(e.id)
  from public.events e
  join public.event_secrets s on s.event_id = e.id
  join public.attendees a on a.event_id = e.id and a.short_id = p_short_id
  where e.code = p_event_code
    and digest(p_sig, 'sha256') = digest(
      substr(translate(encode(hmac(convert_to(a.short_id::text || '.' || a.code_version::text, 'UTF8'),
                                    s.secret, 'sha256'), 'base64'), '+/', '-_'), 1, 12),
      'sha256')
$$;

revoke all on function
  app.look_json(uuid), app.event_look(uuid), app.event_asset(uuid, text, text), app.lock_open_event(uuid),
  app.set_event_color(uuid, text), app.set_event_asset(uuid, text, text, bytea), app.delete_event_asset(uuid, text),
  app.set_event_background(uuid, text, bytea, text, bytea),
  app.copy_event(uuid, text, text, date), app.attendee_session(text, integer, text)
  from public, anon, authenticated;
grant execute on function
  app.event_look(uuid), app.event_asset(uuid, text, text),
  app.set_event_color(uuid, text), app.set_event_asset(uuid, text, text, bytea), app.delete_event_asset(uuid, text),
  app.set_event_background(uuid, text, bytea, text, bytea),
  app.copy_event(uuid, text, text, date), app.attendee_session(text, integer, text)
  to fafa_app;
