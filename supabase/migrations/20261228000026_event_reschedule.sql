-- 開通後免費改期一次（退款與改期規則，2026-12-22 定案），以及改日期時的保護。
--
-- 原本：使用期限（活動日後第 7 天）在開通時定下，之後改日期不會延長，免得一次付費辦很多場。
-- 改成：符合下面全部條件時，可以往後改期一次，使用期限一起延長：
--   * 已開通、不是彩排分身、沒有改期過；
--   * 還沒開放報到，也沒有任何報到、抽獎、問答或離線紀錄（用過了就不能拿同一場付費再辦一次）；
--   * 今天還在「付款時的活動日」之前（台北時間）；新日期在那一天的一年以內；
--   * 主辦在畫面上確認過（p_confirm）。舊畫面送來的不算，要重新確認。
-- 判斷一律用付款時的活動日（由使用期限回推），不用現在的 event_date：
--   先小改再大改繞不過去，先提前再延後也不會縮短已經付費的期限。
-- 不符合時：新日期當天還在使用期限內就照改（期限不變），超出就擋下。
-- 另外，不管有沒有開通：
--   * 日期不能改到過去：到期刪除只看活動日，年份打錯會讓名單提早被刪掉；
--   * 設定好的自動開放報到時間跟著日期順延，不會在舊的日期自己開放。
-- 時間一律用 clock_timestamp()：等鎖等到過了午夜，要用拿到鎖之後的日期判斷，不是交易開始的日期。
--
-- 部署順序：先套這個 migration，再部署 API（API 的活動欄位會呼叫這裡的函式）。
-- 回滾：先執行 grant update (event_date) on public.events to fafa_app;（舊版 API 直接寫這一欄），回滾 API，
--   再 drop function app.event_reschedule(uuid, date, boolean), app.event_can_reschedule(uuid), app.event_paid_date(timestamptz)；
--   rescheduled_at 欄位與已經延長的 usable_until 留著：刪掉欄位的話，重新套用後改期過的活動會多拿到一次機會。

-- 應用程式角色對 events 只有幾個欄位的寫入權，沒有這一欄：只能經由下面的函式改。
alter table public.events add column if not exists rescheduled_at timestamptz;

-- 日期只能經由下面的函式改（原本這一欄可以直接寫，會繞過「不能改到過去」）
revoke update (event_date) on public.events from fafa_app;

-- 付款時的活動日（改期過就是改期後的那一天）：usable_until 是活動日後第 8 天 00:00（台北時間）
create function app.event_paid_date(p_usable_until timestamptz) returns date
language sql immutable set search_path = public, pg_temp as $$
  select (p_usable_until at time zone 'Asia/Taipei')::date - 8
$$;

-- 還有沒有免費改期的機會。改期函式和後台畫面用同一個判斷。
create function app.event_can_reschedule(p_event uuid) returns boolean
language sql volatile security definer set search_path = public, pg_temp as $$
  select coalesce((
    select e.activated_at is not null and e.usable_until is not null and e.rehearsal_of is null and e.rescheduled_at is null
           and e.status = 'draft' and e.offline_since is null
           and (clock_timestamp() at time zone 'Asia/Taipei')::date < app.event_paid_date(e.usable_until)
           and not exists (select 1 from public.checkin_events x where x.event_id = e.id)
           and not exists (select 1 from public.draws x where x.event_id = e.id)
           and not exists (select 1 from public.quiz_games x where x.event_id = e.id)
           and not exists (select 1 from public.offline_records x where x.event_id = e.id)
           and not exists (select 1 from public.control_records x where x.event_id = e.id)
    from public.events e where e.id = p_event and e.org_id = app.authorized_org()), false)
$$;

-- 改活動日期。回傳 moved（有沒有用掉改期、延長期限）與 opens（自動開放報到的時間：moved 跟著順延、cancelled 取消了、null 沒有動）。
create function app.event_reschedule(p_event uuid, p_date date, p_confirm boolean) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v_paid date;
  v_moved boolean := false;
  v_opens text;
  v_at timestamptz;
  v_now timestamptz;
  e record;
begin
  if v_org is null then raise exception 'fafa:not_member' using errcode = '42501'; end if;
  select * into e from public.events where id = p_event and org_id = v_org for update;
  if e.id is null then raise exception 'fafa:event_not_found'; end if;
  v_now := clock_timestamp();  -- 拿到鎖之後的時間
  if e.rehearsal_of is not null then raise exception 'fafa:is_rehearsal'; end if;
  if e.status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  if p_date = e.event_date then return jsonb_build_object('moved', false, 'opens', null); end if;
  if p_date < (v_now at time zone 'Asia/Taipei')::date then raise exception 'fafa:date_past'; end if;

  -- 試用中（或沒有使用期限）：日期隨便改，期限在開通時才定
  if e.activated_at is not null and e.usable_until is not null then
    v_paid := app.event_paid_date(e.usable_until);
    if p_date > v_paid then
      if app.event_can_reschedule(p_event) then
        if p_date > (v_paid + interval '1 year')::date then raise exception 'fafa:reschedule_range'; end if;
        if p_confirm is not true then raise exception 'fafa:reschedule_confirm'; end if;
        update public.events set usable_until = app.usable_until(p_date), rescheduled_at = v_now where id = p_event;
        update public.events set usable_until = app.usable_until(p_date) where rehearsal_of = p_event;
        insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
          values (v_org, p_event, app.current_user_id(), 'event.reschedule', jsonb_build_object('from', v_paid, 'to', p_date));
        v_moved := true;
      -- 不能延長了：活動日整天還在使用期限內才讓他改，不然活動當天會變成只能查看
      elsif app.usable_until(p_date) - interval '7 days' > e.usable_until then
        raise exception 'fafa:reschedule_refused';
      end if;
    end if;
  end if;
  -- 他確認的是「改期並延長期限」，但狀態剛剛變了（別人開放了報到，或先改到更晚的日期）：不要默默只改日期
  if p_confirm is true and not v_moved then raise exception 'fafa:reschedule_changed'; end if;

  if e.status = 'draft' and e.checkin_opens_at is not null then
    -- 順延同樣的天數；提前之後如果已經過了，就取消自動開放（不會一改日期就馬上開放）
    v_at := e.checkin_opens_at + (p_date - e.event_date) * interval '1 day';
    if v_at <= v_now then v_at := null; end if;
    update public.events set checkin_opens_at = v_at where id = p_event;
    v_opens := case when v_at is null then 'cancelled' else 'moved' end;
  end if;
  update public.events set event_date = p_date where id = p_event;
  return jsonb_build_object('moved', v_moved, 'opens', v_opens);
end $$;

revoke all on function app.event_paid_date(timestamptz), app.event_can_reschedule(uuid), app.event_reschedule(uuid, date, boolean)
  from public, anon, authenticated;
grant execute on function app.event_paid_date(timestamptz), app.event_can_reschedule(uuid), app.event_reschedule(uuid, date, boolean) to fafa_app;
