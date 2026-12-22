-- 從備份還原之後，先保留一段時間、等人確認再刪的活動。
--
-- 備份之後才付款開通、或改過日期的活動，還原回來看起來像是「試用到期」或「活動日過很久了」。
-- 還原工具（scripts/ops/restore.mjs）把它們記在這兩欄，保存期限刪除在這個時間之前跳過；平常都是空的。
--   trial_hold_until  試用到期的整場刪除，最早到這個時間才做
--   purge_hold_until  名單等個資與中獎清冊姓名的刪除，最早到這個時間才做
-- 主辦提早刪除不受影響。應用程式角色沒有這兩欄的寫入權（events 只授權幾個欄位）。
--
-- 另外修正平常的刪除排程：已回報匯款或已付款的試用活動不會刪，但原本會占掉每次 200 場的名額；
-- 前面塞滿這種活動時，後面真的到期的永遠輪不到。改成挑選時就先排除，鎖住之後再判斷一次。
--
-- 回滾：退程式就好。要連資料庫一起退時：
-- 1. 先確認沒有保留中的活動：select count(*) from public.events where trial_hold_until > now() or purge_hold_until > now();
--    不是 0 就不能退，退了這些活動下一個整點就會被刪。先處理完，或等保留的時間過了再退。
-- 2. retention_run 與 trial_delete_at 換回 20261222000020 的版本，再刪這兩欄。

alter table public.events add column trial_hold_until timestamptz, add column purge_hold_until timestamptz;

-- 和 20261222000020 相同，多了三個「保留到」的條件，試用活動先排除有訂單的
create or replace function app.retention_run(p_now timestamptz) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  r record;
  v jsonb;
  v_wipe jsonb := '[]'::jsonb;
  v_budget integer := 200;
  v_events integer := 0;
  v_winners integer := 0;
  v_trials integer := 0;
  v_failed integer := 0;
  v_short jsonb;
  n1 integer; n2 integer; n3 integer;
begin
  -- 試用 30 天沒開通：整場刪掉（已回報匯款或已付款的留給平台處理）
  for r in
    select e.id from public.events e
    where e.rehearsal_of is null and e.activated_at is null and app.trial_due(e.created_at) <= p_now
      and (e.trial_hold_until is null or e.trial_hold_until <= p_now)
      and not exists (select 1 from public.orders o where o.event_id = e.id and o.status in ('reported', 'paid'))
    order by e.created_at limit v_budget
    for update of e skip locked
  loop
    begin
      -- 鎖住之後再看一次：挑選之後才回報匯款的不能刪
      if app.trial_deletable(r.id) then
        v_wipe := v_wipe || app.trial_delete(r.id, 'trial', null);
        v_trials := v_trials + 1;
      end if;
    exception when others then
      v_failed := v_failed + 1;
      raise warning 'retention trial % failed: %', r.id, sqlerrm;
    end;
  end loop;
  v_budget := v_budget - v_trials;

  -- 活動日後 90 天：清名單等個資
  if v_budget > 0 then
    for r in
      select e.id from public.events e
      where e.rehearsal_of is null and e.purged_at is null and app.purge_due(e.event_date) <= p_now
        and (e.purge_hold_until is null or e.purge_hold_until <= p_now)
      order by e.event_date limit v_budget
      for update of e skip locked
    loop
      begin
        v := app.purge_event(r.id, 'event_data', null);
        if v is not null then v_wipe := v_wipe || (v->'wipe'); v_events := v_events + 1; end if;
      exception when others then
        v_failed := v_failed + 1;
        raise warning 'retention purge % failed: %', r.id, sqlerrm;
      end;
    end loop;
    v_budget := v_budget - v_events;
  end if;

  -- 隔年 3 月 31 日：清中獎清冊的姓名
  if v_budget > 0 then
    for r in
      select e.id from public.events e
      where e.rehearsal_of is null and e.winners_purged_at is null and app.winners_due(e.event_date) <= p_now
        and (e.purge_hold_until is null or e.purge_hold_until <= p_now)
      order by e.event_date limit v_budget
      for update of e skip locked
    loop
      begin
        perform app.purge_winners(r.id, 'winners', null);
        v_winners := v_winners + 1;
      exception when others then
        v_failed := v_failed + 1;
        raise warning 'retention winners % failed: %', r.id, sqlerrm;
      end;
    end loop;
  end if;

  -- 短期規則：處理完 30 天的邀請、放超過 1 天的匯入草稿與自助報到失敗次數
  delete from public.org_invites where id in (select i.id from public.org_invites i
    where coalesce(i.accepted_at, i.closed_at, i.expires_at) + interval '30 days' <= p_now limit 5000);
  get diagnostics n1 = row_count;
  delete from public.import_batches where id in (select b.id from public.import_batches b
    where b.status = 'draft' and b.created_at + interval '1 day' <= p_now limit 5000);
  get diagnostics n2 = row_count;
  delete from public.self_checkin_failures where ctid in (select f.ctid from public.self_checkin_failures f
    where f.updated_at + interval '1 day' <= p_now limit 5000);
  get diagnostics n3 = row_count;
  v_short := jsonb_build_object('invites', n1, 'drafts', n2, 'self_checkin_failures', n3);

  insert into public.deletion_log (kind, counts)
    values ('run', jsonb_build_object('trials', v_trials, 'events', v_events, 'winners', v_winners, 'failed', v_failed) || v_short);
  return jsonb_build_object('trials', v_trials, 'events', v_events, 'winners', v_winners, 'failed', v_failed, 'short', v_short, 'wipe', v_wipe);
end $$;

-- 主辦畫面用：保留中的試用活動，顯示延後之後的刪除時間
create or replace function app.trial_delete_at(p_event uuid) returns timestamptz
language sql stable security definer set search_path = public, pg_temp as $$
  select greatest(app.trial_due(e.created_at), e.trial_hold_until) from public.events e
  where e.id = p_event and e.org_id = app.authorized_org() and e.activated_at is null and e.rehearsal_of is null
    and not exists (select 1 from public.orders o where o.event_id = e.id and o.status in ('reported', 'paid'))
$$;
