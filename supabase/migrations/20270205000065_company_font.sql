-- 主辦上傳自己公司的字型（AC-CUS-04、05）
--
-- * event_fonts：一場活動一套，最大 10 MB，活動刪除時一起刪；到期清除個資時也一起刪（不再需要，也不佔空間）。
-- * 字型是有授權的檔案：不放在公開網址。只有組織的成員，和這場活動的控台、已配對的舞台讀得到；每一段都重新確認身分。
-- * 上傳時一定要確認授權，記進操作紀錄。複製成新的活動不帶過去（授權要重新確認），新活動的大字照主題。
-- * 彩排分身不另外存，直接讀正式活動那一份。
-- * 還沒結束的活動，一個組織最多 10 場有自己的字型。
-- * 外觀資料多 fontFile（名稱與指紋）；font 可以是 own。檔案不在了，font 自動當作沒選。
--
-- 上線順序：先套用這個 migration，再部署 API。舊版 API 配新的資料庫照常能用。
-- 退回：先退回舊版 API，再執行
--   update public.events set settings = settings - 'font' where settings->>'font' = 'own';
--   drop trigger event_font_purged on public.events; drop function app.drop_purged_font();
--   drop function app.live_font_part(uuid, uuid, uuid, text, integer), app.org_font_part(uuid, text, integer), app.font_part(uuid, text, integer), app.set_company_font(uuid, text, text, bytea, boolean), app.delete_company_font(uuid);
--   app.look_json、app.set_stage_font 換回 20270203000063 的版本；drop function app.font_event(uuid); drop table public.event_fonts; delete from public.data_registry where table_name = 'event_fonts'。

create table public.event_fonts (
  event_id uuid primary key,
  org_id uuid not null references public.orgs(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 60),
  content_type text not null check (content_type in ('font/woff2', 'font/ttf', 'font/otf')),
  bytes bytea not null,
  hash text not null check (hash ~ '^[0-9a-f]{16}$'),
  created_at timestamptz not null default now(),
  foreign key (event_id, org_id) references public.events(id, org_id) on delete cascade,
  constraint event_fonts_size check (octet_length(bytes) between 12 and 10485760),
  -- 檔案開頭要真的是這種字型
  constraint event_fonts_is_font check (
    (content_type = 'font/woff2' and substring(bytes from 1 for 4) = '\x774f4632'::bytea)
    or (content_type = 'font/otf' and substring(bytes from 1 for 4) = '\x4f54544f'::bytea)
    or (content_type = 'font/ttf' and substring(bytes from 1 for 4) in ('\x00010000'::bytea, '\x74727565'::bytea))
  )
);
-- 不壓縮，讀其中一段時不必把整個檔解開
alter table public.event_fonts alter column bytes set storage external;
create index event_fonts_org_idx on public.event_fonts(org_id);
alter table public.event_fonts enable row level security;
revoke all on public.event_fonts from anon, authenticated, fafa_app;
create trigger event_fonts_not_purged before insert on public.event_fonts for each row execute function app.guard_not_purged();

insert into public.data_registry (table_name, has_personal_data, retention, purge) values
  ('event_fonts', false, '活動刪除或清除個資時一起刪（主辦的授權字型，不留）', 'with_event');

-- 這場活動的字型放在哪一場：彩排分身用正式活動的
create function app.font_event(p_event uuid) returns uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(e.rehearsal_of, e.id) from public.events e where e.id = p_event
$$;

-- 其餘同 20270203000063
create or replace function app.look_json(p_event uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'theme', e.theme,
    'flat', coalesce(e.settings->'flat' = 'true'::jsonb, false),
    'shade', case when jsonb_typeof(e.settings->'shade') = 'number' then e.settings->'shade' end,
    'primary', e.primary_color,
    'trial', e.activated_at is null,
    'rehearsal', e.rehearsal_of is not null,
    'winner', coalesce(e.settings->'winner', '{}'::jsonb),
    'rules', e.settings->'draw_rules',
    'claim', e.settings->'claim_note',
    'texts', coalesce(e.settings->'texts', '{}'::jsonb),
    'font', e.settings->'font',
    'fontFile', (select jsonb_build_object('hash', f.hash, 'name', f.name) from public.event_fonts f where f.event_id = coalesce(e.rehearsal_of, e.id)),
    'layout', coalesce(e.settings->'layout', '{}'::jsonb),
    'assets', coalesce((select jsonb_object_agg(a.kind, a.hash) from public.event_assets a where a.event_id = e.id), '{}'::jsonb))
  from public.events e where e.id = p_event
$$;

create or replace function app.set_stage_font(p_event uuid, p_font text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.lock_open_event(p_event);
begin
  if p_font is not null and p_font not in ('sans', 'serif', 'round', 'kai', 'hand', 'poster', 'own') then raise exception 'fafa:bad_stage_font'; end if;
  if p_font = 'own' and not exists (select 1 from public.event_fonts f where f.event_id = app.font_event(p_event)) then raise exception 'fafa:no_company_font'; end if;
  update public.events
    set settings = case when p_font is null then settings - 'font' else jsonb_set(settings, '{font}', to_jsonb(p_font)) end
    where id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.branding', jsonb_build_object('item', 'font', 'value', p_font));
end $$;

-- 上傳（換掉）公司字型並立刻用它。p_licensed：主辦確認有權使用
create function app.set_company_font(p_event uuid, p_name text, p_type text, p_bytes bytea, p_licensed boolean) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.lock_open_event(p_event);
  v_hash text := substr(encode(sha256(p_bytes), 'hex'), 1, 16);
begin
  if p_licensed is not true then raise exception 'fafa:font_license'; end if;
  if exists (select 1 from public.events e where e.id = p_event and e.rehearsal_of is not null) then raise exception 'fafa:font_in_rehearsal'; end if;
  -- 同一個組織同時上傳也不會超過
  perform pg_advisory_xact_lock(hashtextextended('company_font:' || v_org::text, 0));
  if (select count(*) from public.event_fonts f join public.events e on e.id = f.event_id
        where f.org_id = v_org and f.event_id <> p_event and e.status not in ('ended', 'readonly')) >= 10 then
    raise exception 'fafa:too_many_fonts';
  end if;
  insert into public.event_fonts (event_id, org_id, name, content_type, bytes, hash) values (p_event, v_org, p_name, p_type, p_bytes, v_hash)
    on conflict (event_id) do update set name = excluded.name, content_type = excluded.content_type, bytes = excluded.bytes, hash = excluded.hash, created_at = now();
  update public.events set settings = jsonb_set(settings, '{font}', '"own"'::jsonb) where id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.branding', jsonb_build_object('item', 'company_font', 'hash', v_hash, 'bytes', octet_length(p_bytes), 'licensed', true));
end $$;

create function app.delete_company_font(p_event uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.lock_open_event(p_event);
begin
  if exists (select 1 from public.events e where e.id = p_event and e.rehearsal_of is not null) then raise exception 'fafa:font_in_rehearsal'; end if;
  delete from public.event_fonts f where f.event_id = p_event;
  if not found then return; end if;
  update public.events set settings = settings - 'font' where id = p_event and settings->>'font' = 'own';
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.branding', jsonb_build_object('item', 'company_font', 'value', null));
end $$;

-- 其中一段（從 0 起算，一段 2 MB）。內部用：叫的人先確認身分
create function app.font_part(p_event uuid, p_hash text, p_part integer) returns table (content_type text, size integer, bytes bytea)
language sql stable security definer set search_path = public, pg_temp as $$
  select f.content_type, octet_length(f.bytes), substring(f.bytes from greatest(p_part, 0) * 2097152 + 1 for 2097152)
  from public.event_fonts f
  where f.event_id = app.font_event(p_event) and f.hash = p_hash and p_part between 0 and 4
$$;

-- 後台（組織成員）
create function app.org_font_part(p_event uuid, p_hash text, p_part integer) returns table (content_type text, size integer, bytes bytea)
language sql stable security definer set search_path = public, pg_temp as $$
  select p.* from public.events e, app.font_part(e.id, p_hash, p_part) p where e.id = p_event and e.org_id = app.authorized_org()
$$;

-- 控台與舞台：和 app.live_stage_images 同一套身分確認
create function app.live_font_part(p_event uuid, p_user uuid, p_pairing uuid, p_hash text, p_part integer) returns table (content_type text, size integer, bytes bytea)
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_ok boolean;
begin
  if p_pairing is not null then
    v_ok := exists (select 1 from app.stage_pairs_valid(p_event, array[p_pairing]));
  else
    v_ok := p_user is not null and exists (select 1 from app.event_members(p_event, array[p_user]));
  end if;
  if not v_ok then raise exception 'fafa:font_denied'; end if;
  return query select p.* from app.font_part(p_event, p_hash, p_part) p;
end $$;

-- 到期清除個資時，字型也不留
create function app.drop_purged_font() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  delete from public.event_fonts f where f.event_id = new.id;
  return null;
end $$;
create trigger event_font_purged after update of purged_at on public.events
  for each row when (old.purged_at is null and new.purged_at is not null) execute function app.drop_purged_font();

revoke all on function app.font_event(uuid), app.set_company_font(uuid, text, text, bytea, boolean), app.delete_company_font(uuid), app.font_part(uuid, text, integer),
  app.org_font_part(uuid, text, integer), app.live_font_part(uuid, uuid, uuid, text, integer), app.drop_purged_font() from public, anon, authenticated;
grant execute on function app.set_company_font(uuid, text, text, bytea, boolean), app.delete_company_font(uuid),
  app.org_font_part(uuid, text, integer), app.live_font_part(uuid, uuid, uuid, text, integer) to fafa_app;
