-- 自訂領獎說明（AC-DRW-13）與每個獎項的自動揭曉秒數。
--
-- 領獎說明
-- * 存在 events.settings 的 claim_note（純文字、單行、80 字以內；沒寫就沒有這個鍵，畫面用固定的那一句）。
--   settings 本來就會跟著「複製活動」與「彩排分身」帶走，所以那兩支函式不必為它改。
-- * 主視覺資料（app.look_json）與舞台的規則資料（app.stage_board）多帶 claim：舞台、手機、離線資料包都從這裡讀。
-- * 改設定走跟抽獎規則一樣的檢查（app.lock_open_event）：只有這個組織的成員、活動沒結束才能改；記進操作紀錄。
--
-- 自動揭曉
-- * prizes.auto_reveal：開始後幾秒自動揭曉（3～30）；null 是手動。只有後台設定的一般獎項能設，現場加碼、指定頒獎一律手動。
-- * 時間到了由主控的控台送出和按「揭曉」同一個請求（app.draw_reveal，權限、主控、世代的檢查都不變）。
--   資料庫不會自己揭曉，也不知道幾點該揭曉：揭曉的時刻由房間在轉動畫面送出的那一刻算（這裡的 started_at 是交易開始的時間，
--   等抽獎鎖時會早很多，不能拿來倒數）。開始的回應（app.draw_start）只多了開始時的主控世代，一樣不含得獎者。
-- * app.draw_reveal 多一個 p_auto：控台說這一次是倒數到了自己送的。只記進操作紀錄給人看，不影響任何判斷（控台說的不能當真）。
--   有預設值，舊版 API 用四個參數呼叫照樣可以。
-- * 開始時把秒數記進 draws.rules 的獎項快照（和 animation 一樣），之後改獎項不影響已經開始的那一輪。
--
-- 下面「其餘同某某」的函式都是原樣抄過來，只加了標明的欄位。
--
-- 上線順序：先套用這個 migration，再部署 API（新版 API 會呼叫 app.set_claim_note、app.prize_set_auto_reveal）。
--   舊版 API 配新的資料庫可以照常用：多出來的欄位它不讀，存獎項時也不會動到 auto_reveal。
--
-- 回滾：
--   一般情況只退前端與 API，這個 migration 留著不動：舊版不讀多出來的欄位，已經設定的秒數與領獎說明都還在，之後再上新版就接著用。
--   真的要連資料庫一起退（先退前端與 API）：移除欄位會失去每個獎項設定的秒數，而且救不回來，要先備份：
--     create table public.prizes_auto_reveal_backup as select id, auto_reveal from public.prizes where auto_reveal is not null;
--     alter table public.prizes_auto_reveal_backup enable row level security;
--     revoke all on public.prizes_auto_reveal_backup from anon, authenticated, fafa_app;
--   然後：
--   1. app.look_json 換回 20261226000024 的版本、app.stage_board 換回 20261227000025 的版本；
--      app.prize_public、app.draw_prize_snapshot、app.draw_start 換回 20261215000011 的版本；app.prize_list 換回 20261215000012 的版本；
--      app.offline_pack 換回 20261219000017 的版本、app.copy_setup 換回 20261230000028 的版本。
--   2. drop function app.draw_reveal(uuid, uuid, uuid, integer, boolean)，再執行 20261215000011 的 app.draw_reveal，
--      並重新設權限：revoke all ... from public, anon, authenticated; grant execute ... to fafa_app。
--   3. drop function app.set_claim_note(uuid, text), app.prize_set_auto_reveal(uuid, uuid, integer)。
--   4. alter table public.prizes drop column auto_reveal。
--   settings 裡的 claim_note、draws.rules 裡的 autoReveal、操作紀錄裡的 auto 留著沒有影響（舊版不讀它）。

-- 領獎說明 -----------------------------------------------------------------------
-- 其餘同 20261226000024
create or replace function app.look_json(p_event uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'theme', e.theme,
    'primary', e.primary_color,
    'trial', e.activated_at is null,
    'rehearsal', e.rehearsal_of is not null,
    'winner', coalesce(e.settings->'winner', '{}'::jsonb),
    'rules', e.settings->'draw_rules',
    'claim', e.settings->'claim_note',
    'assets', coalesce((select jsonb_object_agg(a.kind, a.hash) from public.event_assets a where a.event_id = e.id), '{}'::jsonb))
  from public.events e where e.id = p_event
$$;

-- 領獎說明。p_text 是 null 表示改回固定的那一句。空白由 API 整理過，這裡再擋一次長度、頭尾空白與控制字元（含換行）。
create function app.set_claim_note(p_event uuid, p_text text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.lock_open_event(p_event);
begin
  if p_text is not null and (char_length(p_text) not between 1 and 80 or p_text <> btrim(p_text)
                             or p_text ~ '[\x01-\x1f\x7f-\x9f\u2028\u2029]') then
    raise exception 'fafa:bad_claim_note';
  end if;
  update public.events
    set settings = case when p_text is null then settings - 'claim_note' else jsonb_set(settings, '{claim_note}', to_jsonb(p_text)) end
    where id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.branding', jsonb_build_object('item', 'claim', 'custom', p_text is not null));
end $$;
revoke all on function app.set_claim_note(uuid, text) from public, anon, authenticated;
grant execute on function app.set_claim_note(uuid, text) to fafa_app;

-- 其餘同 20261227000025
create or replace function app.stage_board(p_event uuid, p_user uuid, p_pairing uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_ok boolean;
begin
  if p_pairing is not null then
    v_ok := exists (select 1 from app.stage_pairs_valid(p_event, array[p_pairing]));
  else
    v_ok := p_user is not null and exists (select 1 from app.event_members(p_event, array[p_user]));
  end if;
  if not v_ok then return null; end if;
  return (
    with e as (select * from public.events where id = p_event),
    cfg as (select coalesce(e.settings->'winner'->>'show', '') in ('name_no', 'name_dept_no') as with_no from e),
    ws as (
      select p.id as prize_id, p.position, p.created_at, p.name as prize, d.seq, w.position as pos,
             jsonb_build_object('id', w.id, 'n', left(coalesce(w.name, ''), 40), 'd', left(coalesce(w.department, ''), 30))
               || case when (select with_no from cfg) and nullif(btrim(w.employee_no), '') is not null
                       then jsonb_build_object('e', right(btrim(w.employee_no), 3)) else '{}'::jsonb end as w
      from public.winners w
      join public.draws d on d.id = w.draw_id
      join public.prizes p on p.id = d.prize_id and p.event_id = d.event_id
      where d.event_id = p_event
        and exists (select 1 from public.draw_actions x where x.draw_id = d.id and x.action = 'reveal')
        and not app.winner_voided(w.id)
    ),
    groups as (
      select prize_id, min(position) as position, min(created_at) as created_at, min(prize) as prize,
             jsonb_agg(w order by seq, pos) as list
      from ws group by prize_id
    )
    select jsonb_build_object(
      'rules', e.settings->'draw_rules',
      'claim', e.settings->'claim_note',
      'mask', coalesce(e.settings->'winner'->>'mask', '') = 'true',
      'prizes', coalesce((select jsonb_agg(jsonb_build_object(
                  'name', p.name,
                  'here', coalesce((p.rules->>'requireCheckedIn')::boolean, false),
                  'once', coalesce((p.rules->>'excludeWinners')::boolean, false)) order by p.position, p.created_at, p.id)
                from public.prizes p where p.event_id = p_event and p.kind = 'normal'), '[]'::jsonb),
      'winners', coalesce((select jsonb_agg(jsonb_build_object('prize', g.prize, 'list', g.list) order by g.position, g.created_at, g.prize_id)
                from groups g), '[]'::jsonb))
    from e);
end $$;

-- 自動揭曉 -----------------------------------------------------------------------
alter table public.prizes add column auto_reveal integer
  constraint prizes_auto_reveal_range check (auto_reveal is null or (kind = 'normal' and auto_reveal between 3 and 30));

-- 設定開始後幾秒自動揭曉（null 是手動）。和 app.prize_save 在同一個交易裡呼叫（獎項的鎖、版本、有沒有正在抽都在那裡檢查過）。
create function app.prize_set_auto_reveal(p_event uuid, p_prize uuid, p_seconds integer) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.lock_open_event(p_event);
  v_old public.prizes;
begin
  select * into v_old from public.prizes p
    where p.id = p_prize and p.event_id = p_event and p.org_id = v_org and p.kind in ('normal', 'bonus') for update;
  if not found then raise exception 'fafa:prize_not_found'; end if;
  if p_seconds is not null and (v_old.kind <> 'normal' or p_seconds not between 3 and 30) then raise exception 'fafa:bad_prize'; end if;
  if v_old.auto_reveal is not distinct from p_seconds then return; end if;
  update public.prizes p set auto_reveal = p_seconds where p.id = p_prize;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'prize.auto_reveal',
            jsonb_build_object('prize', p_prize, 'from', v_old.auto_reveal, 'to', p_seconds));
end $$;
revoke all on function app.prize_set_auto_reveal(uuid, uuid, integer) from public, anon, authenticated;
grant execute on function app.prize_set_auto_reveal(uuid, uuid, integer) to fafa_app;

-- 其餘同 20261215000011
create or replace function app.prize_public(p public.prizes) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object('id', p.id, 'name', p.name, 'animation', p.animation, 'kind', p.kind, 'provider', p.provider,
    'autoReveal', p.auto_reveal,
    'image', (select i.hash from public.prize_images i where i.prize_id = p.id))
$$;

-- 其餘同 20261215000011。這一輪幾秒自動揭曉只看開始時記下來的那一份（沒記的是舊的，一律手動）
create or replace function app.draw_prize_snapshot(d public.draws, p_base jsonb) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select p_base || jsonb_build_object(
    'name', d.rules->'prize'->>'name',
    'animation', coalesce(d.rules->'prize'->>'animation', p_base->>'animation'),
    'kind', coalesce(d.rules->'prize'->>'kind', p_base->>'kind'),
    'provider', d.rules->'prize'->>'provider',
    'autoReveal', d.rules->'prize'->'autoReveal',
    'image', (select i.hash from public.prize_images i where i.prize_id = d.prize_id and i.hash = d.rules->'prize'->>'image'))
$$;

-- 其餘同 20261215000012
create or replace function app.prize_list(p_event uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v_pending boolean;
begin
  if not exists (select 1 from public.events e where e.id = p_event and e.org_id = v_org) then raise exception 'fafa:event_not_found'; end if;
  v_pending := app.pending_draw(p_event) is not null;
  return jsonb_build_object(
    'pending', v_pending,
    'departments', coalesce((select jsonb_agg(d order by d) from (select distinct a.department as d from public.attendees a
                              where a.event_id = p_event and a.department is not null and a.department <> '' order by 1 limit 500) x), '[]'::jsonb),
    'tags', coalesce((select jsonb_agg(t order by t) from (select distinct unnest(a.tags) as t from public.attendees a
                       where a.event_id = p_event order by 1 limit 200) x), '[]'::jsonb),
    'prizes', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', p.id, 'name', p.name, 'quantity', p.quantity, 'perDraw', p.per_draw, 'provider', p.provider, 'value', p.value,
        'type', p.prize_type, 'basis', p.value_basis, 'autoReveal', p.auto_reveal,
        'kind', p.kind, 'animation', p.animation, 'rules', p.rules, 'version', p.version,
        'image', (select i.hash from public.prize_images i where i.prize_id = p.id),
        'drawn', (select count(*) from app.valid_winners(p_event) v where v.prize_id = p.id),
        'rounds', (select count(*) from public.draws d where d.prize_id = p.id),
        -- 有抽獎還沒揭曉時不算符合人數：人數的變化會讓人猜出誰已經被抽中
        'eligible', case when v_pending then null else (select count(*) from app.prize_pool(p_event, p.rules, p.id)) end
      ) order by p.position, p.created_at, p.id)
      from public.prizes p where p.event_id = p_event and p.kind in ('normal', 'bonus')), '[]'::jsonb));
end $$;

-- 其餘同 20261215000011。快照多記 autoReveal；回應多帶開始時的主控世代
create or replace function app.draw_start(p_event uuid, p_user uuid, p_prize uuid, p_epoch integer, p_request uuid, p_version integer, p_expect integer, p_redraw boolean) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  v_redraw boolean := coalesce(p_redraw, false);
  v_status text;
  v_epoch integer;
  v_prize public.prizes;
  v_draw public.draws;
  v_left integer;
  v_vacant integer;
  v_count integer;
  v_pool uuid[];
  v_picked uuid[];
  v_sample jsonb;
begin
  if p_request is null or p_epoch is null then raise exception 'fafa:bad_option'; end if;
  -- 鎖的順序固定是「活動 → 抽獎鎖」
  select e.status, e.control_epoch into v_status, v_epoch from public.events e where e.id = p_event for share;
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_event::text, 0));

  select * into v_draw from public.draws d where d.event_id = p_event and d.request_id = p_request;
  if found then
    -- 同一個編號只能是同一個獎項的那一次
    -- 同一個編號只能是同一個獎項、同一種（一般或重抽）的那一次
    if v_draw.prize_id is distinct from p_prize or v_draw.kind <> (case when v_redraw then 'redraw' else 'draw' end) then raise exception 'fafa:request_conflict'; end if;
    return jsonb_build_object('draw', v_draw.id, 'seq', v_draw.seq, 'round', v_draw.round, 'count', v_draw.count,
      'pool', v_draw.pool_size, 'prize', app.draw_prize_view(v_draw), 'sample', '[]'::jsonb, 'repeat', true, 'redraw', v_draw.kind = 'redraw',
      'epoch', v_draw.control_epoch,
      'state', (select x.action from public.draw_actions x where x.draw_id = v_draw.id));
  end if;

  -- 這個編號已經用在加碼或指定頒獎
  if exists (select 1 from public.prizes p where p.event_id = p_event and p.request_id = p_request) then raise exception 'fafa:request_conflict'; end if;
  if v_status = 'draft' then raise exception 'fafa:draw_not_open'; end if;
  if v_status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  if v_epoch <> p_epoch then raise exception 'fafa:control_lost'; end if;
  if app.pending_draw(p_event) is not null then raise exception 'fafa:draw_pending'; end if;

  select * into v_prize from public.prizes p where p.id = p_prize and p.event_id = p_event and p.kind in ('normal', 'bonus');
  if not found then raise exception 'fafa:prize_not_found'; end if;
  v_left := v_prize.quantity - (select count(*) from app.valid_winners(p_event) v where v.prize_id = p_prize);
  v_vacant := app.prize_vacancies(p_prize);
  if v_redraw and v_vacant < 1 then raise exception 'fafa:no_vacancy'; end if;
  if v_left <= 0 then raise exception 'fafa:prize_exhausted'; end if;
  -- 作廢空出來的缺額只能用重抽補（才會標明是重抽）
  if not v_redraw and v_left - v_vacant <= 0 then raise exception 'fafa:redraw_needed'; end if;

  select coalesce(array_agg(x order by x), '{}') into v_pool from app.prize_pool(p_event, v_prize.rules, p_prize) x;
  if cardinality(v_pool) = 0 then raise exception 'fafa:pool_empty'; end if;
  v_count := least(case when v_redraw then least(v_vacant, v_left, 300) else least(v_prize.per_draw, v_left - v_vacant) end, cardinality(v_pool));
  if p_version is null or p_expect is null or v_prize.version <> p_version or v_count <> p_expect then raise exception 'fafa:draw_changed'; end if;

  v_picked := app.pick_random(v_pool, v_count);

  insert into public.draws (org_id, event_id, prize_id, round, request_id, count, pool_size, pool_hash, rules, rng, actor_user_id, control_epoch, kind)
    values (v_org, p_event, p_prize,
            (select coalesce(max(d.round), 0) + 1 from public.draws d where d.prize_id = p_prize),
            p_request, v_count, cardinality(v_pool), app.pool_fingerprint(v_pool),
            jsonb_build_object('prize', jsonb_build_object('name', v_prize.name, 'quantity', v_prize.quantity, 'perDraw', v_prize.per_draw,
                                                           'kind', v_prize.kind, 'provider', v_prize.provider, 'value', v_prize.value,
                                                           'animation', v_prize.animation, 'version', v_prize.version, 'autoReveal', v_prize.auto_reveal,
                                                           'image', (select i.hash from public.prize_images i where i.prize_id = p_prize)),
                               'rules', v_prize.rules)
              -- 重抽：記下這一輪補的是哪幾位被作廢的得獎者空出來的缺額（照作廢的先後，前面補過的不算）
              || case when v_redraw then jsonb_build_object('redrawFor', (
                   select coalesce(jsonb_agg(q.winner_id order by q.id), '[]'::jsonb) from (
                     select v.winner_id, v.id from public.winner_actions v join public.winners w on w.id = v.winner_id
                     where w.prize_id = p_prize and v.action = 'void' and not app.draw_cancelled(w.draw_id)
                     order by v.id
                     offset (select coalesce(sum(d.count), 0) from public.draws d where d.prize_id = p_prize and d.kind = 'redraw' and not app.draw_cancelled(d.id))
                     limit v_count) q)) else '{}'::jsonb end,
            'pgcrypto.gen_random_bytes', p_user, v_epoch, case when v_redraw then 'redraw' else 'draw' end)
    returning * into v_draw;
  insert into public.winners (draw_id, org_id, event_id, prize_id, attendee_id, position, name, employee_no, department, category)
    select v_draw.id, v_org, p_event, p_prize, a.id, o.n, a.name, a.employee_no, a.department, a.category
    from unnest(v_picked) with ordinality as o(id, n) join public.attendees a on a.id = o.id;
  if (select count(*) from public.winners w where w.draw_id = v_draw.id) <> v_count then raise exception 'fafa:draw_failed'; end if;

  -- 給動畫用的名字：從獎池另外隨機取（最多 60 個），和抽出的結果無關
  select coalesce(jsonb_agg(left(s.name, 20)), '[]'::jsonb) into v_sample
    from (select a.name from public.attendees a where a.id = any(v_pool) order by random() limit 60) s;

  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, p_user, case when v_redraw then 'draw.redraw' else 'draw.start' end,
            jsonb_build_object('draw', v_draw.id, 'prize', p_prize, 'round', v_draw.round, 'count', v_count, 'pool', cardinality(v_pool)));

  return jsonb_build_object('draw', v_draw.id, 'seq', v_draw.seq, 'round', v_draw.round, 'count', v_count,
    'pool', cardinality(v_pool), 'prize', app.draw_prize_view(v_draw), 'sample', v_sample, 'repeat', false, 'redraw', v_redraw, 'state', null,
    'epoch', v_draw.control_epoch);
end $$;

-- 其餘同 20261215000011。p_auto 只記進操作紀錄（「自動揭曉」），不影響任何判斷
drop function app.draw_reveal(uuid, uuid, uuid, integer);
create function app.draw_reveal(p_event uuid, p_user uuid, p_draw uuid, p_epoch integer, p_auto boolean default false) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  v_epoch integer;
  v_draw public.draws;
  v_action text;
begin
  select e.control_epoch into v_epoch from public.events e where e.id = p_event for share;
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_event::text, 0));
  select * into v_draw from public.draws d where d.id = p_draw and d.event_id = p_event;
  if not found then raise exception 'fafa:draw_not_found'; end if;
  select x.action into v_action from public.draw_actions x where x.draw_id = p_draw;
  if v_action = 'cancel' then raise exception 'fafa:draw_cancelled'; end if;
  if v_action is null then
    if p_epoch is null or v_epoch <> p_epoch then raise exception 'fafa:control_lost'; end if;
    insert into public.draw_actions (draw_id, org_id, event_id, action, actor_user_id, control_epoch)
      values (p_draw, v_org, p_event, 'reveal', p_user, v_epoch);
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (v_org, p_event, p_user, 'draw.reveal', jsonb_build_object('draw', p_draw, 'prize', v_draw.prize_id, 'round', v_draw.round)
              || case when p_auto then jsonb_build_object('auto', true) else '{}'::jsonb end);
  end if;
  return app.draw_revealed_view(v_draw);
end $$;
revoke all on function app.draw_reveal(uuid, uuid, uuid, integer, boolean) from public, anon, authenticated;
grant execute on function app.draw_reveal(uuid, uuid, uuid, integer, boolean) to fafa_app;

-- 其餘同 20261219000017
create or replace function app.offline_pack(p_event uuid, p_user uuid, p_device text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_epoch integer := app.live_holder(p_event, p_user, p_device, true);
  v_org uuid;
  v_pack jsonb;
  v_date date;
  v_pending uuid;
begin
  select e.org_id, e.event_date into v_org, v_date from public.events e where e.id = p_event;
  -- 活動日過了就不再給名單：裝置上的那一份在活動日結束後 24 小時會自己清掉（用那台電腦的當地時間算），
  -- 這裡是伺服器這邊的最後一道（用世界協調時間算、多留一天，任何時區都不會比裝置早）。
  if v_date is not null and (now() at time zone 'utc') > (v_date + 3)::timestamp then raise exception 'fafa:pack_expired'; end if;
  -- 和開始抽獎、揭曉、取消、作廢用同一把鎖：整份資料包是同一個時間點的樣子
  -- （不然下載到一半剛好揭曉，同一輪會同時出現在「已揭曉」和「還沒揭曉」裡）。
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_event::text, 0));
  v_pending := app.pending_draw(p_event);
  select jsonb_build_object(
    'v', 2,
    'at', now(),
    'event', jsonb_build_object('id', e.id, 'code', e.code, 'name', e.name, 'date', to_char(e.event_date, 'YYYY-MM-DD'), 'status', e.status,
                                'epoch', e.control_epoch, 'rosterVersion', e.roster_version, 'walkInLottery', e.walk_in_lottery,
                                'offline', app.offline_json(e)),
    'look', app.look_json(e.id),
    'roster', coalesce((select jsonb_agg(jsonb_build_object(
        'id', a.id, 's', a.short_id, 'n', a.name, 'e', a.employee_no, 'd', a.department, 't', a.table_label, 'c', a.category,
        'l', a.lottery_eligible, 'h', a.hire_date, 'g', a.tags, 'w', a.source = 'walk_in') order by a.short_id)
      from public.attendees a where a.event_id = e.id), '[]'::jsonb),
    'here', coalesce((select jsonb_agg(jsonb_build_object('a', c.attendee_id, 'at', c.occurred_at) order by c.occurred_at, c.seq)
      from app.event_checkins(e.id) c), '[]'::jsonb),
    'prizes', coalesce((select jsonb_agg(jsonb_build_object(
        'id', p.id, 'name', p.name, 'quantity', p.quantity, 'perDraw', p.per_draw, 'position', p.position, 'provider', p.provider,
        'kind', p.kind, 'animation', p.animation, 'rules', p.rules, 'version', p.version, 'autoReveal', p.auto_reveal,
        'round', (select coalesce(max(d.round), 0) from public.draws d where d.prize_id = p.id),
        'image', (select i.hash from public.prize_images i where i.prize_id = p.id)) order by p.position, p.created_at, p.id)
      from public.prizes p where p.event_id = e.id), '[]'::jsonb),
    -- 已揭曉的有效得獎者。還沒揭曉的那一輪不給：揭曉前只有伺服器知道結果，主控的控台也不例外。
    'won', coalesce((select jsonb_agg(jsonb_build_object('a', w.attendee_id, 'p', w.prize_id, 'd', w.draw_id))
      from app.valid_winners(e.id) w where exists (select 1 from public.draw_actions x where x.draw_id = w.draw_id)), '[]'::jsonb),
    'pending', v_pending is not null,
    'pendingDraw', (select jsonb_build_object('id', d.id, 'p', d.prize_id, 'seq', d.seq, 'round', d.round, 'count', d.count, 'kind', d.kind,
                                             'name', d.rules->'prize'->>'name')
                    from public.draws d where d.id = v_pending),
    'lastSeq', app.last_draw_seq(e.id),
    'draws', coalesce((select jsonb_agg(jsonb_build_object(
        'id', d.id, 'p', d.prize_id, 'seq', d.seq, 'round', d.round, 'count', d.count, 'kind', d.kind,
        'pz', jsonb_build_object('name', d.rules->'prize'->>'name', 'animation', d.rules->'prize'->>'animation',
                                 'kind', d.rules->'prize'->>'kind', 'provider', d.rules->'prize'->>'provider'),
        'w', coalesce((select jsonb_agg(jsonb_build_object(
                 'id', w.id, 'a', w.attendee_id, 'n', w.name, 'd', w.department, 'e', w.employee_no,
                 'v', (select jsonb_build_object('r', v.reason, 'ret', v.return_to_pool)
                       from public.winner_actions v where v.winner_id = w.id and v.action = 'void'),
                 'c', (app.winner_claim(w.id)).id) order by w.position)
               from public.winners w where w.draw_id = d.id), '[]'::jsonb)) order by d.seq)
      from public.draws d
      where d.event_id = e.id and exists (select 1 from public.draw_actions x where x.draw_id = d.id and x.action = 'reveal')), '[]'::jsonb),
    'quizzes', coalesce((select jsonb_agg(jsonb_build_object('id', z.id, 'name', z.name, 'version', z.version,
        'questions', coalesce((select jsonb_agg(app.question_json(q) order by q.position) from public.questions q where q.quiz_id = z.id), '[]'::jsonb))
        order by z.position, z.created_at)
      from public.quizzes z where z.event_id = e.id), '[]'::jsonb))
    into v_pack from public.events e where e.id = p_event;
  -- 名單下載到裝置上：每個主控世代記一次（之後定期更新不重複記）
  if not exists (select 1 from public.audit_log l where l.event_id = p_event and l.action = 'offline.pack' and (l.detail->>'epoch')::integer = v_epoch) then
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (v_org, p_event, p_user, 'offline.pack', jsonb_build_object('epoch', v_epoch, 'people', jsonb_array_length(v_pack->'roster')));
  end if;
  return v_pack;
end $$;

-- 複製活動與開始彩排共用。其餘同 20261230000028
create or replace function app.copy_setup(p_from uuid, p_to uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_new uuid;
  r record;
  q record;
begin
  -- 獎項：只複製後台設定的；現場加碼、指定頒獎、問答名次的獎是那一場現場產生的，不帶過去
  for r in select * from public.prizes p where p.event_id = p_from and p.kind = 'normal' order by p.position, p.created_at, p.id loop
    insert into public.prizes (org_id, event_id, name, quantity, per_draw, position, provider, value, kind, animation, rules, prize_type, value_basis, auto_reveal)
      values (r.org_id, p_to, r.name, r.quantity, r.per_draw, r.position, r.provider, r.value, r.kind, r.animation, r.rules, r.prize_type, r.value_basis, r.auto_reveal)
      returning id into v_new;
    insert into public.prize_images (prize_id, org_id, event_id, content_type, bytes, hash)
      select v_new, i.org_id, p_to, i.content_type, i.bytes, i.hash from public.prize_images i where i.prize_id = r.id;
  end loop;

  for r in select * from public.quizzes z where z.event_id = p_from order by z.position, z.created_at, z.id loop
    insert into public.quizzes (org_id, event_id, name, position) values (r.org_id, p_to, r.name, r.position) returning id into v_new;
    for q in select * from public.questions x where x.quiz_id = r.id order by x.position loop
      with made as (
        insert into public.questions (org_id, event_id, quiz_id, position, kind, text, options, answer, time_limit, points)
          values (q.org_id, p_to, v_new, q.position, q.kind, q.text, q.options, q.answer, q.time_limit, q.points)
          returning id)
      insert into public.question_images (question_id, org_id, event_id, content_type, bytes, hash)
        select made.id, i.org_id, p_to, i.content_type, i.bytes, i.hash from made join public.question_images i on i.question_id = q.id;
    end loop;
  end loop;

  -- 舞台圖片（名稱、順序、圖片都帶）
  insert into public.stage_images (org_id, event_id, name, position, content_type, bytes, hash)
    select s.org_id, p_to, s.name, s.position, s.content_type, s.bytes, s.hash
    from public.stage_images s where s.event_id = p_from;
end $$;
