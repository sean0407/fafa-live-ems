-- 彩排開著時，正式活動後來改的外觀與素材自動帶到彩排分身（AC-CUS-13）
--
-- * 帶過去的：主題、主色、大螢幕的文字、位置、字體、遮罩、得獎者顯示、規則與領獎說明、背景音樂、logo 與背景圖、全螢幕圖片、出場頁。
-- * 不帶的：名單、報到、獎項、題庫、抽獎紀錄、流程表。彩排已經抽過、答過的不會變。只有正式活動 → 分身這個方向。
-- * 用觸發器做，不管從哪一個函式改都跟得上。鎖的順序和開始、結束彩排一樣：先正式活動、再分身。
-- * stage_images、intros 多 source_id：分身裡的這一張是從哪一張來的。分身自己加的沒有，不會被動到。
-- * app.rehearsal_twin：這場現在的分身與對應的那一張，API 用來通知分身的舞台。
--
-- 上線前就開著的彩排：同一張圖（內容、名稱都一樣而且只有一張）會對起來，對不起來的照舊，重新開始彩排就會對上。
-- 上線順序：先套用這個 migration，再部署 API。舊版 API 配新的資料庫照常能用（分身的舞台要重新整理才看到新圖）。
-- 退回：先退回舊版 API，再執行
--   drop trigger rehearsal_look on public.events; drop trigger rehearsal_assets on public.event_assets;
--   drop trigger rehearsal_images on public.stage_images; drop trigger rehearsal_intros on public.intros;
--   drop function app.sync_look(), app.sync_assets(), app.sync_images(), app.sync_intros(), app.rehearsal_live(uuid), app.look_settings(jsonb), app.rehearsal_twin(uuid, uuid);
--   app.copy_setup 換回 20270127000056 的版本；alter table public.stage_images drop column source_id; alter table public.intros drop column source_id。

alter table public.stage_images add column source_id uuid;
alter table public.intros add column source_id uuid;

update public.stage_images c set source_id = s.id
  from public.events x, public.stage_images s
  where x.id = c.event_id and x.rehearsal_of = s.event_id and s.hash = c.hash and s.name = c.name
    and (select count(*) from public.stage_images o where o.event_id = s.event_id and o.hash = s.hash and o.name = s.name) = 1
    and (select count(*) from public.stage_images o where o.event_id = c.event_id and o.hash = c.hash and o.name = c.name) = 1;
update public.intros c set source_id = s.id
  from public.events x, public.intros s
  where x.id = c.event_id and x.rehearsal_of = s.event_id and s.kind = c.kind and s.name = c.name and s.title = c.title and s.line = c.line and s.hash is not distinct from c.hash
    and (select count(*) from public.intros o where o.event_id = s.event_id and o.kind = s.kind and o.name = s.name) = 1
    and (select count(*) from public.intros o where o.event_id = c.event_id and o.kind = c.kind and o.name = c.name) = 1;
create unique index stage_images_source on public.stage_images (event_id, source_id) where source_id is not null;
create unique index intros_source on public.intros (event_id, source_id) where source_id is not null;

-- 其餘同 20270127000056
create or replace function app.copy_setup(p_from uuid, p_to uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_new uuid;
  -- 原本的編號 → 複製出來的編號（節目流程表要指到新的那一份）
  v_map jsonb := '{}'::jsonb;
  v_flow jsonb;
  -- 彩排分身要記得是從哪一張來的，正式活動之後改了才跟得上；複製成新的活動不用
  v_twin boolean := exists (select 1 from public.events x where x.id = p_to and x.rehearsal_of = p_from);
  r record;
  q record;
begin
  -- 獎項：只複製後台設定的；現場加碼、指定頒獎、問答名次的獎是那一場現場產生的，不帶過去
  for r in select * from public.prizes p where p.event_id = p_from and p.kind = 'normal' order by p.position, p.created_at, p.id loop
    insert into public.prizes (org_id, event_id, name, quantity, per_draw, position, provider, value, kind, animation, rules, prize_type, value_basis, auto_reveal)
      values (r.org_id, p_to, r.name, r.quantity, r.per_draw, r.position, r.provider, r.value, r.kind, r.animation, r.rules, r.prize_type, r.value_basis, r.auto_reveal)
      returning id into v_new;
    v_map := v_map || jsonb_build_object(r.id, v_new);
    insert into public.prize_images (prize_id, org_id, event_id, content_type, bytes, hash)
      select v_new, i.org_id, p_to, i.content_type, i.bytes, i.hash from public.prize_images i where i.prize_id = r.id;
  end loop;

  for r in select * from public.quizzes z where z.event_id = p_from order by z.position, z.created_at, z.id loop
    insert into public.quizzes (org_id, event_id, name, position) values (r.org_id, p_to, r.name, r.position) returning id into v_new;
    v_map := v_map || jsonb_build_object(r.id, v_new);
    for q in select * from public.questions x where x.quiz_id = r.id order by x.position loop
      with made as (
        insert into public.questions (org_id, event_id, quiz_id, position, kind, text, options, answer, time_limit, points)
          values (q.org_id, p_to, v_new, q.position, q.kind, q.text, q.options, q.answer, q.time_limit, q.points)
          returning id)
      insert into public.question_images (question_id, org_id, event_id, content_type, bytes, hash)
        select made.id, i.org_id, p_to, i.content_type, i.bytes, i.hash from made join public.question_images i on i.question_id = q.id;
    end loop;
  end loop;

  v_map := v_map || coalesce((select jsonb_object_agg(s.id, gen_random_uuid()) from public.stage_images s where s.event_id = p_from), '{}'::jsonb)
                 || coalesce((select jsonb_object_agg(i.id, gen_random_uuid()) from public.intros i where i.event_id = p_from), '{}'::jsonb);

  -- 舞台圖片（名稱、順序、圖片都帶）
  insert into public.stage_images (id, org_id, event_id, name, position, content_type, bytes, hash, source_id)
    select (v_map->>s.id::text)::uuid, s.org_id, p_to, s.name, s.position, s.content_type, s.bytes, s.hash, case when v_twin then s.id end
    from public.stage_images s where s.event_id = p_from;

  -- 出場頁（文字、照片、順序都帶；影片存在舞台電腦，不在資料庫裡）
  insert into public.intros (id, org_id, event_id, kind, name, title, line, position, content_type, bytes, hash, music, source_id)
    select (v_map->>i.id::text)::uuid, i.org_id, p_to, i.kind, i.name, i.title, i.line, i.position, i.content_type, i.bytes, i.hash, i.music, case when v_twin then i.id end
    from public.intros i where i.event_id = p_from;

  -- 背景音樂的設定
  update public.events e set music = f.music from public.events f where e.id = p_to and f.id = p_from;

  -- 節目流程表：指到複製出來的獎項、題庫、出場頁、圖片；沒有帶過去的（例如現場加碼）拿掉
  select f.settings->'flow' into v_flow from public.events f where f.id = p_from;
  update public.events e
    set settings = case when jsonb_typeof(v_flow) = 'array' then jsonb_set(e.settings, '{flow}', coalesce((
          select jsonb_agg(case when x.i ? 'ref' then jsonb_set(x.i, '{ref}', v_map->(x.i->>'ref')) else x.i end order by x.n)
          from jsonb_array_elements(v_flow) with ordinality x(i, n) where not x.i ? 'ref' or v_map ? (x.i->>'ref')), '[]'::jsonb))
        else e.settings - 'flow' end
    where e.id = p_to;
end $$;

-- 還能改的分身（結束、唯讀的留著當紀錄）；順便鎖住
create function app.rehearsal_live(p_event uuid) returns uuid
language sql security definer set search_path = public, pg_temp as $$
  select x.id from public.events x where x.rehearsal_of = p_event and x.status not in ('ended', 'readonly') for update
$$;

-- settings 裡屬於外觀的那幾項
create function app.look_settings(p jsonb) returns jsonb
language sql immutable set search_path = public, pg_temp as $$
  select coalesce(jsonb_object_agg(k.key, k.value), '{}'::jsonb) from jsonb_each(coalesce(p, '{}'::jsonb)) k
    where k.key = any (array['flat', 'shade', 'winner', 'draw_rules', 'claim_note', 'texts', 'layout', 'font'])
$$;

create function app.sync_look() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare v uuid;
begin
  -- 流程、示範名單這些也存在 settings：外觀沒變就不動分身
  if new.theme is not distinct from old.theme and new.primary_color is not distinct from old.primary_color and new.music is not distinct from old.music
     and app.look_settings(new.settings) = app.look_settings(old.settings) then return null; end if;
  v := app.rehearsal_live(new.id);
  if v is not null then
    update public.events e set theme = new.theme, primary_color = new.primary_color, music = new.music,
        settings = (e.settings - array['flat', 'shade', 'winner', 'draw_rules', 'claim_note', 'texts', 'layout', 'font']) || app.look_settings(new.settings)
      where e.id = v;
  end if;
  return null;
end $$;
create trigger rehearsal_look after update of theme, primary_color, music, settings on public.events
  for each row when (new.rehearsal_of is null) execute function app.sync_look();

create function app.sync_assets() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare v uuid := app.rehearsal_live(case when tg_op = 'DELETE' then old.event_id else new.event_id end);
begin
  if v is null then return null; end if;
  if tg_op = 'DELETE' then
    delete from public.event_assets a where a.event_id = v and a.kind = old.kind;
  else
    insert into public.event_assets (event_id, org_id, kind, content_type, bytes, hash) values (v, new.org_id, new.kind, new.content_type, new.bytes, new.hash)
      on conflict (event_id, kind) do update set content_type = excluded.content_type, bytes = excluded.bytes, hash = excluded.hash;
  end if;
  return null;
end $$;
create trigger rehearsal_assets after insert or update or delete on public.event_assets for each row execute function app.sync_assets();

create function app.sync_images() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare v uuid := app.rehearsal_live(case when tg_op = 'DELETE' then old.event_id else new.event_id end);
begin
  if v is null then return null; end if;
  if tg_op = 'DELETE' then
    delete from public.stage_images s where s.event_id = v and s.source_id = old.id;
  elsif tg_op = 'INSERT' then
    insert into public.stage_images (org_id, event_id, name, position, content_type, bytes, hash, source_id)
      values (new.org_id, v, new.name, new.position, new.content_type, new.bytes, new.hash, new.id);
  else
    update public.stage_images s set name = new.name, position = new.position, content_type = new.content_type, bytes = new.bytes, hash = new.hash, updated_at = new.updated_at
      where s.event_id = v and s.source_id = new.id;
  end if;
  return null;
end $$;
create trigger rehearsal_images after insert or update or delete on public.stage_images for each row execute function app.sync_images();

create function app.sync_intros() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare v uuid := app.rehearsal_live(case when tg_op = 'DELETE' then old.event_id else new.event_id end);
begin
  if v is null then return null; end if;
  if tg_op = 'DELETE' then
    delete from public.intros i where i.event_id = v and i.source_id = old.id;
  elsif tg_op = 'INSERT' then
    insert into public.intros (org_id, event_id, kind, name, title, line, position, content_type, bytes, hash, music, source_id)
      values (new.org_id, v, new.kind, new.name, new.title, new.line, new.position, new.content_type, new.bytes, new.hash, new.music, new.id);
  else
    update public.intros i set kind = new.kind, name = new.name, title = new.title, line = new.line, position = new.position,
        content_type = new.content_type, bytes = new.bytes, hash = new.hash, music = new.music, updated_at = new.updated_at
      where i.event_id = v and i.source_id = new.id;
  end if;
  return null;
end $$;
create trigger rehearsal_intros after insert or update or delete on public.intros for each row execute function app.sync_intros();

create function app.rehearsal_twin(p_event uuid, p_item uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object('event', x.id, 'item', coalesce(
      (select s.id from public.stage_images s where s.event_id = x.id and s.source_id = p_item),
      (select i.id from public.intros i where i.event_id = x.id and i.source_id = p_item)))
  from public.events x where x.rehearsal_of = p_event and x.org_id = app.authorized_org()
$$;

revoke all on function app.rehearsal_live(uuid), app.look_settings(jsonb), app.sync_look(), app.sync_assets(), app.sync_images(), app.sync_intros(), app.rehearsal_twin(uuid, uuid) from public, anon, authenticated;
grant execute on function app.rehearsal_twin(uuid, uuid) to fafa_app;
