-- 開通後免費改期一次（退款與改期規則，2026-12-22 定案）。
--
-- 原本：使用期限（活動日後第 7 天）在開通時定下，之後改日期不會延長，免得一次付費辦很多場。
-- 改成：符合下面全部條件時，把日期往後改會連使用期限一起延長，而且只有一次：
--   * 已開通、不是彩排分身；
--   * 還沒開放報到（開放過就算用過了，不能拿同一場付費再辦一次）；
--   * 今天還在原本的活動日之前（台北時間）；
--   * 沒有改期過；新日期在原本日期的一年以內。
-- 不符合時：新日期還在目前的使用期限內就照改（修正打錯的日期、提前），但不延長；超出期限就擋下。
--
-- 回滾：先回滾 API（新版 PATCH /events/:id 會呼叫 app.event_reschedule），
--   再 drop function app.event_reschedule(uuid, date); alter table public.events drop column rescheduled_at;

-- 應用程式角色對 events 只有幾個欄位的寫入權，沒有這一欄：只能經由下面的函式改。
alter table public.events add column rescheduled_at timestamptz;

create function app.event_reschedule(p_event uuid, p_date date) returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v_today date := (now() at time zone 'Asia/Taipei')::date;
  e record;
begin
  if v_org is null then raise exception 'fafa:not_member' using errcode = '42501'; end if;
  select * into e from public.events where id = p_event and org_id = v_org for update;
  if e.id is null then raise exception 'fafa:event_not_found'; end if;
  if e.rehearsal_of is not null then raise exception 'fafa:is_rehearsal'; end if;
  if e.status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  -- 試用中：日期隨便改，使用期限在開通時才定
  if e.activated_at is null or p_date <= e.event_date then return 'kept'; end if;

  if e.status = 'draft' and e.rescheduled_at is null and v_today < e.event_date then
    if p_date > e.event_date + 366 then raise exception 'fafa:reschedule_range'; end if;
    update public.events set event_date = p_date, usable_until = app.usable_until(p_date), rescheduled_at = now() where id = p_event;
    update public.events set usable_until = app.usable_until(p_date) where rehearsal_of = p_event;
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (v_org, p_event, app.current_user_id(), 'event.reschedule', jsonb_build_object('from', e.event_date, 'to', p_date));
    return 'moved';
  end if;

  -- 不能延長了：活動日當天還在使用期限內就讓他改（期限不變），不然活動當天會變成只能查看
  if e.usable_until is not null and app.usable_until(p_date) - interval '7 days' <= e.usable_until then return 'kept'; end if;
  raise exception 'fafa:reschedule_refused';
end $$;
revoke all on function app.event_reschedule(uuid, date) from public, anon, authenticated;
grant execute on function app.event_reschedule(uuid, date) to fafa_app;
