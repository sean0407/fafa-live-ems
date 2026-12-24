-- 背景音樂（AC-BGM-02、03）：每場活動選自動或手動、每種場景放哪一首、哪一頁出場另外指定。
--
-- * events.music：{"mode": "auto"|"manual", "spots": {"draw": "曲子代號"}}。沒選過的不記，程式用推薦的第一首。沒有個資。
-- * intros.music：這一頁另外指定的曲子；null 是照這一類的。
-- * 有哪些曲子由程式決定（packages/core/src/music.ts），這裡只管代號的寫法與大小。
--
-- 上線順序：先套用這個 migration，再部署 API（新版 API 讀舞台清單時會一起讀）。
--
-- 回滾（先回滾前端與 API，再回滾資料庫）：
--   1. app.copy_setup、app.intros_json 換回 20270112000041 的版本。
--   2. drop function app.music_get(uuid), app.music_save(uuid, jsonb), app.intro_music(uuid, uuid, text), app.live_music(uuid, uuid, uuid)。
--   3. alter table public.intros drop column music; alter table public.events drop column music。

alter table public.events add column music jsonb not null default '{}'::jsonb
  constraint events_music check (jsonb_typeof(music) = 'object' and octet_length(music::text) <= 2000);
alter table public.intros add column music text constraint intros_music check (music ~ '^[a-z0-9-]{1,24}$');

create or replace function app.intros_json(p_event uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', i.id, 'kind', i.kind, 'name', i.name, 'title', i.title, 'line', i.line, 'hash', i.hash, 'music', i.music)
    order by i.position, i.created_at, i.id), '[]'::jsonb)
  from public.intros i where i.event_id = p_event
$$;

create function app.music_get(p_event uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v jsonb;
begin
  select e.music into v from public.events e where e.id = p_event and e.org_id = app.authorized_org();
  if v is null then raise exception 'fafa:event_not_found'; end if;
  return v;
end $$;

-- 只改有給的：mode，或某幾種場景的曲子。兩個人同時改不同的場景，不會互相蓋掉。
create function app.music_save(p_event uuid, p_change jsonb) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.lock_open_event(p_event);
begin
  if jsonb_typeof(p_change) is distinct from 'object' or exists (select 1 from jsonb_object_keys(p_change) k where k not in ('mode', 'spots'))
     or (p_change ? 'mode' and coalesce(p_change->>'mode', '') not in ('auto', 'manual'))
     or (p_change ? 'spots' and (jsonb_typeof(p_change->'spots') <> 'object' or exists (
       select 1 from jsonb_each(p_change->'spots') s
       where s.key not in ('welcome', 'standby', 'host', 'show', 'guest', 'draw', 'quiz', 'winners') or jsonb_typeof(s.value) <> 'string' or s.value #>> '{}' !~ '^[a-z0-9-]{1,24}$'))) then
    raise exception 'fafa:bad_music';
  end if;
  update public.events e set music = e.music || (p_change - 'spots')
      || jsonb_build_object('spots', coalesce(e.music->'spots', '{}'::jsonb) || coalesce(p_change->'spots', '{}'::jsonb))
    where e.id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'music.save', p_change);
end $$;

-- 這一頁出場另外指定的曲子；null 是照這一類的。
create function app.intro_music(p_event uuid, p_id uuid, p_music text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.lock_open_event(p_event);
begin
  if p_music !~ '^[a-z0-9-]{1,24}$' then raise exception 'fafa:bad_music'; end if;
  update public.intros i set music = p_music, updated_at = now() where i.id = p_id and i.event_id = p_event;
  if not found then raise exception 'fafa:intro_not_found'; end if;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'music.save', jsonb_build_object('intro', p_id, 'music', p_music));
end $$;

-- 控台與舞台要的設定。身分的規則和 app.live_intros 一樣，不對就回 null。
create function app.live_music(p_event uuid, p_user uuid, p_pairing uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_ok boolean;
begin
  if p_pairing is not null then
    v_ok := exists (select 1 from app.stage_pairs_valid(p_event, array[p_pairing]));
  else
    v_ok := p_user is not null and exists (select 1 from app.event_members(p_event, array[p_user]));
  end if;
  if not v_ok then return null; end if;
  return (select e.music from public.events e where e.id = p_event);
end $$;

-- 複製活動與開始彩排共用：和 20270112000041 相同，多了音樂的設定。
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
  insert into public.intros (org_id, event_id, kind, name, title, line, position, content_type, bytes, hash, music)
    select i.org_id, p_to, i.kind, i.name, i.title, i.line, i.position, i.content_type, i.bytes, i.hash, i.music
    from public.intros i where i.event_id = p_from;

  -- 背景音樂的設定
  update public.events e set music = f.music from public.events f where e.id = p_to and f.id = p_from;
end $$;

revoke all on function app.music_get(uuid), app.music_save(uuid, jsonb), app.intro_music(uuid, uuid, text), app.live_music(uuid, uuid, uuid), app.intros_json(uuid), app.copy_setup(uuid, uuid)
  from public, anon, authenticated, fafa_app;
grant execute on function app.music_get(uuid), app.music_save(uuid, jsonb), app.intro_music(uuid, uuid, text), app.live_music(uuid, uuid, uuid) to fafa_app;
