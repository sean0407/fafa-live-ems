-- 後台從名單刪除一位
--
-- * 抽獎還沒揭曉時一律不能刪：不然從「得獎的人不能刪」就猜得出誰中獎。
-- * 有報到紀錄的人不能刪（取消過的也算；checkin_events 的外鍵是最後一道）；示範活動預設的報到除外，見 20270129000058。
-- * 要帶確認當下看到的姓名與員工編號：確認到一半名單被重新匯入、同一筆已經是別人時不刪。
-- * 正在得獎名單上的人不能刪：得獎清冊、領獎、手機通知都指著他。要先作廢。
-- * 和新增、匯入一樣把 roster_version 加一：報到站與控台會重新下載名單。
-- * 操作紀錄只記短編號，不記姓名。
--
-- 上線順序：先套用這個 migration，再部署 API。
-- 退回：先退回舊版 API，再執行 drop function app.remove_attendee(uuid, uuid, text, text);

create function app.remove_attendee(p_event uuid, p_attendee uuid, p_name text, p_employee_no text) returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v_status text;
  v_name text;
  v_no text;
  v_short integer;
begin
  select e.status into v_status from public.events e where e.id = p_event and e.org_id = v_org for update;
  if not found then raise exception 'fafa:event_not_found'; end if;
  if v_status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  if app.pending_draw(p_event) is not null then raise exception 'fafa:draw_pending'; end if;
  select a.name, a.employee_no into v_name, v_no from public.attendees a where a.id = p_attendee and a.event_id = p_event for update;
  if not found then raise exception 'fafa:attendee_not_found'; end if;
  if v_name is distinct from p_name or v_no is distinct from p_employee_no then raise exception 'fafa:attendee_changed'; end if;
  if exists (select 1 from public.checkin_events c where c.attendee_id = p_attendee and c.source <> 'demo') then
    raise exception 'fafa:attendee_checked_in';
  end if;
  if exists (select 1 from app.valid_winners(p_event) w where w.attendee_id = p_attendee) then
    raise exception 'fafa:attendee_has_prize';
  end if;
  delete from public.attendees a where a.id = p_attendee and a.event_id = p_event returning a.short_id into v_short;
  -- 最近一次匯入留著供復原的舊資料裡，也不再留這一位
  update public.import_batches b
    set before = jsonb_set(b.before, '{updated}', (select coalesce(jsonb_agg(x), '[]'::jsonb) from jsonb_array_elements(b.before->'updated') x where x->>'id' <> p_attendee::text))
    where b.event_id = p_event and b.before->'updated' @> jsonb_build_array(jsonb_build_object('id', p_attendee));
  update public.events set roster_version = roster_version + 1 where id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'attendee.remove', jsonb_build_object('shortId', v_short));
  return v_short;
end $$;
revoke all on function app.remove_attendee(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function app.remove_attendee(uuid, uuid, text, text) to fafa_app;
