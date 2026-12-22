-- 開放報到時通知已經開著頁面的手機（2026-12-22）。
--
-- 手動開放：API 開放之後直接告訴房間。
-- 定時開放：原本由第一個碰到這場活動的請求打開（不靠排程，照舊）；等在門口的手機不會發出請求，所以每分鐘的排程也來開一次，
--   並回報剛開放不久的活動，由排程告訴房間。先被別的請求打開的也會在這裡回報到；同一場重複通知沒有關係，房間會略過。
--
-- 上線順序：先套用這個 migration，再部署 API（新版的排程會呼叫它）。
-- 回滾：先回滾 API，再 drop function app.opened_recently()。

create function app.opened_recently() returns table (id uuid)
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform app.auto_open_checkin(e.id) from public.events e
    where e.status = 'draft' and e.checkin_opens_at is not null and e.checkin_opens_at <= now();
  -- 只看有設定時間的：手動開放的當下已經通知過
  return query select e.id from public.events e
    where e.status = 'checkin_open' and e.checkin_opens_at is not null and e.checkin_opened_at > now() - interval '3 minutes'
    order by e.checkin_opened_at limit 200;
end $$;
revoke all on function app.opened_recently() from public, anon, authenticated;
grant execute on function app.opened_recently() to fafa_app;

-- 排程每分鐘找一次「到時間還沒開放的」：只有極少數活動有設，用部分索引
create index events_opens_at_idx on public.events(checkin_opens_at) where status = 'draft' and checkin_opens_at is not null;
