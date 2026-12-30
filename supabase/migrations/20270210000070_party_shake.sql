-- 手機抖抖樂（AC-GAM-05）：已經報到的人坐哪一桌，房間物件拿來算各桌的成績
--
-- 上線順序：先套用這個 migration，再部署 API。舊版 API 配新的資料庫照常能用。
-- 退回：先退回舊版 API，再執行 drop function app.party_tables(uuid);

create function app.party_tables(p_event uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_build_object('a', a.id, 't', left(a.table_label, 40)) order by a.id), '[]'::jsonb)
  from app.event_checkins(p_event) c join public.attendees a on a.id = c.attendee_id and a.event_id = p_event
  where coalesce(btrim(a.table_label), '') <> ''
$$;
revoke all on function app.party_tables(uuid) from public, anon, authenticated;
grant execute on function app.party_tables(uuid) to fafa_app;
