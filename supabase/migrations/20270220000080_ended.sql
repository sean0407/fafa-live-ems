-- O07：結束活動、重新打開（AC-ONE-15、D9）。
--
-- * 「已結束」的規則（不能報到、抽獎、出題、核銷）本來就有，只是沒有人能按；這裡補上按結束與重新打開。紀錄一筆都不動。
-- * 重新打開：過了使用期限（或已經變成只能查看）不行。
-- * 已經配對的大螢幕在結束後留著（原本會馬上斷線，會場的畫面會突然不見），到只能查看時才斷。新的配對仍然要在結束前。
--
-- 上線順序：先套用這個 migration，再部署 API。舊版 API 配新的資料庫照常能用。
-- 退回：先退回 API，再執行：
--   drop function app.event_end(uuid), app.event_reopen(uuid);
--   並把 app.stage_pairs_valid、app.stage_pair_state 換回 20261217000015 的版本。已經按了結束的活動維持已結束，不影響資料。

create function app.event_end(p_event uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  e public.events;
begin
  if v_org is null then raise exception 'fafa:not_member'; end if;
  select * into e from public.events where id = p_event and org_id = v_org for update;
  if e.id is null then raise exception 'fafa:event_not_found'; end if;
  if e.rehearsal_of is not null then raise exception 'fafa:is_rehearsal'; end if;
  if not app.member_can(v_org, app.current_user_id(), 'live') then raise exception 'fafa:no_live'; end if;
  if e.status = 'ended' then return jsonb_build_object('status', 'ended', 'changed', false); end if;
  if e.status = 'readonly' then raise exception 'fafa:event_closed'; end if;
  if e.status = 'draft' then raise exception 'fafa:end_early'; end if;
  if e.offline_since is not null then raise exception 'fafa:event_offline'; end if;
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_event::text, 0));
  perform app.round_open(p_event);
  update public.events set status = 'ended' where id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.end', '{}'::jsonb);
  return jsonb_build_object('status', 'ended', 'changed', true);
end $$;

create function app.event_reopen(p_event uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  e public.events;
begin
  if v_org is null then raise exception 'fafa:not_member'; end if;
  select * into e from public.events where id = p_event and org_id = v_org for update;
  if e.id is null then raise exception 'fafa:event_not_found'; end if;
  if e.rehearsal_of is not null then raise exception 'fafa:is_rehearsal'; end if;
  if not app.member_can(v_org, app.current_user_id(), 'live') then raise exception 'fafa:no_live'; end if;
  if e.status in ('checkin_open', 'live') then return jsonb_build_object('status', e.status, 'changed', false); end if;
  if e.status = 'draft' then raise exception 'fafa:end_early'; end if;
  -- 期限到了但排程還沒跑到的也不行（拿到鎖之後的時間）
  if e.status <> 'ended' or e.purged_at is not null or (e.activated_at is not null and e.usable_until <= clock_timestamp()) then raise exception 'fafa:event_closed'; end if;
  update public.events set status = 'checkin_open' where id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.reopen', '{}'::jsonb);
  return jsonb_build_object('status', 'checkin_open', 'changed', true);
end $$;
revoke all on function app.event_end(uuid), app.event_reopen(uuid) from public, anon, authenticated;
grant execute on function app.event_end(uuid), app.event_reopen(uuid) to fafa_app;

create or replace function app.stage_pairs_valid(p_event uuid, p_ids uuid[]) returns setof uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select p.id from public.stage_pairings p join public.events e on e.id = p.event_id
  where p.event_id = p_event and p.id = any(p_ids) and p.paired_at is not null and p.revoked_at is null
    and e.status <> 'readonly'
$$;

create or replace function app.stage_pair_state(p_id uuid, p_secret_hash text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  p public.stage_pairings;
  v_status text;
begin
  select * into p from public.stage_pairings where id = p_id and secret_hash = p_secret_hash;
  if p.id is null then return jsonb_build_object('state', 'void'); end if;
  if p.revoked_at is not null then return jsonb_build_object('state', 'revoked'); end if;
  if p.paired_at is null then
    return jsonb_build_object('state', case when app.stage_pair_pending(p) then 'pending' else 'void' end, 'until', p.expires_at);
  end if;
  select e.status into v_status from public.events e where e.id = p.event_id;
  -- 結束之後還留著（散場的畫面要在），只能查看之後才失效
  if v_status is null or v_status = 'readonly' then return jsonb_build_object('state', 'revoked'); end if;
  if p.last_seen_at is null or p.last_seen_at < now() - interval '30 seconds' then
    update public.stage_pairings set last_seen_at = now() where id = p.id;
  end if;
  return jsonb_build_object('state', 'paired', 'event', p.event_id);
end $$;
