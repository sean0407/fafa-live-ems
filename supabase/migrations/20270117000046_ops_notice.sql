-- 部署保護只看真的要辦的活動；看座位卡記進操作紀錄。
--
-- * app.deploy_window_events：只回已開通的活動。試用（含示範活動）與彩排分身不擋部署；
--   彩排分身會帶著原本活動的開通時間，所以要另外排除。
-- * app.audit_write：多收一種動作 roster.cards（查看座位卡）。同一個人對同一場活動 10 分鐘內只記一次：
--   座位卡一批一批看、翻頁都會再讀一次。
--
-- 上線順序：先套用這個 migration，再部署 API（新版 API 看座位卡時會寫 roster.cards，舊的函式不收）。
--
-- 回滾（先回滾 API，再回滾資料庫）：
--   1. app.deploy_window_events 換回 20261215000003 的版本。
--   2. app.audit_write 換回 20261222000020 的版本。已經寫進去的 roster.cards 紀錄留著，不影響舊版。

create or replace function app.deploy_window_events()
returns table (status text, event_date date, starts_at timestamptz)
language sql stable security definer set search_path = public, pg_temp as $$
  select e.status, e.event_date, e.starts_at
  from public.events e
  where e.activated_at is not null and e.rehearsal_of is null
    and (e.status = 'live'
      or e.event_date between current_date - 2 and current_date + 2
      or e.starts_at between now() - interval '12 hours' and now() + interval '4 hours')
$$;

create or replace function app.audit_write(p_action text, p_event uuid, p_detail jsonb) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.authorized_org();
begin
  if v_org is null then raise exception 'fafa:not_member'; end if;
  if p_action not in ('event.create', 'event.update', 'audit.export', 'roster.export_links', 'roster.cards', 'checkin.export',
                      'winners.export', 'draw_audit.export', 'quiz.export', 'deletions.export') then
    raise exception 'fafa:bad_action';
  end if;
  if p_event is not null and not exists (select 1 from public.events e where e.id = p_event and e.org_id = v_org) then
    raise exception 'fafa:event_not_found';
  end if;
  if p_action = 'roster.cards' and exists (
    select 1 from public.audit_log l
    where l.org_id = v_org and l.created_at > now() - interval '10 minutes'
      and l.event_id = p_event and l.action = p_action and l.actor_user_id = app.current_user_id()) then
    return;
  end if;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), p_action, coalesce(p_detail, '{}'::jsonb));
end $$;
