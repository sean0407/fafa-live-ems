-- 後台看得出控台有沒有人在用、控台回得到原本的活動（T61，AC-CON-24、26）
--
-- * app.event_ready 多給主控的裝置代號（前 8 碼）與彩排分身的，API 拿去問房間那台電腦還連著沒有；代號不送到畫面。
-- * app.live_control 多給 of：彩排分身是哪一場活動的（正式活動是 null）。
--
-- 上線順序：先套用，馬上部署 API。舊版 API 配新的資料庫可以照常用，但會把 event_ready 整包轉出（多了代號前 8 碼，
--   只有同一家公司登入的人看得到、也推不回代號），所以中間不要隔太久。
-- 退回：先把兩支函式換回 20270107000036、20261217000015 的版本，再退回舊版 API（新版 API 配舊的函式可用）。

-- 其餘同 20270107000036
create or replace function app.event_ready(p_event uuid) returns jsonb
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
    'rehearsed', exists (select 1 from public.audit_log a where a.org_id = e.org_id and a.event_id = e.id and a.action = 'rehearsal.start'),
    -- 主控的那台電腦（代號的前 8 碼，和房間記的一樣）；null 是還沒有人開場。只給 API 對照，不送到畫面
    'holder', left(e.control_device_hash, 8),
    'clone', (select jsonb_build_object('id', c.id, 'holder', left(c.control_device_hash, 8)) from public.events c where c.rehearsal_of = e.id limit 1))
  from public.events e where e.id = p_event and e.org_id = app.authorized_org()
$$;

-- 其餘同 20261217000015
create or replace function app.live_control(p_event uuid, p_user uuid, p_device text) returns jsonb
language plpgsql stable security definer set search_path = public, extensions, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
begin
  return (select jsonb_build_object(
    'epoch', e.control_epoch, 'status', e.status, 'at', e.control_at,
    'holder', case when e.control_device_hash is null then 'none'
                   when p_device is not null and e.control_device_hash = app.device_hash(p_device) then 'me' else 'other' end,
    'offline', app.offline_json(e), 'rehearsal', e.rehearsal_of is not null, 'of', e.rehearsal_of)
    from public.events e where e.id = p_event);
end $$;
