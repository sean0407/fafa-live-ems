-- 舞台圖片（AC-LIV-01）：主辦在後台上傳幾張圖（贊助商、菜單、節目表），當晚在控台一鍵切到舞台。
--
-- * 每場最多 10 張；圖片和背景圖一樣存在資料庫（600 KB 以內、只收 PNG／JPEG／WebP），由 API 讀出來。
--   寫入只能經由下面的函式（確認是這個組織的成員、活動還沒結束）。
-- * 圖片會投在大螢幕上，不是機密：知道活動編號、圖片編號與指紋就能讀（和獎項圖片一樣）。
--   清單（名稱）只給這場活動的成員與有效配對的舞台。
-- * 圖片不含個資：不在 90 天的清除裡，整場活動刪除時跟著刪。
-- * 複製活動與開始彩排用的 app.copy_setup 一起帶走舞台圖片。
--
-- 上線順序：先套用這個 migration，再部署 API（新版 API 的離線資料包會呼叫 app.live_stage_images，沒有它就下載不了）。
--
-- 回滾（先回滾前端與 API，再回滾資料庫）：
--   1. app.copy_setup 換回 20261229000027 的版本。
--   2. drop function app.stage_images_json(uuid), app.stage_image_list(uuid), app.stage_image_add(uuid, text, text, bytea),
--      app.stage_image_rename(uuid, uuid, text), app.stage_image_order(uuid, uuid[]), app.stage_image_delete(uuid, uuid),
--      app.stage_image(uuid, uuid, text), app.stage_image_exists(uuid, uuid, text), app.live_stage_images(uuid, uuid, uuid)。
--   3. drop table public.stage_images; delete from public.data_registry where table_name = 'stage_images'。
--   操作紀錄裡的 stage_image.* 留著沒有影響（舊版顯示原始代碼）。

create table public.stage_images (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  event_id uuid not null,
  name text not null check (char_length(name) between 1 and 40 and name = btrim(name)),
  position integer not null default 0,
  content_type text not null check (content_type in ('image/png', 'image/jpeg', 'image/webp')),
  bytes bytea not null,
  hash text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (event_id, org_id) references public.events(id, org_id) on delete cascade,
  constraint stage_images_size check (octet_length(bytes) between 1 and 614400),
  -- 檔案開頭要真的是這種圖片（和背景圖同一套）
  constraint stage_images_is_image check (
    (content_type = 'image/png' and substring(bytes from 1 for 8) = '\x89504e470d0a1a0a'::bytea)
    or (content_type = 'image/jpeg' and substring(bytes from 1 for 3) = '\xffd8ff'::bytea)
    or (content_type = 'image/webp' and substring(bytes from 1 for 4) = '\x52494646'::bytea and substring(bytes from 9 for 4) = '\x57454250'::bytea)
  )
);
create index stage_images_event_idx on public.stage_images(event_id, position, created_at);
alter table public.stage_images enable row level security;
revoke all on public.stage_images from anon, authenticated, fafa_app;
-- 不給 fafa_app 直接權限：讀寫都經由下面的函式。
insert into public.data_registry (table_name, has_personal_data, retention, purge) values
  ('stage_images', false, '主辦上傳的舞台圖片；與活動同時刪除', 'with_event');

-- 這場活動的舞台圖片，照順序（內部用）。hash 是圖片網址裡的指紋。
create function app.stage_images_json(p_event uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name, 'hash', s.hash) order by s.position, s.created_at, s.id), '[]'::jsonb)
  from public.stage_images s where s.event_id = p_event
$$;

-- 後台 -------------------------------------------------------------------------
create function app.stage_image_list(p_event uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.authorized_org();
begin
  if not exists (select 1 from public.events e where e.id = p_event and e.org_id = v_org) then raise exception 'fafa:event_not_found'; end if;
  return app.stage_images_json(p_event);
end $$;

-- 新增一張，排在最後面。lock_open_event 鎖住活動：兩個人同時上傳也不會超過 10 張。
create function app.stage_image_add(p_event uuid, p_name text, p_type text, p_bytes bytea) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.lock_open_event(p_event);
  v_name text := btrim(coalesce(p_name, ''));
  v_id uuid;
begin
  if char_length(v_name) not between 1 and 40 then raise exception 'fafa:bad_stage_image_name'; end if;
  if (select count(*) from public.stage_images s where s.event_id = p_event) >= 10 then raise exception 'fafa:too_many_stage_images'; end if;
  insert into public.stage_images (org_id, event_id, name, position, content_type, bytes, hash)
    values (v_org, p_event, v_name, (select coalesce(max(s.position), 0) + 1 from public.stage_images s where s.event_id = p_event),
            p_type, p_bytes, substr(encode(sha256(p_bytes), 'hex'), 1, 16))
    returning id into v_id;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'stage_image.add', jsonb_build_object('image', v_id));
  return v_id;
end $$;

create function app.stage_image_rename(p_event uuid, p_id uuid, p_name text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.lock_open_event(p_event);
  v_name text := btrim(coalesce(p_name, ''));
begin
  if char_length(v_name) not between 1 and 40 then raise exception 'fafa:bad_stage_image_name'; end if;
  update public.stage_images s set name = v_name, updated_at = now() where s.id = p_id and s.event_id = p_event;
  if not found then raise exception 'fafa:stage_image_not_found'; end if;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'stage_image.rename', jsonb_build_object('image', p_id));
end $$;

-- p_ids 要剛好是這場活動的每一張（別人剛新增或刪除過就不改，請對方重新整理）。
create function app.stage_image_order(p_event uuid, p_ids uuid[]) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.lock_open_event(p_event);
begin
  if (select count(*) from public.stage_images s where s.event_id = p_event) <> coalesce(cardinality(p_ids), 0)
     or (select count(distinct x) from unnest(p_ids) x) <> coalesce(cardinality(p_ids), 0)
     or exists (select 1 from unnest(p_ids) x where not exists (select 1 from public.stage_images s where s.id = x and s.event_id = p_event)) then
    raise exception 'fafa:stage_image_not_found';
  end if;
  update public.stage_images s set position = o.n, updated_at = now()
    from unnest(p_ids) with ordinality as o(id, n) where s.id = o.id and s.event_id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'stage_image.order', '{}'::jsonb);
end $$;

create function app.stage_image_delete(p_event uuid, p_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.lock_open_event(p_event);
begin
  delete from public.stage_images s where s.id = p_id and s.event_id = p_event;
  if not found then raise exception 'fafa:stage_image_not_found'; end if;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'stage_image.delete', jsonb_build_object('image', p_id));
end $$;

-- 現場 -------------------------------------------------------------------------
-- 公開：讀一張圖。指紋要一樣才給（刪掉的圖，舊網址讀不到）。
create function app.stage_image(p_event uuid, p_id uuid, p_hash text) returns table (content_type text, bytes bytea)
language sql stable security definer set search_path = public, pg_temp as $$
  select s.content_type, s.bytes from public.stage_images s
  where s.event_id = p_event and s.id = p_id and s.hash = p_hash
$$;

-- 房間切到自訂圖片之前確認這張還在（不把圖片本身搬出來）。
create function app.stage_image_exists(p_event uuid, p_id uuid, p_hash text) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from public.stage_images s where s.event_id = p_event and s.id = p_id and s.hash = p_hash)
$$;

-- 控台與舞台要的清單。p_user：登入的成員；p_pairing：用配對碼接上的舞台。兩個都不對就回 null（和 app.stage_board 一樣）。
create function app.live_stage_images(p_event uuid, p_user uuid, p_pairing uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_ok boolean;
begin
  if p_pairing is not null then
    v_ok := exists (select 1 from app.stage_pairs_valid(p_event, array[p_pairing]));
  else
    v_ok := p_user is not null and exists (select 1 from app.event_members(p_event, array[p_user]));
  end if;
  if not v_ok then return null; end if;
  return app.stage_images_json(p_event);
end $$;

-- 複製活動與開始彩排共用：和 20261229000027 相同，最後多了舞台圖片。
create or replace function app.copy_setup(p_from uuid, p_to uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_new uuid;
  r record;
  q record;
begin
  -- 獎項：只複製後台設定的；現場加碼、指定頒獎、問答名次的獎是那一場現場產生的，不帶過去
  for r in select * from public.prizes p where p.event_id = p_from and p.kind = 'normal' order by p.position, p.created_at, p.id loop
    insert into public.prizes (org_id, event_id, name, quantity, per_draw, position, provider, value, kind, animation, rules, prize_type, value_basis)
      values (r.org_id, p_to, r.name, r.quantity, r.per_draw, r.position, r.provider, r.value, r.kind, r.animation, r.rules, r.prize_type, r.value_basis)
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
end $$;

revoke all on function
  app.stage_images_json(uuid), app.stage_image_list(uuid), app.stage_image_add(uuid, text, text, bytea), app.stage_image_rename(uuid, uuid, text),
  app.stage_image_order(uuid, uuid[]), app.stage_image_delete(uuid, uuid), app.stage_image(uuid, uuid, text), app.stage_image_exists(uuid, uuid, text),
  app.live_stage_images(uuid, uuid, uuid)
  from public, anon, authenticated, fafa_app;
revoke all on function app.copy_setup(uuid, uuid) from public, anon, authenticated, fafa_app;
grant execute on function
  app.stage_image_list(uuid), app.stage_image_add(uuid, text, text, bytea), app.stage_image_rename(uuid, uuid, text),
  app.stage_image_order(uuid, uuid[]), app.stage_image_delete(uuid, uuid), app.stage_image(uuid, uuid, text), app.stage_image_exists(uuid, uuid, text),
  app.live_stage_images(uuid, uuid, uuid)
  to fafa_app;
