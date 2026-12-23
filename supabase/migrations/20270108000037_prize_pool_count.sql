-- 後台設定獎項時，點一個資格條件就看得到現在有幾個人符合。還沒存的條件也能算；只回人數，不回是誰。
-- 規則和真正抽獎是同一個 app.prize_pool，不會畫面說 20 人、開抽時變成 19 人。
--
-- 回滾（先回滾前端與 API）：drop function app.prize_pool_count(uuid, jsonb, uuid);

create function app.prize_pool_count(p_event uuid, p_rules jsonb, p_prize uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if not exists (select 1 from public.events e where e.id = p_event and e.org_id = app.authorized_org()) then raise exception 'fafa:event_not_found'; end if;
  if p_prize is not null and not exists (select 1 from public.prizes p where p.id = p_prize and p.event_id = p_event) then raise exception 'fafa:prize_not_found'; end if;
  -- 有抽獎還沒揭曉時不算：人數的變化會讓人猜出誰已經被抽中（和 app.prize_list 一樣）
  if app.pending_draw(p_event) is not null then return jsonb_build_object('pending', true, 'eligible', null); end if;
  return jsonb_build_object('pending', false, 'eligible', (select count(*) from app.prize_pool(p_event, p_rules, p_prize)));
end $$;
revoke all on function app.prize_pool_count(uuid, jsonb, uuid) from public, anon, authenticated;
grant execute on function app.prize_pool_count(uuid, jsonb, uuid) to fafa_app;
