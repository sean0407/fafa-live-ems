-- T10 中獎通知、領獎核銷、中獎清冊與抽獎稽核匯出（AC-DRW-09、10）
--
-- - 兌獎碼不存欄位：用活動金鑰對得獎紀錄的編號簽章算出來，只給得獎者自己的手機。
-- - 領獎：報到站掃兌獎 QR 或搜尋後標示。紀錄只增不改（prize_claims），按錯可以取消領取，取消也是一筆紀錄；
--   目前有沒有領，看這位得獎者最後一筆是領取還是取消。
-- - 已經領取的得獎者不能作廢（要先取消領取）；已經作廢的不能領取。
-- - 領取、作廢、抽獎都先拿同一把「活動的抽獎鎖」，不會交錯。
-- - 獎項多兩個清冊用的欄位：獎品類型、價值依據（扣繳申報用；沒有身分證欄位）。

alter table public.prizes add column prize_type text check (prize_type in ('cash', 'voucher', 'goods'));
alter table public.prizes add column value_basis text check (value_basis in ('invoice', 'receipt', 'cost'));

-- 領取與取消領取。id 由報到站產生：同一個編號重送不會變兩筆。
-- station_label 是當下的站別名稱快照（主辦在後台取的名字，例如「領獎台」）。
-- 不存工作人員替裝置取的名字：那可能是人名，只留在 stations（90 天後清掉）。
create table public.prize_claims (
  id uuid primary key,
  seq bigint generated always as identity unique,
  winner_id uuid not null references public.winners(id) on delete cascade,
  org_id uuid not null references public.orgs(id) on delete cascade,
  event_id uuid not null,
  kind text not null check (kind in ('claim', 'cancel')),
  method text not null check (method in ('qr', 'search')),
  source text not null default 'online' check (source in ('online', 'offline')),
  station_id uuid,
  station_label text,
  actor_user_id uuid,
  occurred_at timestamptz not null default clock_timestamp()
);
create index prize_claims_winner_idx on public.prize_claims(winner_id, seq);
create index prize_claims_event_idx on public.prize_claims(event_id);

insert into public.data_registry (table_name, has_personal_data, retention) values
  ('prize_claims', false, '長期保留（不含個資）');
alter table public.prize_claims enable row level security;
create trigger prize_claims_append_only before update or delete on public.prize_claims
  for each row execute function app.forbid_change();
revoke truncate on public.prize_claims from fafa_app;

-- 整輪取消的原因（稽核匯出要看得到）。舊資料沒有記錄。
alter table public.draw_actions add column reason text check (reason in ('mistake', 'rehearsal', 'host', 'other'));

-- 狀態 -------------------------------------------------------------------------
-- 這位得獎者目前有效的領取紀錄（最後一筆是領取才算；沒有就是整列 null）。
create function app.winner_claim(p_winner uuid) returns public.prize_claims
language sql stable security definer set search_path = public, pg_temp as $$
  select c.* from public.prize_claims c
  where c.winner_id = p_winner and c.kind = 'claim'
    and c.seq = (select max(x.seq) from public.prize_claims x where x.winner_id = p_winner)
$$;

-- 這筆得獎紀錄揭曉了沒（揭曉過的抽獎不能再整輪取消，所以揭曉了就是算數的一輪）。
create function app.draw_is_revealed(p_draw uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from public.draw_actions x where x.draw_id = p_draw and x.action = 'reveal')
$$;

-- 已經領取的不能作廢：要先在報到站取消領取。作廢和領取都拿著活動的抽獎鎖，這個檢查不會被插隊。
create function app.forbid_void_claimed() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.action = 'void' and (app.winner_claim(new.winner_id)).id is not null then
    raise exception 'fafa:winner_claimed';
  end if;
  return new;
end $$;
create trigger winner_actions_not_claimed before insert on public.winner_actions
  for each row execute function app.forbid_void_claimed();

-- 兌獎碼 -----------------------------------------------------------------------
create function app.redeem_sig(p_secret bytea, p_winner uuid) returns text
language sql immutable set search_path = public, extensions, pg_temp as $$
  select substr(translate(encode(hmac(convert_to('redeem:' || p_winner::text, 'UTF8'), p_secret, 'sha256'), 'base64'), '+/', '-_'), 1, 16)
$$;

-- 這位參加者在這場活動的得獎紀錄（給他自己的手機）。只有已經揭曉的；作廢的也列出來（標明已作廢，沒有兌獎碼）。
-- 兌獎碼只在還沒領取時給。呼叫的人（API）要先確認過這支手機就是這位參加者。
-- p_version：手機連線憑證簽發時的個人碼版本。個人碼重新產生（或這個人被刪掉）之後，舊憑證讀不到（回 null）。
-- 獎項名稱用抽出當下的快照。還沒領的排最前面：得獎紀錄再多，能領的一定看得到。
create function app.attendee_prizes(p_event uuid, p_attendee uuid, p_version integer) returns jsonb
language plpgsql stable security definer set search_path = public, extensions, pg_temp as $$
begin
  if not exists (select 1 from public.attendees a
                 where a.id = p_attendee and a.event_id = p_event and a.code_version = p_version) then
    return null;
  end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
             'id', t.id, 'prize', t.prize, 'state', t.state, 'claimedAt', t.claimed_at,
             'code', case when t.state = 'won' then 'P.' || t.id::text || '.' || app.redeem_sig(t.secret, t.id) end)
             order by (t.state = 'won') desc, t.seq, t.position), '[]'::jsonb)
    from (
      select x.* from (
        select w.id, coalesce(d.rules->'prize'->>'name', p.name) as prize, d.seq, w.position, s.secret,
               case when app.winner_voided(w.id) then 'void' when c.kind = 'claim' then 'claimed' else 'won' end as state,
               case when c.kind = 'claim' and not app.winner_voided(w.id) then c.occurred_at end as claimed_at
        from public.winners w
        join public.draws d on d.id = w.draw_id
        join public.prizes p on p.id = w.prize_id
        join public.event_secrets s on s.event_id = w.event_id
        left join lateral (select x.kind, x.occurred_at from public.prize_claims x where x.winner_id = w.id order by x.seq desc limit 1) c on true
        where w.event_id = p_event and w.attendee_id = p_attendee and app.draw_is_revealed(d.id)
      ) x
      order by (x.state = 'won') desc, x.seq desc, x.position
      limit 50
    ) t);
end $$;

-- 這位參加者目前的個人碼版本（簽進手機的連線憑證）。
create function app.attendee_code_version(p_attendee uuid) returns integer
language sql stable security definer set search_path = public, pg_temp as $$
  select a.code_version from public.attendees a where a.id = p_attendee
$$;

-- 這一輪抽獎要通知哪些人的手機（揭曉、作廢之後）。還沒揭曉的抽獎不回任何人。
create function app.draw_notice_targets(p_event uuid, p_draw uuid) returns uuid[]
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(array_agg(w.attendee_id), '{}'::uuid[])
  from public.winners w
  where w.event_id = p_event and w.draw_id = p_draw and app.draw_is_revealed(p_draw)
$$;

-- 報到站：領獎 -----------------------------------------------------------------
-- 報到站畫面上的一筆得獎紀錄。attendee、eventId 是給 API 通知當事人手機用的，不會送到報到站。
create function app.claim_json(w public.winners, p_result text, c public.prize_claims) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'result', p_result, 'winner', w.id, 'attendee', w.attendee_id, 'eventId', w.event_id,
    'prize', (select coalesce(d.rules->'prize'->>'name', p.name) from public.prizes p join public.draws d on d.id = w.draw_id where p.id = w.prize_id),
    'name', w.name, 'employeeNo', w.employee_no, 'department', w.department,
    'claim', c.id, 'at', c.occurred_at, 'station', c.station_label)
$$;

-- 領取的核心（內部用）。結果：
-- claimed（這次標示成功，或同一個編號重送）、duplicate（之前就領過，附時間與站別）、void（已經作廢，不能領）、
-- not_found（沒有這筆得獎紀錄，或還沒揭曉）、cancelled（這個編號的領取後來被取消了）。
-- 重送只認「有寫入紀錄的那一次」：結果是 duplicate 的請求沒有留下紀錄，重送時照當下的狀態重新判斷。
create function app.claim_record(s public.stations, p_winner uuid, p_id uuid, p_method text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  w public.winners;
  prev public.prize_claims;
  cur public.prize_claims;
  v_result text;
begin
  if p_id is null then raise exception 'fafa:bad_claim_id'; end if;
  perform app.station_require_open(s.event_id, 'share');
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || s.event_id::text, 0));
  select * into w from public.winners x where x.id = p_winner and x.event_id = s.event_id;
  if not found or not app.draw_is_revealed(w.draw_id) then return jsonb_build_object('result', 'not_found'); end if;
  select * into prev from public.prize_claims c where c.id = p_id;
  if found then
    if prev.winner_id <> p_winner or prev.kind <> 'claim' then raise exception 'fafa:bad_claim_id'; end if;
    cur := app.winner_claim(p_winner);
    v_result := case when cur.id = p_id then 'claimed' when cur.id is not null then 'duplicate' else 'cancelled' end;
  elsif app.winner_voided(p_winner) then
    v_result := 'void';
  else
    cur := app.winner_claim(p_winner);
    if cur.id is not null then
      v_result := 'duplicate';
    else
      insert into public.prize_claims (id, winner_id, org_id, event_id, kind, method, station_id, station_label)
        values (p_id, p_winner, w.org_id, s.event_id, 'claim', p_method, s.id, (select l.label from public.staff_links l where l.id = s.link_id))
        returning * into cur;
      v_result := 'claimed';
    end if;
  end if;
  return app.claim_json(w, v_result, cur);
end $$;

-- 掃得獎者手機上的兌獎 QR：簽章對了就直接標示已領取。
create function app.station_claim_code(p_token text, p_id uuid, p_winner uuid, p_sig text) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare s public.stations := app.station_auth(p_token);
begin
  if p_winner is null or not exists (
    select 1 from public.winners w join public.event_secrets k on k.event_id = w.event_id
    where w.id = p_winner and w.event_id = s.event_id
      and digest(coalesce(p_sig, ''), 'sha256') = digest(app.redeem_sig(k.secret, w.id), 'sha256')) then
    -- 還沒開放、已經結束要先回報
    perform app.station_require_open(s.event_id, 'none');
    return jsonb_build_object('result', 'not_found');
  end if;
  return app.claim_record(s, p_winner, p_id, 'qr');
end $$;

-- 從清單標示已領取。
create function app.station_claim(p_token text, p_id uuid, p_winner uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare s public.stations := app.station_auth(p_token);
begin
  return app.claim_record(s, p_winner, p_id, 'search');
end $$;

-- 取消領取（按錯時）：寫入一筆取消，原本的領取紀錄留著。
-- p_claim：工作人員畫面上看到的那一筆領取。這段時間別台已經取消、又重新領了的話（現在是另一筆領取），
-- 不能把新的那一筆取消掉：回 claim_changed，請他重新整理後再決定。
create function app.station_claim_cancel(p_token text, p_id uuid, p_winner uuid, p_claim uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  s public.stations := app.station_auth(p_token);
  w public.winners;
  prev public.prize_claims;
  cur public.prize_claims;
begin
  if p_id is null then raise exception 'fafa:bad_claim_id'; end if;
  perform app.station_require_open(s.event_id, 'share');
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || s.event_id::text, 0));
  select * into w from public.winners x where x.id = p_winner and x.event_id = s.event_id;
  if not found or not app.draw_is_revealed(w.draw_id) then raise exception 'fafa:winner_not_found'; end if;
  select * into prev from public.prize_claims c where c.id = p_id;
  cur := app.winner_claim(p_winner);
  if prev.id is not null then
    if prev.winner_id <> p_winner or prev.kind <> 'cancel' then raise exception 'fafa:bad_claim_id'; end if;
    -- 重送的取消：不再寫入。後來又領了的話，照實回報現在是已領取
    if cur.id is not null then return app.claim_json(w, 'duplicate', cur); end if;
  else
    if cur.id is null then raise exception 'fafa:not_claimed'; end if;
    if p_claim is null or cur.id <> p_claim then raise exception 'fafa:claim_changed'; end if;
    insert into public.prize_claims (id, winner_id, org_id, event_id, kind, method, station_id, station_label)
      values (p_id, p_winner, w.org_id, s.event_id, 'cancel', 'search', s.id, (select l.label from public.staff_links l where l.id = s.link_id));
  end if;
  return app.claim_json(w, 'unclaimed', null);
end $$;

-- 找得獎紀錄：掃這個人的個人 QR（p_short、p_sig），或搜尋姓名、員工編號、部門（p_q）。
-- 只有已經揭曉的；一筆得獎一列，最多 20 列，還沒領的排前面。姓名、獎項名稱是抽出當下的快照。
create function app.station_prize_rows(p_token text, p_q text, p_short integer, p_sig text) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  s public.stations := app.station_auth(p_token);
  v_key text := app.norm_key(left(coalesce(p_q, ''), 50));
  v_like text;
  v_attendee uuid;
  v jsonb;
begin
  perform app.station_require_open(s.event_id, 'none');
  if p_short is not null then
    select a.id into v_attendee
      from public.attendees a join public.event_secrets k on k.event_id = a.event_id
      where a.event_id = s.event_id and a.short_id = p_short
        and digest(coalesce(p_sig, ''), 'sha256') = digest(app.personal_sig(k.secret, a.short_id, a.code_version), 'sha256');
    if v_attendee is null then return jsonb_build_object('result', 'not_found', 'rows', '[]'::jsonb, 'more', false); end if;
  elsif v_key = '' then
    return jsonb_build_object('result', 'ok', 'rows', '[]'::jsonb, 'more', false);
  end if;
  v_like := '%' || replace(replace(replace(v_key, '\', '\\'), '%', '\%'), '_', '\_') || '%';
  with hit as (
    select jsonb_build_object(
             'winner', w.id, 'prize', coalesce(d.rules->'prize'->>'name', p.name), 'name', w.name, 'employeeNo', w.employee_no, 'department', w.department,
             'state', case when app.winner_voided(w.id) then 'void' when c.kind = 'claim' then 'claimed' else 'won' end,
             'at', case when c.kind = 'claim' then c.occurred_at end,
             'claim', case when c.kind = 'claim' then c.id end,
             'station', case when c.kind = 'claim' then c.station_label end) as j,
           row_number() over (order by (app.norm_key(w.employee_no) = v_key) desc, (app.norm_key(w.name) = v_key) desc,
                                       (c.kind is distinct from 'claim' and not app.winner_voided(w.id)) desc, d.seq, w.position) as rn
    from public.winners w
    join public.draws d on d.id = w.draw_id
    join public.prizes p on p.id = w.prize_id
    left join lateral (select x.id, x.kind, x.occurred_at, x.station_label from public.prize_claims x where x.winner_id = w.id order by x.seq desc limit 1) c on true
    where w.event_id = s.event_id and app.draw_is_revealed(d.id)
      and case when v_attendee is not null then w.attendee_id = v_attendee
               else app.norm_key(w.name) like v_like or app.norm_key(w.employee_no) like v_like or app.norm_key(w.department) like v_like end
    order by rn
    limit 21
  )
  select jsonb_build_object('result', 'ok',
                            'rows', coalesce(jsonb_agg(hit.j order by hit.rn) filter (where hit.rn <= 20), '[]'::jsonb),
                            'more', count(*) > 20)
  into v from hit;
  return v;
end $$;

-- 後台：獎項 ---------------------------------------------------------------------
-- 清冊用的兩個欄位（選填）：獎品類型、價值依據。和 prize_save 在同一個交易裡呼叫。
-- 清冊直接讀這兩欄，所以每次改動都留一筆紀錄（改前、改後）。
create function app.prize_set_record(p_event uuid, p_prize uuid, p_type text, p_basis text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.lock_open_event(p_event);
  v_old public.prizes;
begin
  if (p_type is not null and p_type not in ('cash', 'voucher', 'goods'))
     or (p_basis is not null and p_basis not in ('invoice', 'receipt', 'cost')) then
    raise exception 'fafa:bad_prize';
  end if;
  select * into v_old from public.prizes p
    where p.id = p_prize and p.event_id = p_event and p.org_id = v_org and p.kind in ('normal', 'bonus') for update;
  if not found then raise exception 'fafa:prize_not_found'; end if;
  if v_old.prize_type is not distinct from p_type and v_old.value_basis is not distinct from p_basis then return; end if;
  update public.prizes p set prize_type = p_type, value_basis = p_basis where p.id = p_prize;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'prize.record',
            jsonb_build_object('prize', p_prize, 'from', jsonb_build_object('type', v_old.prize_type, 'basis', v_old.value_basis),
                               'to', jsonb_build_object('type', p_type, 'basis', p_basis)));
end $$;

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
        'type', p.prize_type, 'basis', p.value_basis,
        'kind', p.kind, 'animation', p.animation, 'rules', p.rules, 'version', p.version,
        'image', (select i.hash from public.prize_images i where i.prize_id = p.id),
        'drawn', (select count(*) from app.valid_winners(p_event) v where v.prize_id = p.id),
        'rounds', (select count(*) from public.draws d where d.prize_id = p.id),
        -- 有抽獎還沒揭曉時不算符合人數：人數的變化會讓人猜出誰已經被抽中
        'eligible', case when v_pending then null else (select count(*) from app.prize_pool(p_event, p.rules, p.id)) end
      ) order by p.position, p.created_at, p.id)
      from public.prizes p where p.event_id = p_event and p.kind in ('normal', 'bonus')), '[]'::jsonb));
end $$;

-- 後台：中獎清冊 -----------------------------------------------------------------
-- 已經揭曉的每一筆得獎（含已作廢的，標明狀態）。姓名、獎項名稱、價值、提供者是抽出當下的快照
-- （當時沒填價值或提供者的，用後台後來補填的）；獎品類型與價值依據讀獎項目前的設定（改動有稽核紀錄）。
create function app.winner_roster(p_event uuid)
returns table (winner_id uuid, draw_seq bigint, round integer, draw_kind text, prize_kind text, prize_name text, prize_type text,
               value integer, value_basis text, provider text, name text, employee_no text, department text, category text,
               state text, void_reason text, claimed_at timestamptz, claim_station text, source text, revealed_at timestamptz)
language sql stable security definer set search_path = public, pg_temp as $$
  select w.id, d.seq, d.round, d.kind, p.kind, coalesce(d.rules->'prize'->>'name', p.name), p.prize_type,
         coalesce((d.rules->'prize'->>'value')::integer, p.value), p.value_basis, coalesce(d.rules->'prize'->>'provider', p.provider),
         w.name, w.employee_no, w.department, w.category,
         case when v.id is not null then 'void' when c.kind = 'claim' then 'claimed' else 'won' end,
         v.reason,
         case when v.id is null and c.kind = 'claim' then c.occurred_at end,
         case when v.id is null and c.kind = 'claim' then c.station_label end,
         d.source, r.at
  from public.winners w
  join public.events e on e.id = w.event_id
  join public.draws d on d.id = w.draw_id
  join public.draw_actions r on r.draw_id = d.id and r.action = 'reveal'
  join public.prizes p on p.id = w.prize_id
  left join public.winner_actions v on v.winner_id = w.id and v.action = 'void'
  left join lateral (select x.kind, x.occurred_at, x.station_label from public.prize_claims x where x.winner_id = w.id order by x.seq desc limit 1) c on true
  where w.event_id = p_event and e.org_id = app.authorized_org()
  order by d.seq, w.position
$$;

-- 後台：抽獎稽核紀錄 -------------------------------------------------------------
-- 每一次抽獎（含重抽、指定頒獎）、揭曉、整輪取消、每一筆作廢、領取與取消領取，照時間排。
-- 還沒揭曉的抽獎只有「抽獎」那一列（人數、獎池指紋、規則），沒有任何得獎者。
create function app.draw_audit(p_event uuid)
returns table (at timestamptz, record text, draw_seq bigint, prize_name text, round integer, draw_kind text, prize_kind text,
               drawn integer, pool_size integer, pool_hash text, rules jsonb, rng text,
               name text, employee_no text, reason text, return_to_pool boolean, redraw_for jsonb,
               actor_user_id uuid, actor_email text, station text, source text)
language sql stable security definer set search_path = public, pg_temp as $$
  with ev as (select e.id, e.org_id from public.events e where e.id = p_event and e.org_id = app.authorized_org()),
  rows as (
    select d.started_at as at, 1 as ord, 'draw'::text as record, d.id as draw_id, d.count as drawn, d.pool_size, d.pool_hash, d.rules, d.rng,
           null::text as name, null::text as employee_no, null::text as reason, null::boolean as return_to_pool,
           -- 重抽：這一輪補的是哪幾位被作廢的人的缺額、各自的作廢原因（作廢一定在揭曉之後，名字本來就公開了）
           case when d.kind = 'redraw' then (
             select coalesce(jsonb_agg(jsonb_build_object('name', w.name, 'employeeNo', w.employee_no, 'reason', v.reason) order by f.ord), '[]'::jsonb)
             from jsonb_array_elements_text(d.rules->'redrawFor') with ordinality f(id, ord)
             join public.winners w on w.id = f.id::uuid
             join public.winner_actions v on v.winner_id = w.id and v.action = 'void') end as redraw_for,
           d.actor_user_id, null::text as station, d.source
      from public.draws d join ev on ev.id = d.event_id
    union all
    select x.at, 2, x.action, x.draw_id, null, null, null, null, null, null, null, x.reason, null, null, x.actor_user_id, null, null
      from public.draw_actions x join ev on ev.id = x.event_id
    union all
    select v.at, 3, 'void', w.draw_id, null, null, null, null, null, w.name, w.employee_no, v.reason, v.return_to_pool, null, v.actor_user_id, null, null
      from public.winner_actions v join ev on ev.id = v.event_id join public.winners w on w.id = v.winner_id
      where v.action = 'void'
    union all
    select c.occurred_at, 4, case c.kind when 'claim' then 'claim' else 'unclaim' end, w.draw_id, null, null, null, null, null,
           w.name, w.employee_no, null, null, null, c.actor_user_id, c.station_label, c.source
      from public.prize_claims c join ev on ev.id = c.event_id join public.winners w on w.id = c.winner_id
  )
  select r.at, r.record, d.seq, coalesce(d.rules->'prize'->>'name', p.name), d.round, d.kind, p.kind, r.drawn, r.pool_size, r.pool_hash, r.rules, r.rng,
         r.name, r.employee_no, r.reason, r.return_to_pool, r.redraw_for, r.actor_user_id, au.email::text, r.station, coalesce(r.source, d.source)
  from rows r
  join public.draws d on d.id = r.draw_id
  join public.prizes p on p.id = d.prize_id
  join ev on true
  left join public.org_members m on m.org_id = ev.org_id and m.user_id = r.actor_user_id
  left join auth.users au on au.id = m.user_id
  order by r.at, d.seq, r.ord
$$;

-- 整輪取消要選原因（稽核匯出看得到）。其餘和上一版相同。
drop function app.draw_cancel(uuid, uuid, uuid, integer);
create function app.draw_cancel(p_event uuid, p_user uuid, p_draw uuid, p_epoch integer, p_reason text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  v_epoch integer;
  v_draw public.draws;
  v_action text;
  v_prize public.prizes;
  v jsonb;
  v_redraw boolean;
  v_repeat boolean;
begin
  select e.control_epoch into v_epoch from public.events e where e.id = p_event for share;
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_event::text, 0));
  select * into v_draw from public.draws d where d.id = p_draw and d.event_id = p_event;
  if not found then raise exception 'fafa:draw_not_found'; end if;
  select x.action into v_action from public.draw_actions x where x.draw_id = p_draw;
  if v_action = 'reveal' then raise exception 'fafa:draw_revealed'; end if;
  -- repeat：這一輪之前就取消了，這次是重送
  v_repeat := v_action is not null;
  if v_action is null then
    if p_epoch is null or v_epoch <> p_epoch then raise exception 'fafa:control_lost'; end if;
    if p_reason is null or p_reason not in ('mistake', 'rehearsal', 'host', 'other') then raise exception 'fafa:bad_option'; end if;
    insert into public.draw_actions (draw_id, org_id, event_id, action, actor_user_id, control_epoch, reason)
      values (p_draw, v_org, p_event, 'cancel', p_user, v_epoch, p_reason);
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (v_org, p_event, p_user, 'draw.cancel', jsonb_build_object('draw', p_draw, 'prize', v_draw.prize_id, 'round', v_draw.round, 'count', v_draw.count, 'reason', p_reason));
  end if;
  select * into v_prize from public.prizes p where p.id = v_draw.prize_id;
  -- 另外有別的抽獎還沒揭曉時不算符合人數（理由同 prize_list）
  -- stale：這是很久以前那次取消的重送，之後已經有別的抽獎了；呼叫端不該再動舞台
  v := app.prize_view(v_prize, app.pending_draw(p_event) is null);
  v_redraw := v_draw.kind = 'redraw' and (v->>'vacant')::integer > 0;
  if v_redraw then v := v || jsonb_build_object('next', v->'nextRedraw'); end if;
  return v
    || jsonb_build_object('base', v_draw.seq, 'draw', p_draw, 'redraw', v_redraw, 'repeat', v_repeat,
                          'stale', app.pending_draw(p_event) is not null or app.last_draw_seq(p_event) > v_draw.seq);
end $$;
revoke all on function app.draw_cancel(uuid, uuid, uuid, integer, text) from public, anon, authenticated;
grant execute on function app.draw_cancel(uuid, uuid, uuid, integer, text) to fafa_app;

-- 匯出動作也要留紀錄
create or replace function app.audit_write(p_action text, p_event uuid, p_detail jsonb) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.authorized_org();
begin
  if v_org is null then raise exception 'fafa:not_member'; end if;
  if p_action not in ('event.create', 'event.update', 'audit.export', 'roster.export_links', 'checkin.export',
                      'winners.export', 'draw_audit.export') then
    raise exception 'fafa:bad_action';
  end if;
  if p_event is not null and not exists (select 1 from public.events e where e.id = p_event and e.org_id = v_org) then
    raise exception 'fafa:event_not_found';
  end if;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), p_action, coalesce(p_detail, '{}'::jsonb));
end $$;

-- 權限 -----------------------------------------------------------------------
revoke all on function
  app.winner_claim(uuid), app.draw_is_revealed(uuid), app.forbid_void_claimed(), app.redeem_sig(bytea, uuid),
  app.attendee_prizes(uuid, uuid, integer), app.attendee_code_version(uuid), app.draw_notice_targets(uuid, uuid),
  app.claim_json(public.winners, text, public.prize_claims), app.claim_record(public.stations, uuid, uuid, text),
  app.station_claim_code(text, uuid, uuid, text), app.station_claim(text, uuid, uuid), app.station_claim_cancel(text, uuid, uuid, uuid),
  app.station_prize_rows(text, text, integer, text), app.prize_set_record(uuid, uuid, text, text),
  app.winner_roster(uuid), app.draw_audit(uuid)
  from public, anon, authenticated;
grant execute on function
  app.attendee_prizes(uuid, uuid, integer), app.attendee_code_version(uuid), app.draw_notice_targets(uuid, uuid),
  app.station_claim_code(text, uuid, uuid, text), app.station_claim(text, uuid, uuid), app.station_claim_cancel(text, uuid, uuid, uuid),
  app.station_prize_rows(text, text, integer, text), app.prize_set_record(uuid, uuid, text, text),
  app.winner_roster(uuid), app.draw_audit(uuid)
  to fafa_app;
