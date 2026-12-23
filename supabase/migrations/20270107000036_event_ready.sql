-- 後台活動總覽：一次算出準備到哪裡（名單、獎項、題目、報到方式、有沒有彩排過）。只有數字，不含個資。
-- 彩排過沒有要看操作紀錄，但操作紀錄只有擁有者能讀；這裡只回傳「有或沒有」，成員也看得到。
--
-- 回滾（先回滾前端與 API）：drop function app.event_ready(uuid);

create function app.event_ready(p_event uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'status', e.status,
    'roster', (select count(*) from public.attendees a where a.event_id = e.id and a.source <> 'walk_in'),
    'checkin', app.checkin_counts(e.id),
    -- 控台現場加碼的不算準備好的獎項
    'prizes', (select count(*) from public.prizes p where p.event_id = e.id and p.kind = 'normal'),
    'questions', (select count(*) from public.questions q where q.event_id = e.id),
    'stations', (select count(*) from public.staff_links l where l.event_id = e.id and l.revoked_at is null),
    'selfCheckin', e.self_checkin,
    -- 個資刪除後報到與名單都清空了，那時的 0 不是到場人數
    'purged', e.purged_at is not null,
    -- 還有幾筆離線紀錄要主辦決定
    'reconcile', (select count(*) from public.reconcile_items r where r.event_id = e.id and r.status = 'open'),
    'rehearsing', exists (select 1 from public.events c where c.rehearsal_of = e.id),
    'rehearsed', exists (select 1 from public.audit_log a where a.org_id = e.org_id and a.event_id = e.id and a.action = 'rehearsal.start'))
  from public.events e where e.id = p_event and e.org_id = app.authorized_org()
$$;
revoke all on function app.event_ready(uuid) from public, anon, authenticated;
grant execute on function app.event_ready(uuid) to fafa_app;
