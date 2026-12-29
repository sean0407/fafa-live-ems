-- 報到站也能顯示活動 QR（自助報到）：放一台裝置在門口讓來賓自己掃。
--
-- * app.station_self_qr：報到站憑證還有效才給，只給憑證上那一場活動的代碼、自助報到的設定與狀態。
--   內容和舞台歡迎牆的 app.stage_self_qr、app.live_self_qr 一樣，沒有參加者的資料。
--
-- 上線順序：先套用這個 migration，再部署 API 與前端。
-- 回滾（先回滾前端與 API）：drop function app.station_self_qr(text);

create function app.station_self_qr(p_token text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  -- 連結停用、登入過期在這裡就會擋下；定時開放的時間到了也在這裡打開
  s public.stations := app.station_auth(p_token);
begin
  return (select jsonb_build_object('code', e.code, 'mode', e.self_checkin, 'status', e.status) from public.events e where e.id = s.event_id);
end $$;

revoke all on function app.station_self_qr(text) from public, anon, authenticated;
grant execute on function app.station_self_qr(text) to fafa_app;
