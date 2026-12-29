-- 節目流程表：整場的順序，控台照著一路按「下一步」（T59，AC-CON-19）
--
-- * 存在 events.settings 的 flow：[{ id, k, ref? }]。k 是哪一種（報到、出場、抽獎…），ref 指到獎項、題庫、出場頁或圖片。
--   只有編號，沒有名字；沒排過（沒有這一格）時，畫面照常見順序先排好。指到的東西刪掉了，畫面自己略過那一列。
-- * app.flow_get：流程與可以排進去的節目。app.flow_put：整份存；p_was 是看到的那一份，和現在的不一樣就不存。
-- * app.live_flow：控台的離線資料包帶著流程（和出場頁同一種檢查：這家公司的成員才給）。
-- * app.copy_setup：複製活動與彩排分身的流程，指到複製出來的那一份。
--
-- 上線順序：先套用，再部署 API 與前端。舊版 API 配新的資料庫可以照常用。
-- 回滾（先回滾前端與 API）：drop function app.flow_get(uuid); drop function app.flow_put(uuid, jsonb, jsonb); drop function app.live_flow(uuid, uuid);
--   app.copy_setup 換回 20270113000042 的版本。settings 裡的 flow 留著沒有影響（舊版不讀它）。

create function app.flow_get(p_event uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v jsonb;
begin
  select jsonb_build_object(
    'items', case when jsonb_typeof(e.settings->'flow') = 'array' then e.settings->'flow' end,
    'intros', coalesce((select jsonb_agg(jsonb_build_object('id', i.id, 'kind', i.kind, 'name', i.name) order by i.position, i.created_at, i.id) from public.intros i where i.event_id = e.id), '[]'::jsonb),
    'prizes', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name, 'quantity', p.quantity,
      'left', p.quantity - (select count(*) from app.valid_winners(e.id) w where w.prize_id = p.id)) order by p.position, p.created_at, p.id) from public.prizes p where p.event_id = e.id and p.kind in ('normal', 'bonus')), '[]'::jsonb),
    'quizzes', coalesce((select jsonb_agg(jsonb_build_object('id', z.id, 'name', z.name, 'count', (select count(*) from public.questions x where x.quiz_id = z.id)) order by z.position, z.created_at, z.id) from public.quizzes z where z.event_id = e.id), '[]'::jsonb),
    'images', coalesce((select jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name) order by s.position, s.created_at, s.id) from public.stage_images s where s.event_id = e.id), '[]'::jsonb))
    into v from public.events e where e.id = p_event and e.org_id = app.authorized_org();
  if v is null then raise exception 'fafa:event_not_found'; end if;
  return v;
end $$;

create function app.flow_put(p_event uuid, p_items jsonb, p_was jsonb) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.lock_open_event(p_event);
  v_now jsonb;
begin
  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) > 200 then raise exception 'fafa:bad_flow'; end if;
  -- 指到的一定是這場活動自己的東西
  if exists (select 1 from jsonb_array_elements(p_items) x where case x->>'k'
      when 'prize' then not exists (select 1 from public.prizes p where p.event_id = p_event and p.id::text = x->>'ref')
      when 'quiz' then not exists (select 1 from public.quizzes z where z.event_id = p_event and z.id::text = x->>'ref')
      when 'intro' then not exists (select 1 from public.intros i where i.event_id = p_event and i.id::text = x->>'ref')
      when 'image' then not exists (select 1 from public.stage_images s where s.event_id = p_event and s.id::text = x->>'ref')
      else x ? 'ref' or coalesce(x->>'k', '') not in ('welcome', 'standby', 'rules', 'winners') end) then raise exception 'fafa:flow_changed'; end if;
  select coalesce(nullif(e.settings->'flow', 'null'::jsonb), 'null'::jsonb) into v_now from public.events e where e.id = p_event;
  -- 同一份再送一次：上次其實存好了
  if v_now = p_items then return; end if;
  if v_now is distinct from coalesce(p_was, 'null'::jsonb) then raise exception 'fafa:flow_changed'; end if;
  update public.events set settings = jsonb_set(settings, '{flow}', p_items) where id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.flow', jsonb_build_object('count', jsonb_array_length(p_items)));
end $$;

create function app.live_flow(p_event uuid, p_user uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select case when jsonb_typeof(e.settings->'flow') = 'array' then e.settings->'flow' end from public.events e
  where e.id = p_event and p_user is not null and exists (select 1 from app.event_members(p_event, array[p_user]))
$$;

revoke all on function app.live_flow(uuid, uuid) from public, anon, authenticated;
grant execute on function app.live_flow(uuid, uuid) to fafa_app;
revoke all on function app.flow_get(uuid), app.flow_put(uuid, jsonb, jsonb) from public, anon, authenticated;
grant execute on function app.flow_get(uuid), app.flow_put(uuid, jsonb, jsonb) to fafa_app;

-- 其餘同 20270113000042
create or replace function app.copy_setup(p_from uuid, p_to uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_new uuid;
  -- 原本的編號 → 複製出來的編號（節目流程表要指到新的那一份）
  v_map jsonb := '{}'::jsonb;
  v_flow jsonb;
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
  insert into public.stage_images (id, org_id, event_id, name, position, content_type, bytes, hash)
    select (v_map->>s.id::text)::uuid, s.org_id, p_to, s.name, s.position, s.content_type, s.bytes, s.hash
    from public.stage_images s where s.event_id = p_from;

  -- 出場頁（文字、照片、順序都帶；影片存在舞台電腦，不在資料庫裡）
  insert into public.intros (id, org_id, event_id, kind, name, title, line, position, content_type, bytes, hash, music)
    select (v_map->>i.id::text)::uuid, i.org_id, p_to, i.kind, i.name, i.title, i.line, i.position, i.content_type, i.bytes, i.hash, i.music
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
