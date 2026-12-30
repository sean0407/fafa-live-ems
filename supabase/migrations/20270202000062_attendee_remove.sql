-- 後台從名單刪除一位
--
-- * 有報到紀錄的人不能刪（checkin_events 的外鍵在交易結束時擋下）；示範活動預設的報到除外，見 20270129000058。
-- * 正在得獎名單上的人不能刪：得獎清冊、領獎、手機通知都指著他。要先作廢。
-- * 和新增、匯入一樣把 roster_version 加一：報到站與控台會重新下載名單。
-- * 操作紀錄只記短編號，不記姓名。
--
-- 上線順序：先套用這個 migration，再部署 API。
-- 退回：先退回舊版 API，再執行 drop function app.remove_attendee(uuid, uuid);

create function app.remove_attendee(p_event uuid, p_attendee uuid) returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v_status text;
  v_short integer;
begin
  select e.status into v_status from public.events e where e.id = p_event and e.org_id = v_org for update;
  if not found then raise exception 'fafa:event_not_found'; end if;
  if v_status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  if exists (select 1 from app.valid_winners(p_event) w where w.attendee_id = p_attendee) then
    raise exception 'fafa:attendee_has_prize';
  end if;
  delete from public.attendees a where a.id = p_attendee and a.event_id = p_event returning a.short_id into v_short;
  if not found then raise exception 'fafa:attendee_not_found'; end if;
  update public.events set roster_version = roster_version + 1 where id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'attendee.remove', jsonb_build_object('shortId', v_short));
  return v_short;
end $$;
revoke all on function app.remove_attendee(uuid, uuid) from public, anon, authenticated;
grant execute on function app.remove_attendee(uuid, uuid) to fafa_app;
