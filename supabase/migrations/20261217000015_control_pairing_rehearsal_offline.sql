-- T14：主控權、舞台配對碼、彩排、切換離線與離線資料。
--
-- 部署順序：先套用這個 migration，馬上部署同一個 commit 的程式（舊程式不帶裝置編號，套用後到部署完成之間控台不能抽獎與控制問答）。
--
-- 回滾：
--   1. 先部署回上一版程式。
--   2. drop function app.live_control(uuid, uuid, text), app.live_control_take(uuid, uuid, text, integer),
--        app.live_holder(uuid, uuid, text, boolean), app.room_control(uuid), app.live_gate(uuid, uuid, text, integer),
--        app.quiz_void_held(uuid, uuid, integer, integer), app.room_gate(uuid, integer), app.room_live(uuid), app.device_hash(text);
--      配對、彩排、離線各段的回滾寫在各段開頭；整個檔案要回滾時從後面的段落往前做。
--   3. alter table public.events drop column control_device_hash, drop column control_user, drop column control_at;
--   上一版程式只比對世代編號（events.control_epoch），欄位拿掉後照常運作；已經取得過主控權的活動世代編號不是 0，
--   上一版控台每次操作前會重讀，不受影響。

-- 主控權 -----------------------------------------------------------------------
-- 主控權綁定裝置：資料庫只存裝置編號的雜湊（裝置編號是控台瀏覽器自己產生的亂數，等於這台裝置的通行碼）。
-- 世代編號（control_epoch）在取得或接手時加一；抽獎與問答的每個函式都在同一筆交易裡比對世代編號（見 T08、T12）。
alter table public.events
  add column control_device_hash text check (control_device_hash is null or control_device_hash ~ '^[0-9a-f]{64}$'),
  add column control_user uuid,
  add column control_at timestamptz;

-- 離線進行：從什麼時候開始、離線期間抽獎用哪一份報到資料（synced 已同步的報到／all 全部名單都算已到）。用法見本檔後面「離線資料包與切換離線」。
alter table public.events
  add column offline_since timestamptz,
  add column offline_source text check (offline_source in ('synced', 'all')),
  add constraint events_offline_pair check ((offline_since is null) = (offline_source is null));

-- 活動現在是不是離線進行（給主控權狀態、離線資料包共用）
create function app.offline_json(e public.events) returns jsonb
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case when e.offline_since is null then null else jsonb_build_object('since', e.offline_since, 'source', e.offline_source) end
$$;

create function app.device_hash(p_device text) returns text
language sql immutable set search_path = public, extensions, pg_temp as $$
  select encode(digest(p_device, 'sha256'), 'hex')
$$;

-- 這台控台現在看到的主控權狀態。holder：me（這台）、other（別台）、none（還沒有人開場）。
create function app.live_control(p_event uuid, p_user uuid, p_device text) returns jsonb
language plpgsql stable security definer set search_path = public, extensions, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
begin
  return (select jsonb_build_object(
    'epoch', e.control_epoch, 'status', e.status, 'at', e.control_at,
    'holder', case when e.control_device_hash is null then 'none'
                   when p_device is not null and e.control_device_hash = app.device_hash(p_device) then 'me' else 'other' end,
    'offline', app.offline_json(e), 'rehearsal', e.rehearsal_of is not null)
    from public.events e where e.id = p_event);
end $$;

-- 開場（還沒有人主控時取得）或接手（別台正在主控）。
-- p_expect：接手時要帶「確認框上看到的世代編號」，對不上（這段時間又換人了）就不接手，請操作者再看一次。
-- 這裡鎖住活動那一列：正在進行的抽獎（鎖同一列）要嘛在接手之前完成，要嘛在接手之後被世代編號擋下。
create function app.live_control_take(p_event uuid, p_user uuid, p_device text, p_expect integer) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  v_hash text;
  e public.events;
begin
  if p_device is null or p_device !~ '^[A-Za-z0-9-]{16,64}$' then raise exception 'fafa:bad_option'; end if;
  v_hash := app.device_hash(p_device);
  select * into e from public.events where id = p_event for update;
  if e.status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  if e.control_device_hash is not distinct from v_hash then
    return jsonb_build_object('epoch', e.control_epoch, 'holder', 'me', 'status', e.status, 'at', e.control_at, 'changed', false, 'offline', app.offline_json(e));
  end if;
  if e.control_device_hash is not null and (p_expect is null or p_expect <> e.control_epoch) then
    raise exception 'fafa:control_held';
  end if;
  update public.events set control_epoch = control_epoch + 1, control_device_hash = v_hash, control_user = p_user, control_at = now()
    where id = p_event returning * into e;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, p_user, 'control.take', jsonb_build_object('epoch', e.control_epoch, 'takeover', p_expect is not null));
  return jsonb_build_object('epoch', e.control_epoch, 'holder', 'me', 'status', e.status, 'at', e.control_at, 'changed', true, 'offline', app.offline_json(e));
end $$;

-- 這台裝置是不是現在的主控：是就回傳世代編號，不是就擋下。
-- API 在每個抽獎與問答的操作之前先問這個，再把世代編號交給該操作的函式在交易裡比對：
-- 世代編號和裝置是一對一的（每次換人都加一），所以「先確認裝置、交易裡再確認世代編號」等於在交易裡確認裝置。
-- 活動切到離線進行之後，線上的抽獎與問答操作一律擋下（fafa:event_offline）：離線期間現場由主控那台電腦自己進行，
-- 伺服器這邊不能同時也在抽，回線後才不會有兩份對不起來的結果。p_offline_ok：下載離線資料這種不改變現場的動作不受這個限制。
create function app.live_holder(p_event uuid, p_user uuid, p_device text, p_offline_ok boolean default false) returns integer
language plpgsql stable security definer set search_path = public, extensions, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  v_epoch integer;
  v_offline boolean;
begin
  select e.control_epoch, e.offline_since is not null into v_epoch, v_offline from public.events e
    where e.id = p_event and p_device is not null and e.control_device_hash = app.device_hash(p_device);
  if v_epoch is null then raise exception 'fafa:not_holder'; end if;
  if v_offline and not coalesce(p_offline_ok, false) then raise exception 'fafa:event_offline'; end if;
  return v_epoch;
end $$;

-- 交易裡的主控確認：和要做的操作寫在同一個 SQL 敘述裡（當作那個操作的世代編號參數，或放在前面的子查詢），
-- 所以和操作是同一筆交易。這裡用 for share 鎖住活動那一列直到交易結束——接手與切換離線（都要 for update）只能排在前面或後面：
-- 排在前面，這裡就擋下；排在後面，這個操作已經做完。只靠 live_holder「先問一次」的話，中間那一小段時間換了主控或切了離線會漏掉。
-- p_epoch 是控台以為的世代編號：對不上（包含故意帶下一個編號）一律擋下；null 表示這個操作控台不帶編號，只確認裝置。
create function app.live_gate(p_event uuid, p_user uuid, p_device text, p_epoch integer) returns integer
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  e public.events;
begin
  select * into e from public.events where id = p_event for share;
  if p_device is null or e.control_device_hash is null or e.control_device_hash is distinct from app.device_hash(p_device) then
    raise exception 'fafa:not_holder';
  end if;
  if e.offline_since is not null then raise exception 'fafa:event_offline'; end if;
  if p_epoch is not null and p_epoch <> e.control_epoch then raise exception 'fafa:control_lost'; end if;
  return e.control_epoch;
end $$;

-- 房間物件在佇列裡真的要執行問答指令時用：同一筆交易裡確認世代編號沒變、也沒有切到離線，再作廢這一題。
create function app.room_gate(p_event uuid, p_epoch integer) returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  e public.events;
begin
  select * into e from public.events where id = p_event for share;
  if e.id is null or e.control_device_hash is null or p_epoch is null or p_epoch <> e.control_epoch then raise exception 'fafa:control_lost'; end if;
  if e.offline_since is not null then raise exception 'fafa:event_offline'; end if;
  return e.control_epoch;
end $$;
create function app.quiz_void_held(p_event uuid, p_game uuid, p_idx integer, p_epoch integer) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform app.room_gate(p_event, p_epoch);
  perform app.quiz_void(p_event, p_game, p_idx);
end $$;

-- 房間物件問資料庫「現在的實際狀態」：主控（世代編號與裝置編號的雜湊；還沒有人開場是 null）、是不是離線進行。
-- 活動不存在（彩排分身已經刪掉）回傳 null。房間每次要放行場景切換、執行問答指令、有控台或舞台連上時都問一次：
-- 通知沒送到、房間重啟之後，靠這個對回來。
create function app.room_live(p_event uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'control', case when e.control_device_hash is null then null else jsonb_build_object('epoch', e.control_epoch, 'key', e.control_device_hash) end,
    'offline', app.offline_json(e))
  from public.events e where e.id = p_event
$$;

-- 房間物件問現在的主控：世代編號與裝置編號的雜湊。還沒有人開場回傳 null。
create function app.room_control(p_event uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select case when e.control_device_hash is null then null
              else jsonb_build_object('epoch', e.control_epoch, 'key', e.control_device_hash) end
  from public.events e where e.id = p_event
$$;

revoke all on function app.device_hash(text), app.offline_json(public.events), app.live_control(uuid, uuid, text), app.live_control_take(uuid, uuid, text, integer),
  app.live_holder(uuid, uuid, text, boolean), app.room_control(uuid), app.live_gate(uuid, uuid, text, integer), app.room_gate(uuid, integer),
  app.quiz_void_held(uuid, uuid, integer, integer), app.room_live(uuid)
  from public, anon, authenticated;
grant execute on function app.live_control(uuid, uuid, text), app.live_control_take(uuid, uuid, text, integer),
  app.live_holder(uuid, uuid, text, boolean), app.room_control(uuid), app.live_gate(uuid, uuid, text, integer), app.room_gate(uuid, integer),
  app.quiz_void_held(uuid, uuid, integer, integer), app.room_live(uuid) to fafa_app;

-- 舞台配對（AC-LIV-02）-----------------------------------------------------------
-- 另一台電腦（沒有登入）開舞台頁：先拿到一組 6 碼配對碼顯示在畫面上，控台輸入後那台電腦才能顯示，而且只能顯示。
-- 配對碼 5 分鐘內有效、只能用一次；控台輸錯 5 次，這場活動所有等待中的配對碼都作廢，舞台會自己換一組。
-- 資料庫不存配對碼與那台電腦的通行碼本身，只存雜湊。來源位址也只存雜湊（限制同一個來源一直要配對碼）。
--
-- 回滾：drop function app.stage_pair_begin(uuid, text, text), app.stage_pair_state(uuid, text), app.stage_pair_confirm(uuid, uuid, text),
--   app.stage_pair_list(uuid, uuid), app.stage_pair_revoke(uuid, uuid, uuid), app.stage_pairs_valid(uuid, uuid[]), app.stage_self_qr(uuid, uuid);
--   drop table public.stage_pairings; delete from public.data_registry where table_name = 'stage_pairings';
create table public.stage_pairings (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  event_id uuid not null,
  code_hash text not null check (code_hash ~ '^[0-9a-f]{64}$'),
  secret_hash text not null check (secret_hash ~ '^[0-9a-f]{64}$'),
  source_hash text check (source_hash is null or source_hash ~ '^[0-9a-f]{64}$'),
  attempts integer not null default 0 check (attempts between 0 and 5),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  paired_at timestamptz,
  paired_by uuid,
  revoked_at timestamptz,
  revoked_by uuid,
  last_seen_at timestamptz,
  foreign key (event_id, org_id) references public.events(id, org_id) on delete cascade
);
create index stage_pairings_event_idx on public.stage_pairings(event_id);
alter table public.stage_pairings enable row level security;
insert into public.data_registry (table_name, has_personal_data, retention) values
  ('stage_pairings', false, '活動日後 90 天');

-- 等待中：還沒配對、沒過期、沒被輸錯到作廢、沒被解除
create function app.stage_pair_pending(p public.stage_pairings) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select p.paired_at is null and p.revoked_at is null and p.attempts < 5 and p.expires_at > now()
$$;

-- 舞台要一組配對碼（不必登入）。回傳配對編號、配對碼、到期時間。
-- p_secret_hash：那台電腦的通行碼的雜湊（之後問狀態、換連線憑證都要帶通行碼）。
create function app.stage_pair_begin(p_event uuid, p_secret_hash text, p_source_hash text) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  e public.events;
  v_code text;
  v_n bigint;
  v_id uuid;
  v_until timestamptz := now() + interval '5 minutes';
begin
  if p_secret_hash is null or p_secret_hash !~ '^[0-9a-f]{64}$' then raise exception 'fafa:bad_option'; end if;
  -- 這個端點不用登入：先不鎖地看一次，活動不存在、已結束、名額滿了就直接回絕，
  -- 不讓外面的人靠一直打這裡去佔住活動那一列的鎖（抽獎、主控切換都要鎖同一列）。
  -- 不存在與已結束回同一個結果：沒經過控台確認的人不該分得出來。
  if not exists (select 1 from public.events x where x.id = p_event and x.status not in ('ended', 'readonly')) then
    raise exception 'fafa:event_not_found';
  end if;
  if (select count(*) from public.stage_pairings p where p.event_id = p_event and app.stage_pair_pending(p)) >= 20
     or (p_source_hash is not null and (select count(*) from public.stage_pairings p
           where p.event_id = p_event and p.source_hash = p_source_hash and app.stage_pair_pending(p)) >= 5) then
    raise exception 'fafa:too_many_pairings';
  end if;
  -- 鎖住活動那一列：同時來的請求排隊，才數得準等待中的數量、配對碼也不會重複
  select * into e from public.events where id = p_event for update;
  if e.id is null or e.status in ('ended', 'readonly') then raise exception 'fafa:event_not_found'; end if;
  -- 沒配對成功的舊紀錄放一天就清掉
  delete from public.stage_pairings p where p.event_id = p_event and p.paired_at is null and p.created_at < now() - interval '1 day';
  if (select count(*) from public.stage_pairings p where p.event_id = p_event and app.stage_pair_pending(p)) >= 20
     or (p_source_hash is not null and (select count(*) from public.stage_pairings p
           where p.event_id = p_event and p.source_hash = p_source_hash and app.stage_pair_pending(p)) >= 5) then
    raise exception 'fafa:too_many_pairings';
  end if;
  loop
    -- 6 碼數字：取 4 個亂數位元組，超出整除範圍的丟掉重取（每個數字機率一樣）
    v_n := ('x' || encode(gen_random_bytes(4), 'hex'))::bit(32)::bigint;
    continue when v_n >= 4294000000;
    v_code := lpad((v_n % 1000000)::text, 6, '0');
    exit when not exists (select 1 from public.stage_pairings p
      where p.event_id = p_event and p.code_hash = app.device_hash(p_event::text || ':' || v_code) and app.stage_pair_pending(p));
  end loop;
  insert into public.stage_pairings (org_id, event_id, code_hash, secret_hash, source_hash, expires_at)
    values (e.org_id, p_event, app.device_hash(p_event::text || ':' || v_code), p_secret_hash, p_source_hash, v_until)
    returning id into v_id;
  return jsonb_build_object('id', v_id, 'code', v_code, 'until', v_until);
end $$;

-- 舞台問自己這組配對現在的狀態（要帶通行碼的雜湊）：pending 等控台輸入、paired 已配對、void 作廢或過期（要換一組）、revoked 被解除。
-- 已配對的回傳活動編號（換連線憑證用），並記下最後出現的時間（最多每 30 秒寫一次）。
create function app.stage_pair_state(p_id uuid, p_secret_hash text) returns jsonb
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
  -- 活動結束後配對就失效（那台電腦不再顯示）
  if v_status is null or v_status in ('ended', 'readonly') then return jsonb_build_object('state', 'revoked'); end if;
  if p.last_seen_at is null or p.last_seen_at < now() - interval '30 seconds' then
    update public.stage_pairings set last_seen_at = now() where id = p.id;
  end if;
  return jsonb_build_object('state', 'paired', 'event', p.event_id);
end $$;

-- 控台輸入配對碼。對了：那一組配對成功。錯了：這場活動所有等待中的配對碼各記一次錯，滿 5 次的作廢。
create function app.stage_pair_confirm(p_event uuid, p_user uuid, p_code text) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  v_status text;
  v_id uuid;
begin
  select e.status into v_status from public.events e where e.id = p_event for update;
  if v_status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  if p_code is null or p_code !~ '^[0-9]{6}$' then raise exception 'fafa:bad_option'; end if;
  select p.id into v_id from public.stage_pairings p
    where p.event_id = p_event and p.code_hash = app.device_hash(p_event::text || ':' || p_code) and app.stage_pair_pending(p)
    for update;
  if v_id is null then
    update public.stage_pairings p set attempts = p.attempts + 1 where p.event_id = p_event and app.stage_pair_pending(p);
    return jsonb_build_object('ok', false);
  end if;
  update public.stage_pairings set paired_at = now(), paired_by = p_user where id = v_id;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, p_user, 'stage.pair', jsonb_build_object('pairing', v_id));
  return jsonb_build_object('ok', true, 'id', v_id);
end $$;

-- 控台看這場活動已配對的舞台。
create function app.stage_pair_list(p_event uuid, p_user uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.live_org(p_event, p_user);
begin
  return coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'pairedAt', p.paired_at, 'seenAt', p.last_seen_at) order by p.paired_at, p.id)
    from public.stage_pairings p where p.event_id = p_event and p.paired_at is not null and p.revoked_at is null), '[]'::jsonb);
end $$;

-- 解除配對。回傳有沒有解除到（已經解除過的回 false）。
create function app.stage_pair_revoke(p_event uuid, p_user uuid, p_id uuid) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  v_hit boolean;
begin
  update public.stage_pairings set revoked_at = now(), revoked_by = p_user
    where id = p_id and event_id = p_event and paired_at is not null and revoked_at is null;
  v_hit := found;
  if v_hit then
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (v_org, p_event, p_user, 'stage.unpair', jsonb_build_object('pairing', p_id));
  end if;
  return v_hit;
end $$;

-- 房間物件定期確認：這幾組配對哪些還有效（已配對、沒被解除、活動沒結束）。
create function app.stage_pairs_valid(p_event uuid, p_ids uuid[]) returns setof uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select p.id from public.stage_pairings p join public.events e on e.id = p.event_id
  where p.event_id = p_event and p.id = any(p_ids) and p.paired_at is not null and p.revoked_at is null
    and e.status not in ('ended', 'readonly')
$$;

-- 配對的舞台拿活動 QR（歡迎牆）：配對還有效才給。
create function app.stage_self_qr(p_event uuid, p_pairing uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_pairing is null or not exists (select 1 from app.stage_pairs_valid(p_event, array[p_pairing])) then return null; end if;
  perform app.auto_open_checkin(p_event);
  return (select jsonb_build_object('code', e.code, 'mode', e.self_checkin, 'status', e.status) from public.events e where e.id = p_event);
end $$;

revoke all on function
  app.stage_pair_pending(public.stage_pairings), app.stage_pair_begin(uuid, text, text), app.stage_pair_state(uuid, text),
  app.stage_pair_confirm(uuid, uuid, text), app.stage_pair_list(uuid, uuid), app.stage_pair_revoke(uuid, uuid, uuid),
  app.stage_pairs_valid(uuid, uuid[]), app.stage_self_qr(uuid, uuid)
  from public, anon, authenticated;
grant execute on function
  app.stage_pair_begin(uuid, text, text), app.stage_pair_state(uuid, text), app.stage_pair_confirm(uuid, uuid, text),
  app.stage_pair_list(uuid, uuid), app.stage_pair_revoke(uuid, uuid, uuid), app.stage_pairs_valid(uuid, uuid[]), app.stage_self_qr(uuid, uuid)
  to fafa_app;

-- 彩排（AC-LIV-03）---------------------------------------------------------------
-- 彩排用的是活動的「分身」：開始彩排時把名單、獎項、題庫、主視覺複製成另一場活動，控台與舞台對分身操作，
-- 結束彩排把分身整場刪掉。正式活動的報到、抽獎、問答紀錄完全不會被碰到（抽獎紀錄只增不改，沒辦法事後挑出彩排的刪掉）。
-- 分身有自己的活動代碼與金鑰：彩排時的個人連結、活動 QR 和正式的不一樣，彩排完就失效。
--
-- 回滾：drop function app.rehearsal_start(uuid, text, boolean), app.rehearsal_end(uuid, uuid), app.rehearsal_of(uuid);
--   delete from public.events where rehearsal_of is not null; alter table public.events drop column rehearsal_of;
alter table public.events add column rehearsal_of uuid references public.events(id) on delete cascade
  check (rehearsal_of is null or rehearsal_of <> id);
-- 一場活動同時只有一個彩排分身
create unique index events_one_rehearsal on public.events(rehearsal_of) where rehearsal_of is not null;

-- 開始彩排：複製出分身。已經有分身就回傳那一個（不重複建立）。
-- p_all_here：把名單上每個人都算已報到（方便直接試抽「要已報到」的獎項）；不勾就照正式流程自己試報到。
create function app.rehearsal_start(p_event uuid, p_code text, p_all_here boolean) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  e public.events;
  v_id uuid;
  v_new uuid;
  r record;
  q record;
begin
  if v_org is null then raise exception 'fafa:not_member'; end if;
  select * into e from public.events where id = p_event and org_id = v_org for update;
  if e.id is null then raise exception 'fafa:event_not_found'; end if;
  if e.rehearsal_of is not null then raise exception 'fafa:is_rehearsal'; end if;
  if e.status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  select x.id into v_id from public.events x where x.rehearsal_of = p_event;
  if v_id is not null then return jsonb_build_object('id', v_id, 'created', false); end if;

  insert into public.events (org_id, code, name, event_date, starts_at, activated_at, attendee_limit, settings, primary_color,
                             walk_in_lottery, self_checkin, welcome_names, short_id_seq, rehearsal_of)
    -- 名稱加上「【彩排】」：匯出的清冊、手機頁、報到站、後台標題都用活動名稱，這樣每個地方都看得出是彩排
    values (e.org_id, p_code, left('【彩排】' || e.name, 100), e.event_date, e.starts_at, e.activated_at, e.attendee_limit, e.settings, e.primary_color,
            e.walk_in_lottery, e.self_checkin, e.welcome_names, e.short_id_seq, e.id)
    returning id into v_id;

  insert into public.attendees (org_id, event_id, short_id, employee_no, name, department, table_label, category, source,
                                lottery_eligible, hire_date, diet, tags, note)
    select a.org_id, v_id, a.short_id, a.employee_no, a.name, a.department, a.table_label, a.category, a.source,
           a.lottery_eligible, a.hire_date, a.diet, a.tags, a.note
    from public.attendees a where a.event_id = p_event;

  insert into public.event_assets (event_id, org_id, kind, content_type, bytes, hash)
    select v_id, s.org_id, s.kind, s.content_type, s.bytes, s.hash from public.event_assets s where s.event_id = p_event;

  -- 獎項：只複製後台設定的；現場加碼、指定頒獎、問答名次的獎是正式活動現場產生的，不帶過去
  for r in select * from public.prizes p where p.event_id = p_event and p.kind = 'normal' order by p.position, p.created_at, p.id loop
    insert into public.prizes (org_id, event_id, name, quantity, per_draw, position, provider, value, kind, animation, rules, prize_type, value_basis)
      values (r.org_id, v_id, r.name, r.quantity, r.per_draw, r.position, r.provider, r.value, r.kind, r.animation, r.rules, r.prize_type, r.value_basis)
      returning id into v_new;
    insert into public.prize_images (prize_id, org_id, event_id, content_type, bytes, hash)
      select v_new, i.org_id, v_id, i.content_type, i.bytes, i.hash from public.prize_images i where i.prize_id = r.id;
  end loop;

  for r in select * from public.quizzes z where z.event_id = p_event order by z.position, z.created_at, z.id loop
    insert into public.quizzes (org_id, event_id, name, position) values (r.org_id, v_id, r.name, r.position) returning id into v_new;
    for q in select * from public.questions x where x.quiz_id = r.id order by x.position loop
      with made as (
        insert into public.questions (org_id, event_id, quiz_id, position, kind, text, options, answer, time_limit, points)
          values (q.org_id, v_id, v_new, q.position, q.kind, q.text, q.options, q.answer, q.time_limit, q.points)
          returning id)
      insert into public.question_images (question_id, org_id, event_id, content_type, bytes, hash)
        select made.id, i.org_id, v_id, i.content_type, i.bytes, i.hash from made join public.question_images i on i.question_id = q.id;
    end loop;
  end loop;

  -- 彩排一開始就開放報到（分片數和正式的同一個算法）
  perform app.open_checkin(v_id);
  if coalesce(p_all_here, false) then
    insert into public.checkin_events (id, org_id, event_id, attendee_id, kind, method, station_id, occurred_at)
      select gen_random_uuid(), a.org_id, v_id, a.id, 'checkin', 'search', null, clock_timestamp()
      from public.attendees a where a.event_id = v_id;
  end if;

  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'rehearsal.start', jsonb_build_object('all_here', coalesce(p_all_here, false)));
  return jsonb_build_object('id', v_id, 'created', true);
end $$;

-- 結束彩排：把分身整場刪掉（名單副本、彩排的報到、抽獎、問答紀錄、配對的舞台都一起）。
-- p_event 可以是正式活動，也可以是分身自己。回傳被刪掉的分身編號與代碼（API 用來清掉房間裡的狀態）；沒有分身回傳 null。
-- p_expect：操作者畫面上看到的那個分身。這段時間別人已經結束它、又開了新的一輪彩排時，不刪新的（fafa:rehearsal_changed）。
create function app.rehearsal_end(p_event uuid, p_expect uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  e public.events;
  c public.events;
  v_draws integer;
  v_games integer;
begin
  if v_org is null then raise exception 'fafa:not_member'; end if;
  select * into e from public.events where id = p_event and org_id = v_org;
  if e.id is null then raise exception 'fafa:event_not_found'; end if;
  -- 一律先鎖正式活動再鎖分身（和開始彩排同一個順序）
  perform 1 from public.events where id = coalesce(e.rehearsal_of, e.id) for update;
  select * into c from public.events x where x.org_id = v_org and x.rehearsal_of is not null
    and (x.id = p_event or x.rehearsal_of = p_event) for update;
  if c.id is null then return null; end if;
  if p_expect is null then raise exception 'fafa:bad_option'; end if;
  if c.id <> p_expect then raise exception 'fafa:rehearsal_changed'; end if;
  select count(*) into v_draws from public.draws d where d.event_id = c.id;
  select count(*) into v_games from public.quiz_games g where g.event_id = c.id;
  -- 只會刪到分身：條件再寫一次 rehearsal_of is not null，正式活動不可能被這裡刪掉
  delete from public.events where id = c.id and rehearsal_of is not null;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, c.rehearsal_of, app.current_user_id(), 'rehearsal.end', jsonb_build_object('draws', v_draws, 'games', v_games));
  return jsonb_build_object('id', c.id, 'code', c.code, 'shards', c.shard_count, 'of', c.rehearsal_of);
end $$;

-- 這場活動是不是彩排分身（舞台、控台、手機用來標示「彩排」；不必登入也查得到，只回是或不是）。
create function app.rehearsal_of(p_event uuid) returns uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select e.rehearsal_of from public.events e where e.id = p_event
$$;

revoke all on function app.rehearsal_start(uuid, text, boolean), app.rehearsal_end(uuid, uuid), app.rehearsal_of(uuid) from public, anon, authenticated;
grant execute on function app.rehearsal_start(uuid, text, boolean), app.rehearsal_end(uuid, uuid), app.rehearsal_of(uuid) to fafa_app;

-- 主視覺多一個「是不是彩排分身」：舞台、控台用它標示「彩排」。
create or replace function app.look_json(p_event uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'primary', e.primary_color,
    'trial', e.activated_at is null,
    'rehearsal', e.rehearsal_of is not null,
    'assets', coalesce((select jsonb_object_agg(a.kind, a.hash) from public.event_assets a where a.event_id = e.id), '{}'::jsonb))
  from public.events e where e.id = p_event
$$;

-- 離線資料包與切換離線（AC-OFF-01、AC-OFF-02）--------------------------------------
-- 主控的控台定期把這場活動現場需要的資料下載到那台電腦：名單、報到狀態、獎項與規則、得獎者、題庫（含正解）、主視覺。
-- 只有主控的那台裝置拿得到（名單是個資，副本越少越好）。每個主控世代第一次下載記一筆操作紀錄。
--
-- 切換離線：只有主控能切，要選離線期間抽獎用的報到資料——synced 是已同步的報到，all 是全部名單都算已到。
-- 活動上記著從什麼時候開始離線與資料來源；回到線上清掉。兩個動作都寫操作紀錄。
--
-- 回滾：drop function app.offline_pack(uuid, uuid, text), app.live_offline_set(uuid, uuid, text, integer, boolean, text, timestamptz), app.offline_state(uuid);
--   drop function app.offline_json(public.events); alter table public.events drop column offline_since, drop column offline_source;
-- （offline_since、offline_source 兩個欄位在本檔最前面和主控權的欄位一起加）

create function app.offline_pack(p_event uuid, p_user uuid, p_device text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_epoch integer := app.live_holder(p_event, p_user, p_device, true);
  v_org uuid;
  v_pack jsonb;
  v_date date;
begin
  select e.org_id, e.event_date into v_org, v_date from public.events e where e.id = p_event;
  -- 活動日過了就不再給名單：裝置上的那一份在活動日結束後 24 小時會自己清掉（用那台電腦的當地時間算），
  -- 這裡是伺服器這邊的最後一道（用世界協調時間算、多留一天，任何時區都不會比裝置早）。
  if v_date is not null and (now() at time zone 'utc') > (v_date + 3)::timestamp then raise exception 'fafa:pack_expired'; end if;
  select jsonb_build_object(
    'v', 1,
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
        'kind', p.kind, 'animation', p.animation, 'rules', p.rules, 'version', p.version,
        'image', (select i.hash from public.prize_images i where i.prize_id = p.id)) order by p.position, p.created_at, p.id)
      from public.prizes p where p.event_id = e.id), '[]'::jsonb),
    -- 已揭曉的有效得獎者。還沒揭曉的那一輪不給：揭曉前只有伺服器知道結果，主控的控台也不例外。
    -- pending：有一輪還沒揭曉（離線抽獎要先知道有這件事，T16）
    'won', coalesce((select jsonb_agg(jsonb_build_object('a', w.attendee_id, 'p', w.prize_id, 'd', w.draw_id))
      from app.valid_winners(e.id) w where exists (select 1 from public.draw_actions x where x.draw_id = w.draw_id)), '[]'::jsonb),
    'pending', app.pending_draw(e.id) is not null,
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

-- 切換離線（p_on = true）或回到線上（false）。只有主控；p_epoch 是控台手上的世代編號。
-- 已經是那個狀態就原樣回傳（重送不會多記一筆）。回傳現在的狀態。
-- p_since：控台在沒有網路時先自己切了離線，連上後補報當時的時間。只收過去 24 小時內的；更早或在未來的一律不收（fafa:bad_option），
-- 不會悄悄改成現在——很久以前留在某台電腦上的離線決定，不能在隔天連上線時把活動切成離線。操作紀錄會記下是補報的與補報的時間。
create function app.live_offline_set(p_event uuid, p_user uuid, p_device text, p_epoch integer, p_on boolean, p_source text, p_since timestamptz default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  e public.events;
begin
  select * into e from public.events where id = p_event for update;
  if e.status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  -- 沒帶裝置編號的憑證（只能看的控台）一律不是主控。注意 null 的比較：不能寫成 <>（結果是 null，if 不會進去）
  if p_device is null or e.control_device_hash is null or e.control_device_hash is distinct from app.device_hash(p_device) then
    raise exception 'fafa:not_holder';
  end if;
  if p_epoch is distinct from e.control_epoch then raise exception 'fafa:control_lost'; end if;
  if p_on is null then raise exception 'fafa:bad_option'; end if;
  if p_on and p_since is not null and (p_since > now() or p_since <= now() - interval '24 hours') then raise exception 'fafa:bad_option'; end if;
  if p_on then
    if p_source is null or p_source not in ('synced', 'all') then raise exception 'fafa:bad_option'; end if;
    if e.offline_since is null then
      update public.events set offline_source = p_source, offline_since = coalesce(p_since, now())
        where id = p_event returning * into e;
      insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
        values (v_org, p_event, p_user, 'offline.enter', jsonb_build_object('source', p_source, 'epoch', e.control_epoch,
          'since', e.offline_since, 'late', p_since is not null));
    elsif e.offline_source <> p_source then
      -- 離線中改資料來源：也記下來（這會放寬或收緊「已報到才抽得到」）
      update public.events set offline_source = p_source where id = p_event returning * into e;
      insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
        values (v_org, p_event, p_user, 'offline.source', jsonb_build_object('source', p_source, 'epoch', e.control_epoch));
    end if;
  elsif e.offline_since is not null then
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (v_org, p_event, p_user, 'offline.leave', jsonb_build_object('source', e.offline_source, 'since', e.offline_since, 'epoch', e.control_epoch));
    update public.events set offline_since = null, offline_source = null where id = p_event returning * into e;
  end if;
  return jsonb_build_object('offline', e.offline_since is not null, 'since', e.offline_since, 'source', e.offline_source, 'epoch', e.control_epoch);
end $$;

-- 房間物件讀：這場活動現在是不是離線進行（房間醒來、或狀態對不上時問）。
create function app.offline_state(p_event uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select app.offline_json(e) from public.events e where e.id = p_event
$$;

revoke all on function app.offline_pack(uuid, uuid, text), app.live_offline_set(uuid, uuid, text, integer, boolean, text, timestamptz), app.offline_state(uuid) from public, anon, authenticated;
grant execute on function app.offline_pack(uuid, uuid, text), app.live_offline_set(uuid, uuid, text, integer, boolean, text, timestamptz), app.offline_state(uuid) to fafa_app;
