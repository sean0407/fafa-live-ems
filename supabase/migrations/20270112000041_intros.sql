-- 出場頁（AC-ENT）：主持人、表演團體、貴賓出場時大螢幕上的介紹。後台與控台都能新增，主控在控台放上舞台。
--
-- * 每場最多 20 頁；照片可以不放（600 KB 以內、只收 PNG／JPEG／WebP）。寫入只能經由下面的函式。
-- * 有姓名與照片：算個資。活動日後 90 天和名單一起刪（app.purge_event），清掉之後不能再寫。
-- * 清單（姓名、職稱）只給這場活動的成員與有效配對的舞台；照片的網址帶編號與指紋，不知道網址就讀不到。
-- * 複製活動與開始彩排用的 app.copy_setup 一起帶走。
--
-- 上線順序：先套用這個 migration，再部署 API（新版 API 讀舞台圖片清單時會一起讀出場頁）。
--
-- 回滾（先回滾前端與 API，再回滾資料庫）：
--   1. app.copy_setup 換回 20270102000031 的版本；app.purge_event 換回 20261222000020 的版本。
--   2. drop function app.intros_json(uuid), app.intro_list(uuid), app.intro_save(uuid, uuid, text, text, text, text, text, text, bytea),
--      app.intro_order(uuid, uuid[]), app.intro_delete(uuid, uuid), app.intro_image(uuid, uuid, text), app.intro_exists(uuid, uuid),
--      app.live_intros(uuid, uuid, uuid)。
--   3. drop table public.intros; delete from public.data_registry where table_name = 'intros'。
--   操作紀錄裡的 intro.* 留著沒有影響（舊版顯示原始代碼）。

create table public.intros (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  event_id uuid not null,
  kind text not null check (kind in ('show', 'host', 'guest')),
  name text not null check (char_length(name) between 1 and 40 and name = btrim(name)),
  title text not null default '' check (char_length(title) <= 40 and title = btrim(title)),
  line text not null default '' check (char_length(line) <= 60 and line = btrim(line)),
  position integer not null default 0,
  content_type text,
  bytes bytea,
  hash text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (event_id, org_id) references public.events(id, org_id) on delete cascade,
  -- 照片：三個欄位一起有或一起沒有；檔案開頭要真的是這種圖片（和舞台圖片同一套）
  constraint intros_photo check (
    (content_type is null and bytes is null and hash is null)
    or (content_type is not null and bytes is not null and hash is not null and octet_length(bytes) between 1 and 614400 and (
      (content_type = 'image/png' and substring(bytes from 1 for 8) = '\x89504e470d0a1a0a'::bytea)
      or (content_type = 'image/jpeg' and substring(bytes from 1 for 3) = '\xffd8ff'::bytea)
      or (content_type = 'image/webp' and substring(bytes from 1 for 4) = '\x52494646'::bytea and substring(bytes from 9 for 4) = '\x57454250'::bytea)
    ))
  )
);
create index intros_event_idx on public.intros(event_id, position, created_at);
alter table public.intros enable row level security;
-- 不給 fafa_app 直接權限：讀寫都經由下面的函式。
revoke all on public.intros from anon, authenticated, fafa_app;
create trigger intros_not_purged before insert on public.intros for each row execute function app.guard_not_purged();
insert into public.data_registry (table_name, has_personal_data, retention, purge) values
  ('intros', true, '活動日後 90 天（出場頁的姓名與照片，和名單一起刪）', 'event');

-- 這場活動的出場頁，照順序（內部用）。hash 是照片網址裡的指紋，沒有照片是 null。
create function app.intros_json(p_event uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', i.id, 'kind', i.kind, 'name', i.name, 'title', i.title, 'line', i.line, 'hash', i.hash)
    order by i.position, i.created_at, i.id), '[]'::jsonb)
  from public.intros i where i.event_id = p_event
$$;

-- 後台與控台（都要登入）--------------------------------------------------------
create function app.intro_list(p_event uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.authorized_org();
begin
  if not exists (select 1 from public.events e where e.id = p_event and e.org_id = v_org) then raise exception 'fafa:event_not_found'; end if;
  return app.intros_json(p_event);
end $$;

-- 新增（p_id 是 null，排在最後面）或修改。p_photo：keep 照片不動、none 拿掉、set 換成 p_bytes。
-- lock_open_event 鎖住活動：兩個人同時新增也不會超過 20 頁。
create function app.intro_save(p_event uuid, p_id uuid, p_kind text, p_name text, p_title text, p_line text, p_photo text, p_type text, p_bytes bytea) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.lock_open_event(p_event);
  v_name text := btrim(coalesce(p_name, ''));
  v_title text := btrim(coalesce(p_title, ''));
  v_line text := btrim(coalesce(p_line, ''));
  v_hash text := case when p_photo = 'set' then substr(encode(sha256(p_bytes), 'hex'), 1, 16) end;
  v_id uuid;
begin
  if p_kind is null or p_kind not in ('show', 'host', 'guest') or p_photo is null or p_photo not in ('keep', 'none', 'set')
     or char_length(v_name) not between 1 and 40 or char_length(v_title) > 40 or char_length(v_line) > 60 then
    raise exception 'fafa:bad_intro';
  end if;
  if p_id is null then
    if (select count(*) from public.intros i where i.event_id = p_event) >= 20 then raise exception 'fafa:too_many_intros'; end if;
    insert into public.intros (org_id, event_id, kind, name, title, line, position, content_type, bytes, hash)
      values (v_org, p_event, p_kind, v_name, v_title, v_line,
              (select coalesce(max(i.position), 0) + 1 from public.intros i where i.event_id = p_event),
              case when p_photo = 'set' then p_type end, case when p_photo = 'set' then p_bytes end, v_hash)
      returning id into v_id;
  else
    update public.intros i set kind = p_kind, name = v_name, title = v_title, line = v_line, updated_at = now(),
        content_type = case p_photo when 'keep' then i.content_type when 'set' then p_type end,
        bytes = case p_photo when 'keep' then i.bytes when 'set' then p_bytes end,
        hash = case p_photo when 'keep' then i.hash when 'set' then v_hash end
      where i.id = p_id and i.event_id = p_event returning i.id into v_id;
    if v_id is null then raise exception 'fafa:intro_not_found'; end if;
  end if;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), case when p_id is null then 'intro.add' else 'intro.edit' end, jsonb_build_object('intro', v_id));
  return v_id;
end $$;

-- p_ids 要剛好是這場活動的每一頁（別人剛新增或刪除過就不改，請對方重新整理）。
create function app.intro_order(p_event uuid, p_ids uuid[]) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.lock_open_event(p_event);
begin
  if (select count(*) from public.intros i where i.event_id = p_event) <> coalesce(cardinality(p_ids), 0)
     or (select count(distinct x) from unnest(p_ids) x) <> coalesce(cardinality(p_ids), 0)
     or exists (select 1 from unnest(p_ids) x where not exists (select 1 from public.intros i where i.id = x and i.event_id = p_event)) then
    raise exception 'fafa:intro_not_found';
  end if;
  update public.intros i set position = o.n, updated_at = now()
    from unnest(p_ids) with ordinality as o(id, n) where i.id = o.id and i.event_id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'intro.order', '{}'::jsonb);
end $$;

create function app.intro_delete(p_event uuid, p_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.lock_open_event(p_event);
begin
  delete from public.intros i where i.id = p_id and i.event_id = p_event;
  if not found then raise exception 'fafa:intro_not_found'; end if;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'intro.delete', jsonb_build_object('intro', p_id));
end $$;

-- 現場 -------------------------------------------------------------------------
-- 讀一張照片。指紋要一樣才給（換掉、刪掉的照片，舊網址讀不到）。
create function app.intro_image(p_event uuid, p_id uuid, p_hash text) returns table (content_type text, bytes bytea)
language sql stable security definer set search_path = public, pg_temp as $$
  select i.content_type, i.bytes from public.intros i
  where i.event_id = p_event and i.id = p_id and i.hash = p_hash
$$;

-- 房間切到出場頁之前確認這一頁還在。
create function app.intro_exists(p_event uuid, p_id uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from public.intros i where i.event_id = p_event and i.id = p_id)
$$;

-- 控台與舞台要的清單。p_user：登入的成員；p_pairing：用配對碼接上的舞台。兩個都不對就回 null（和 app.live_stage_images 一樣）。
create function app.live_intros(p_event uuid, p_user uuid, p_pairing uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_ok boolean;
begin
  if p_pairing is not null then
    v_ok := exists (select 1 from app.stage_pairs_valid(p_event, array[p_pairing]));
  else
    v_ok := p_user is not null and exists (select 1 from app.event_members(p_event, array[p_user]));
  end if;
  if not v_ok then return null; end if;
  return app.intros_json(p_event);
end $$;

-- 個資到期清除：和 20261222000020 相同，多了出場頁。
create or replace function app.purge_event(p_event uuid, p_kind text, p_actor uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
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
  update public.events set purged_at = now(), status = 'readonly' where id = p_event;
  perform app.room_wipe_add(v_wipe);
  insert into public.deletion_log (org_id, event_id, event_name, kind, counts, actor_user_id)
    values (e.org_id, e.id, e.name, p_kind, c, p_actor);
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (e.org_id, e.id, p_actor, 'data.purge', c || jsonb_build_object('kind', p_kind));
  return jsonb_build_object('counts', c, 'wipe', v_wipe);
end $$;

-- 複製活動與開始彩排共用：和 20270102000031 相同，最後多了出場頁。
create or replace function app.copy_setup(p_from uuid, p_to uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_new uuid;
  r record;
  q record;
begin
  -- 獎項：只複製後台設定的；現場加碼、指定頒獎、問答名次的獎是那一場現場產生的，不帶過去
  for r in select * from public.prizes p where p.event_id = p_from and p.kind = 'normal' order by p.position, p.created_at, p.id loop
    insert into public.prizes (org_id, event_id, name, quantity, per_draw, position, provider, value, kind, animation, rules, prize_type, value_basis, auto_reveal)
      values (r.org_id, p_to, r.name, r.quantity, r.per_draw, r.position, r.provider, r.value, r.kind, r.animation, r.rules, r.prize_type, r.value_basis, r.auto_reveal)
      returning id into v_new;
    insert into public.prize_images (prize_id, org_id, event_id, content_type, bytes, hash)
      select v_new, i.org_id, p_to, i.content_type, i.bytes, i.hash from public.prize_images i where i.prize_id = r.id;
  end loop;

  for r in select * from public.quizzes z where z.event_id = p_from order by z.position, z.created_at, z.id loop
    insert into public.quizzes (org_id, event_id, name, position) values (r.org_id, p_to, r.name, r.position) returning id into v_new;
    for q in select * from public.questions x where x.quiz_id = r.id order by x.position loop
      with made as (
        insert into public.questions (org_id, event_id, quiz_id, position, kind, text, options, answer, time_limit, points)
          values (q.org_id, p_to, v_new, q.position, q.kind, q.text, q.options, q.answer, q.time_limit, q.points)
          returning id)
      insert into public.question_images (question_id, org_id, event_id, content_type, bytes, hash)
        select made.id, i.org_id, p_to, i.content_type, i.bytes, i.hash from made join public.question_images i on i.question_id = q.id;
    end loop;
  end loop;

  -- 舞台圖片（名稱、順序、圖片都帶）
  insert into public.stage_images (org_id, event_id, name, position, content_type, bytes, hash)
    select s.org_id, p_to, s.name, s.position, s.content_type, s.bytes, s.hash
    from public.stage_images s where s.event_id = p_from;

  -- 出場頁（文字、照片、順序都帶；影片存在舞台電腦，不在資料庫裡）
  insert into public.intros (org_id, event_id, kind, name, title, line, position, content_type, bytes, hash)
    select i.org_id, p_to, i.kind, i.name, i.title, i.line, i.position, i.content_type, i.bytes, i.hash
    from public.intros i where i.event_id = p_from;
end $$;

revoke all on function
  app.intros_json(uuid), app.intro_list(uuid), app.intro_save(uuid, uuid, text, text, text, text, text, text, bytea), app.intro_order(uuid, uuid[]),
  app.intro_delete(uuid, uuid), app.intro_image(uuid, uuid, text), app.intro_exists(uuid, uuid), app.live_intros(uuid, uuid, uuid)
  from public, anon, authenticated, fafa_app;
revoke all on function app.copy_setup(uuid, uuid), app.purge_event(uuid, text, uuid) from public, anon, authenticated, fafa_app;
grant execute on function
  app.intro_list(uuid), app.intro_save(uuid, uuid, text, text, text, text, text, text, bytea), app.intro_order(uuid, uuid[]),
  app.intro_delete(uuid, uuid), app.intro_image(uuid, uuid, text), app.intro_exists(uuid, uuid), app.live_intros(uuid, uuid, uuid)
  to fafa_app;
