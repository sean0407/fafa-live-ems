-- 回復方式：drop 這個函式，再照 20261214000001_init.sql 與 20261215000003 重建舊版（少 roster_size 欄位）。
-- 換憑證時一併回傳名單人數，Worker 據此算分片數（T03）。回傳欄位變了，要先刪再建。
drop function app.attendee_session(text, integer, text);
create function app.attendee_session(p_event_code text, p_short_id integer, p_sig text)
returns table (event_id uuid, event_name text, attendee_id uuid, attendee_name text, table_label text, roster_size integer)
language sql stable security definer set search_path = public, extensions, pg_temp as $$
  select e.id, e.name, a.id, a.name, a.table_label,
         (select count(*)::integer from public.attendees x where x.event_id = e.id)
  from public.events e
  join public.event_secrets s on s.event_id = e.id
  join public.attendees a on a.event_id = e.id and a.short_id = p_short_id
  where e.code = p_event_code
    and digest(p_sig, 'sha256') = digest(
      substr(translate(encode(hmac(convert_to(a.short_id::text || '.' || a.code_version::text, 'UTF8'),
                                    s.secret, 'sha256'), 'base64'), '+/', '-_'), 1, 12),
      'sha256')
$$;
revoke all on function app.attendee_session(text, integer, text) from public, anon, authenticated;
grant execute on function app.attendee_session(text, integer, text) to fafa_app;
