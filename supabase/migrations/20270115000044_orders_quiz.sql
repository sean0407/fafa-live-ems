-- 訂單、分片數、定時開放、問答名次的修正。
--
-- * 開通時照新的人數重算分片數（先開放報到、後開通的活動）。
-- * 平台取消已回報匯款的訂單時，超過 30 天的試用活動多留 7 天，主辦看得到新的刪除日期。
-- * 定時開放報到一場一場處理：一場失敗不影響其他場，失敗的記進錯誤紀錄，下一分鐘再試。
-- * 問答：不計分的題目不影響同分時的名次；名單上已經移除的人標出來（gone）。
--
-- 上線順序：先套用這個 migration，再部署 API（舊版 API 可以照常運作）。
--
-- 回滾：app.platform_confirm、app.platform_cancel、app.opened_recently、app.quiz_standings 換回各自前一次的版本（git log -S 函式名稱）。沒有動資料表。

CREATE OR REPLACE FUNCTION app.platform_confirm(p_order uuid, p_last5 text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare v_user uuid := app.platform_check(); o record; v_status text; v_date date;
begin
  select * into o from public.orders where id = p_order for update;
  if o.id is null then raise exception 'fafa:order_not_found'; end if;
  if o.status not in ('pending', 'reported') then raise exception 'fafa:order_closed'; end if;
  -- 一定要主辦先回報匯款末五碼，才能對帳確認
  if o.status <> 'reported' or o.transfer_last5 is null then raise exception 'fafa:order_not_reported'; end if;
  if p_last5 is distinct from o.transfer_last5 then raise exception 'fafa:order_changed'; end if;
  select status, event_date into v_status, v_date from public.events where id = o.event_id for update;
  if v_status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  if app.usable_until(v_date) <= now() then raise exception 'fafa:event_expired'; end if;
  update public.orders set status = 'paid', confirmed_by = v_user, confirmed_at = now() where id = p_order;
  update public.events set activated_at = now(), attendee_limit = o.people, usable_until = app.usable_until(v_date)
    where id = o.event_id or rehearsal_of = o.event_id;
  -- 試用時就開放報到的，分片數是照 20 人算的：照開通的人數重算，只加不減
  update public.events set shard_count = greatest(shard_count, app.checkin_shards(id))
    where (id = o.event_id or rehearsal_of = o.event_id) and shard_count is not null;
  perform app.platform_log('order.paid', o.org_id, p_order::text, jsonb_build_object('event', o.event_id, 'total', o.total));
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (o.org_id, o.event_id, v_user, 'order.paid', jsonb_build_object('tier', o.tier, 'total', o.total, 'by', 'platform'));
end $function$;

CREATE OR REPLACE FUNCTION app.platform_cancel(p_order uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare v_user uuid := app.platform_check(); o record;
begin
  select * into o from public.orders where id = p_order for update;
  if o.id is null then raise exception 'fafa:order_not_found'; end if;
  if o.status not in ('pending', 'reported') then raise exception 'fafa:order_closed'; end if;
  update public.orders set status = 'cancelled', cancelled_at = now() where id = p_order;
  -- 已回報匯款的活動，試用到期也先留著。取消後不能馬上刪：至少再留 7 天，讓主辦重新下單或匯出
  if o.status = 'reported' then
    update public.events e set trial_hold_until = greatest(e.trial_hold_until, now() + interval '7 days')
      where e.id = o.event_id and e.activated_at is null and app.trial_due(e.created_at) < now() + interval '7 days';
  end if;
  perform app.platform_log('order.cancel', o.org_id, p_order::text, '{}'::jsonb);
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (o.org_id, o.event_id, v_user, 'order.cancel', jsonb_build_object('by', 'platform'));
end $function$;

CREATE OR REPLACE FUNCTION app.opened_recently()
 RETURNS TABLE(id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare v_id uuid;
begin
  for v_id in select e.id from public.events e
    where e.status = 'draft' and e.checkin_opens_at is not null and e.checkin_opens_at <= now() order by e.checkin_opens_at
  loop
    begin
      -- 這一場正被別的動作鎖著：先做別場，下一分鐘再來
      perform 1 from public.events e where e.id = v_id for update skip locked;
      continue when not found;
      perform app.auto_open_checkin(v_id);
    exception when others then
      perform app.error_record('scheduled', 'scheduled/open_event', 'OpenCheckin', sqlstate, '定時開放報到沒有成功，下一分鐘再試', v_id);
    end;
  end loop;
  return query select e.id from public.events e
    where e.status = 'checkin_open' and e.checkin_opened_at > now() - interval '3 minutes'
    order by e.checkin_opened_at desc limit 200;
end $function$;

CREATE OR REPLACE FUNCTION app.quiz_standings(p_event uuid, p_game uuid, p_idx integer)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  with g as (
    -- skip：作廢與不計分的題目，不算進答對題數與作答時間（同分時的排序）
    select q.*, q.voided || array(select (x.ord - 1)::integer from jsonb_array_elements(q.questions) with ordinality as x(v, ord) where x.v->>'points' = 'none') as skip
    from public.quiz_games q where q.id = p_game and q.event_id = p_event
  ),
  t as (
    select a.attendee_id,
      sum(a.points) filter (where not (a.idx = any(g.voided)))::integer as s,
      count(*) filter (where a.correct and not (a.idx = any(g.skip)))::integer as c,
      coalesce(sum(a.time_ms) filter (where a.correct and not (a.idx = any(g.skip))), 0)::integer as t,
      bool_or(a.correct) filter (where a.idx = p_idx) as ok,
      max(a.points) filter (where a.idx = p_idx) as p,
      max(a.choice) filter (where a.idx = p_idx) as ch
    from public.quiz_answers a, g where a.game_id = g.id group by a.attendee_id
  )
  select jsonb_build_object(
    'mode', (select e.welcome_names from public.events e, g where e.id = g.event_id),
    'voided', (select to_jsonb(g.voided) from g),
    'rows', coalesce(jsonb_agg(jsonb_build_object('a', t.attendee_id, 's', coalesce(t.s, 0), 'c', t.c, 't', t.t,
      'ok', t.ok, 'p', t.p, 'ch', t.ch, 'n', coalesce(left(at.name, 20), '來賓'), 'gone', at.id is null)), '[]'::jsonb))
  from t left join public.attendees at on at.id = t.attendee_id and at.event_id = p_event
$function$;
