-- T02a：主題。一場活動的舞台、參加者頁、控台、報到站可以在三種樣子之間切換：
-- newspaper（號外）、broadcast（轉播）、ticket（摸彩券，預設）。
--
-- * events.theme：只收這三個值。既有的活動一律是 ticket。
-- * 主視覺資料（app.look_json）多帶 theme；舞台、參加者頁、報到站、離線包都從這裡讀，所以不必各自改。
-- * 改主題走跟主色一樣的檢查（app.lock_open_event）：只有這個組織的成員、活動沒結束才能改；記進操作紀錄。
--   應用程式的角色不能直接改這一欄（events 的 update 權限只開了名稱、日期、設定）。
-- * 複製活動、彩排的分身都帶走主題。
--
-- 回滾：
--   drop function app.set_event_theme(uuid, text);
--   app.look_json、app.rehearsal_start 換回 20261217000015 的版本，app.copy_event 換回 20261215000009 的版本
--   （都是把 theme 那一欄拿掉）；
--   alter table public.events drop column theme;
--   順序：先回滾前端與 API，再回滾資料庫。讀取端看不到 theme 時會當成 ticket，但新版 API 改主題時會呼叫
--   app.set_event_theme，資料庫先回滾的話這個呼叫會失敗。

alter table public.events
  add column theme text not null default 'ticket'
  constraint events_theme_check check (theme in ('newspaper', 'broadcast', 'ticket'));

-- 主視覺：多帶主題。
create or replace function app.look_json(p_event uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'theme', e.theme,
    'primary', e.primary_color,
    'trial', e.activated_at is null,
    'rehearsal', e.rehearsal_of is not null,
    'assets', coalesce((select jsonb_object_agg(a.kind, a.hash) from public.event_assets a where a.event_id = e.id), '{}'::jsonb))
  from public.events e where e.id = p_event
$$;
revoke all on function app.look_json(uuid) from public, anon, authenticated;

-- 改主題：跟改主色同一套檢查（組織成員、活動沒結束），並記進操作紀錄。
create function app.set_event_theme(p_event uuid, p_theme text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.lock_open_event(p_event);
begin
  if p_theme is null or p_theme not in ('newspaper', 'broadcast', 'ticket') then raise exception 'fafa:bad_theme'; end if;
  update public.events set theme = p_theme where id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.branding', jsonb_build_object('item', 'theme', 'theme', p_theme));
end $$;
revoke all on function app.set_event_theme(uuid, text) from public, anon, authenticated;
grant execute on function app.set_event_theme(uuid, text) to fafa_app;

-- 複製活動：多帶主題（其餘同 20261215000009）。
create or replace function app.copy_event(p_event uuid, p_code text, p_name text, p_date date) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v_id uuid;
begin
  insert into public.events (org_id, code, name, event_date, settings, primary_color, theme, walk_in_lottery, self_checkin, welcome_names, copied_from)
  select e.org_id, p_code, p_name, p_date, e.settings, e.primary_color, e.theme, e.walk_in_lottery, e.self_checkin, e.welcome_names, e.id
    from public.events e where e.id = p_event and e.org_id = v_org
  returning id into v_id;
  if v_id is null then raise exception 'fafa:event_not_found'; end if;
  insert into public.event_assets (event_id, org_id, kind, content_type, bytes, hash)
    select v_id, a.org_id, a.kind, a.content_type, a.bytes, a.hash
    from public.event_assets a where a.event_id = p_event and a.org_id = v_org and a.kind <> 'seatmap';
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, v_id, app.current_user_id(), 'event.copy', jsonb_build_object('from_event', p_event));
  return v_id;
end $$;

-- 彩排的分身：多帶主題（其餘同 20261217000015，一個字都沒動）。
create or replace function app.rehearsal_start(p_event uuid, p_code text, p_all_here boolean) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  e public.events;
  v_id uuid;
  v_new uuid;
  r record;
  q record;
begin
  if v_org is null then raise exception 'fafa:not_member'; end if;
  select * into e from public.events where id = p_event and org_id = v_org for update;
  if e.id is null then raise exception 'fafa:event_not_found'; end if;
  if e.rehearsal_of is not null then raise exception 'fafa:is_rehearsal'; end if;
  if e.status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  select x.id into v_id from public.events x where x.rehearsal_of = p_event;
  if v_id is not null then return jsonb_build_object('id', v_id, 'created', false); end if;

  insert into public.events (org_id, code, name, event_date, starts_at, activated_at, attendee_limit, settings, primary_color, theme,
                             walk_in_lottery, self_checkin, welcome_names, short_id_seq, rehearsal_of)
    -- 名稱加上「【彩排】」：匯出的清冊、手機頁、報到站、後台標題都用活動名稱，這樣每個地方都看得出是彩排
    values (e.org_id, p_code, left('【彩排】' || e.name, 100), e.event_date, e.starts_at, e.activated_at, e.attendee_limit, e.settings, e.primary_color, e.theme,
            e.walk_in_lottery, e.self_checkin, e.welcome_names, e.short_id_seq, e.id)
    returning id into v_id;

  insert into public.attendees (org_id, event_id, short_id, employee_no, name, department, table_label, category, source,
                                lottery_eligible, hire_date, diet, tags, note)
    select a.org_id, v_id, a.short_id, a.employee_no, a.name, a.department, a.table_label, a.category, a.source,
           a.lottery_eligible, a.hire_date, a.diet, a.tags, a.note
    from public.attendees a where a.event_id = p_event;

  insert into public.event_assets (event_id, org_id, kind, content_type, bytes, hash)
    select v_id, s.org_id, s.kind, s.content_type, s.bytes, s.hash from public.event_assets s where s.event_id = p_event;

  -- 獎項：只複製後台設定的；現場加碼、指定頒獎、問答名次的獎是正式活動現場產生的，不帶過去
  for r in select * from public.prizes p where p.event_id = p_event and p.kind = 'normal' order by p.position, p.created_at, p.id loop
    insert into public.prizes (org_id, event_id, name, quantity, per_draw, position, provider, value, kind, animation, rules, prize_type, value_basis)
      values (r.org_id, v_id, r.name, r.quantity, r.per_draw, r.position, r.provider, r.value, r.kind, r.animation, r.rules, r.prize_type, r.value_basis)
      returning id into v_new;
    insert into public.prize_images (prize_id, org_id, event_id, content_type, bytes, hash)
      select v_new, i.org_id, v_id, i.content_type, i.bytes, i.hash from public.prize_images i where i.prize_id = r.id;
  end loop;

  for r in select * from public.quizzes z where z.event_id = p_event order by z.position, z.created_at, z.id loop
    insert into public.quizzes (org_id, event_id, name, position) values (r.org_id, v_id, r.name, r.position) returning id into v_new;
    for q in select * from public.questions x where x.quiz_id = r.id order by x.position loop
      with made as (
        insert into public.questions (org_id, event_id, quiz_id, position, kind, text, options, answer, time_limit, points)
          values (q.org_id, v_id, v_new, q.position, q.kind, q.text, q.options, q.answer, q.time_limit, q.points)
          returning id)
      insert into public.question_images (question_id, org_id, event_id, content_type, bytes, hash)
        select made.id, i.org_id, v_id, i.content_type, i.bytes, i.hash from made join public.question_images i on i.question_id = q.id;
    end loop;
  end loop;

  -- 彩排一開始就開放報到（分片數和正式的同一個算法）
  perform app.open_checkin(v_id);
  if coalesce(p_all_here, false) then
    insert into public.checkin_events (id, org_id, event_id, attendee_id, kind, method, station_id, occurred_at)
      select gen_random_uuid(), a.org_id, v_id, a.id, 'checkin', 'search', null, clock_timestamp()
      from public.attendees a where a.event_id = v_id;
  end if;

  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'rehearsal.start', jsonb_build_object('all_here', coalesce(p_all_here, false)));
  return jsonb_build_object('id', v_id, 'created', true);
end $$;
