-- 示範活動（尾牙test）的正式控台也預設前 12 位已報到（以前只有彩排那一份有，直接開正式控台是 0 位、抽不了獎）
--
-- * 預設的報到 source 是 demo，和真的報到分得出來；只有這裡的函式寫得進去，報到站與手機送來的都是 online、offline。
-- * 已報到的人不能從名單移除：示範的人只有這一筆預設報到時可以移除，才換得成自己的名單。
-- * 示範的人改了姓名或員工編號（匯入時編號剛好一樣也算）就是別人了：預設的報到清掉，不會讓沒到的人算有到。
-- * 匯入自己的名單後清掉預設的報到：假的人不會算在場、不會被抽到。只加一兩位同事試跑的照舊。
-- * 開通時清掉預設的報到：開通後要不要讓主辦免費改期，看的是有沒有人報到過。
--
-- 上線順序：先套用這個 migration，再部署 API。
-- 退回：先退回舊版 API，再執行
--   delete from public.checkin_events where source = 'demo';
--   drop trigger events_demo_activated on public.events; drop trigger attendees_demo_gone on public.attendees; drop trigger attendees_demo_changed on public.attendees; drop trigger import_batches_demo on public.import_batches;
--   drop function app.demo_activated(), app.demo_imported(), app.demo_gone(), app.demo_here(uuid), app.demo_fill(uuid);
--   再把 checkin_events_source_check 換回 check (source in ('online', 'offline'))。

alter table public.checkin_events drop constraint checkin_events_source_check;
alter table public.checkin_events add constraint checkin_events_source_check check (source in ('online', 'offline', 'demo'));

-- 前 12 位（packages/core 的 DEMO_HERE）報到。只有示範活動（判斷和 API 的 IS_DEMO 相同）、還沒有任何報到紀錄時才放。
create function app.demo_fill(p_event uuid) returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare n integer;
begin
  insert into public.checkin_events (id, org_id, event_id, attendee_id, kind, method, source, station_id, occurred_at)
    select gen_random_uuid(), a.org_id, a.event_id, a.id, 'checkin', 'self', 'demo', null, clock_timestamp()
    from public.events e
    cross join lateral (select * from public.attendees x where x.event_id = e.id order by x.short_id limit 12) a
    where e.id = p_event and e.rehearsal_of is null and e.activated_at is null and e.purged_at is null
      and e.status not in ('ended', 'readonly')
      and e.settings->'demo' = jsonb_build_object('id', e.id, 'roster', e.roster_version)
      and not exists (select 1 from public.checkin_events c where c.event_id = e.id);
  get diagnostics n = row_count;
  return n;
end $$;

create function app.demo_here(p_event uuid) returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform 1 from public.events where id = p_event and org_id = app.authorized_org() for update;
  if not found then raise exception 'fafa:event_not_found'; end if;
  return app.demo_fill(p_event);
end $$;

create function app.demo_gone() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  delete from public.checkin_events where attendee_id = old.id and source = 'demo';
  return case when tg_op = 'DELETE' then old else new end;
end $$;
create trigger attendees_demo_gone before delete on public.attendees for each row execute function app.demo_gone();
create trigger attendees_demo_changed before update of name, employee_no on public.attendees for each row
  when (old.name is distinct from new.name or old.employee_no is distinct from new.employee_no) execute function app.demo_gone();

create function app.demo_activated() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  delete from public.checkin_events c where c.event_id = new.id and c.source = 'demo';
  return null;
end $$;
create trigger events_demo_activated after update of activated_at on public.events for each row
  when (old.activated_at is null and new.activated_at is not null) execute function app.demo_activated();

create function app.demo_imported() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  delete from public.checkin_events c where c.event_id = new.event_id and c.source = 'demo';
  return null;
end $$;
create trigger import_batches_demo after update of status on public.import_batches for each row
  when (new.status = 'applied' and old.status is distinct from new.status) execute function app.demo_imported();

revoke all on function app.demo_imported(), app.demo_fill(uuid), app.demo_here(uuid), app.demo_gone(), app.demo_activated() from public, anon, authenticated;
grant execute on function app.demo_here(uuid) to fafa_app;

-- 已經建好的示範活動也補上
select app.demo_fill(e.id) from public.events e where e.settings ? 'demo' and e.rehearsal_of is null and e.activated_at is null;
