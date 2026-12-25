-- 對帳收尾：得獎者移除後又補回就自動結案、被接手的那一輪只列一次、補報離線時容許時鐘快幾秒；
-- 已報到名單只查這一場的紀錄（活動多的時候不必掃全部）。

CREATE OR REPLACE FUNCTION app.reconcile_scan(p_event uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_org uuid;
  -- 這次重掃開始的時間（呼叫端已經拿到抽獎鎖）。不能用 now()：那是交易開始的時間，可能比前一次重掃還早
  v_from timestamptz := clock_timestamp();
begin
  select e.org_id into v_org from public.events e where e.id = p_event;
  if not found then return; end if;
  -- 沒有任何離線抽獎、離線現場新增：不用掃
  if not exists (select 1 from public.draws d where d.event_id = p_event and d.source = 'offline')
     and not exists (select 1 from public.checkin_events c where c.event_id = p_event and c.method = 'walk_in' and c.source = 'offline') then
    return;
  end if;

  -- 這場活動每一位得獎者（抽獎沒取消的；還沒揭曉的也算，名額與資格已經佔了）
  create temp table if not exists pg_temp.fafa_valid (winner_id uuid, draw_id uuid, prize_id uuid, attendee_id uuid, employee_no text,
    offline boolean, started_at timestamptz, pos integer, rules jsonb, quantity integer, kind text, revealed boolean, voided boolean, returned boolean)
    on commit drop;
  truncate pg_temp.fafa_valid;
  insert into pg_temp.fafa_valid
    select w.id, w.draw_id, w.prize_id, w.attendee_id, app.norm_employee_no(w.employee_no), d.source = 'offline', d.started_at, w.position, d.rules, p.quantity,
           d.kind, app.draw_is_revealed(w.draw_id), v.id is not null, coalesce(v.return_to_pool, false)
    from public.winners w
    join public.draws d on d.id = w.draw_id
    join public.prizes p on p.id = w.prize_id
    left join public.winner_actions v on v.winner_id = w.id and v.action = 'void'
    where w.event_id = p_event and not app.draw_cancelled(w.draw_id);

  -- 1. 得獎者已經不在名單上（移除後又補回同一個員工編號與姓名的不算：獎已經接回那一筆，和 attendee_prizes 同一套比對）
  perform app.reconcile_add(v_org, p_event, 'removed_winner', v.winner_id::text, v.winner_id, v.draw_id, v.attendee_id, null, null, null, null)
    from pg_temp.fafa_valid v
    where v.offline and v.revealed and not v.voided and not exists (select 1 from public.attendees a where a.id = v.attendee_id and a.event_id = p_event)
      and not exists (select 1 from public.attendees a join public.winners w on w.id = v.winner_id
                      where a.event_id = p_event and v.employee_no is not null and app.norm_employee_no(a.employee_no) = v.employee_no and app.norm_key(a.name) = app.norm_key(w.name));

  -- 2. 不可重複中獎的獎項，同一個人之前已經佔過中獎資格（和獎池的規則一樣：指定頒獎不算；作廢時放回獎池的不算）。
  --    兩筆都揭曉了才列（沒揭曉的那一輪抽到誰，不能從這裡看出來）；兩筆裡至少一筆是離線的才比；照比較晚那一筆的獎項規則判斷，列比較晚的那一筆（線上的也列）。
  perform app.reconcile_add(v_org, p_event, 'double_win', v.winner_id::text, v.winner_id, v.draw_id, v.attendee_id, null, null, null,
      jsonb_build_object('other', (select o.winner_id from pg_temp.fafa_valid o
        where o.winner_id <> v.winner_id and o.revealed and o.kind <> 'assigned' and not (o.voided and o.returned)
          and (o.attendee_id = v.attendee_id or (v.employee_no is not null and o.employee_no = v.employee_no))
          and (o.started_at, o.pos, o.winner_id) < (v.started_at, v.pos, v.winner_id)
        order by o.started_at, o.pos limit 1)))
    from pg_temp.fafa_valid v
    where v.revealed and not v.voided and v.kind <> 'assigned' and coalesce((v.rules->'rules'->>'excludeWinners')::boolean, false)
      and exists (select 1 from pg_temp.fafa_valid o
        where o.winner_id <> v.winner_id and o.revealed and o.kind <> 'assigned' and not (o.voided and o.returned)
          and (o.attendee_id = v.attendee_id or (v.employee_no is not null and o.employee_no = v.employee_no))
          and (o.started_at, o.pos, o.winner_id) < (v.started_at, v.pos, v.winner_id)
          and (v.offline or o.offline));

  -- 3. 名額超出：超出幾位，就列幾位離線抽出的（離線裡最晚的先列；線上抽出的不列）
  perform app.reconcile_add(v_org, p_event, 'over_quota', r.winner_id::text, r.winner_id, r.draw_id, r.attendee_id, null, null, null,
      jsonb_build_object('quantity', r.quantity, 'valid', r.total))
    from (
      select v.*, row_number() over (partition by v.prize_id, v.offline order by v.started_at desc, v.pos desc, v.winner_id desc) as rn,
             count(*) over (partition by v.prize_id) as total
      from pg_temp.fafa_valid v where not v.voided
    ) r
    where r.offline and r.revealed and r.rn <= r.total - r.quantity;

  -- 7. 離線抽獎和伺服器的資料對不起來。
  --    整輪的：入帳時記下的（規則、姓名、獎項已被刪）、那段時間伺服器沒有離線紀錄（時鐘可能不準，前後放寬 30 分鐘）
  perform app.reconcile_add(v_org, p_event, 'offline_check', q.id::text, null, q.id, null, null, q.device, null, jsonb_build_object('reasons', to_jsonb(q.reasons)))
    from (
      select d.id, d.device,
             coalesce((select array_agg(x) from jsonb_array_elements_text(d.rules->'check') x), '{}')
             -- 已經列了「被接手之後才上傳」的不再列：被接手的主控本來就沒辦法補報切換離線
             || case when not exists (select 1 from public.reconcile_items s where s.event_id = p_event and s.kind = 'stale_epoch' and s.draw_id = d.id) and not exists (
                  select 1 from public.audit_log l where l.event_id = p_event and l.action = 'offline.enter'
                    and coalesce((l.detail->>'since')::timestamptz, l.created_at) - interval '30 minutes' <= d.started_at
                    and coalesce((select min(o.created_at) from public.audit_log o where o.event_id = p_event and o.action = 'offline.leave' and o.id > l.id), 'infinity') + interval '30 minutes' >= d.started_at)
                then array['no_offline'] else '{}'::text[] end as reasons
      from public.draws d where d.event_id = p_event and d.source = 'offline' and app.draw_is_revealed(d.id)
        and exists (select 1 from pg_temp.fafa_valid v where v.draw_id = d.id and not v.voided)) q
    where cardinality(q.reasons) > 0;
  --    一位的：照那一輪的規則，名單上的資格不能抽；或抽的時候報到已經被取消。
  --    從來沒有報到紀錄的不列：報到站可能比控台晚回線
  perform app.reconcile_add(v_org, p_event, 'offline_check', r.winner_id::text, r.winner_id, r.draw_id, r.attendee_id, null, null, null, jsonb_build_object('reasons', to_jsonb(r.reasons)))
   from (select v.winner_id, v.draw_id, v.attendee_id,
      case when coalesce((v.rules->'rules'->>'requireCheckedIn')::boolean, false) and v.rules->>'attendance' is distinct from 'all'
             and (select c.kind from public.checkin_events c where c.event_id = p_event and c.attendee_id = v.attendee_id and c.occurred_at <= v.started_at
                  order by c.occurred_at desc, c.seq desc limit 1) = 'cancel' then array['uncheckedin'] else '{}'::text[] end
      || case when not (
      (not coalesce((v.rules->'rules'->>'requireEligible')::boolean, true) or a.lottery_eligible)
      and (jsonb_array_length(v.rules->'rules'->'categories') = 0 or v.rules->'rules'->'categories' ? a.category)
      and (jsonb_array_length(v.rules->'rules'->'departments') = 0 or v.rules->'rules'->'departments' ? coalesce(a.department, ''))
      and (jsonb_array_length(v.rules->'rules'->'tags') = 0
           or exists (select 1 from jsonb_array_elements_text(v.rules->'rules'->'tags') t where t = any(a.tags)))
      and (v.rules->'rules'->>'hiredOnOrBefore' is null
           or (a.hire_date is not null and a.hire_date <= (v.rules->'rules'->>'hiredOnOrBefore')::date))) then array['ineligible'] else '{}'::text[] end as reasons
    from pg_temp.fafa_valid v join public.attendees a on a.id = v.attendee_id and a.event_id = p_event
    where v.offline and v.revealed and not v.voided) r
   where cardinality(r.reasons) > 0;

  -- 這次重掃已經看不到的狀況（多出來的已經作廢、離線紀錄補到了）：自動結案
  update public.reconcile_items i set status = 'cleared'
    where i.event_id = p_event and i.status = 'open' and i.kind in ('removed_winner', 'double_win', 'over_quota', 'offline_check') and i.seen_at < v_from;

  -- 6. 可能重複的現場新增：姓名（去掉頭尾空白、不分大小寫）與類別相同，其中一位是報到站離線時現場新增的（另一位可以是名單上原本就有的）。
  --    先後照現場新增那一刻的時間（離線新增的人是補傳時才建立名單資料，不能看建立時間）；列的時候 other 是比較晚、作廢時要取消報到的那位，
  --    而且一定是離線現場新增的。
  perform app.reconcile_add(v_org, p_event, 'walkin_dup', t1.id::text || ':' || t2.id::text, null, null, t1.id, t2.id, null, null, null)
    from (select a.id, a.name, a.category, coalesce((select min(c.occurred_at) from public.checkin_events c
                                 where c.event_id = p_event and c.attendee_id = a.id and c.method = 'walk_in'), a.created_at) as t
          from public.attendees a where a.event_id = p_event) t1
    join (select a.id, a.name, a.category, min(c.occurred_at) as t
          from public.attendees a join public.checkin_events c on c.event_id = p_event and c.attendee_id = a.id and c.method = 'walk_in' and c.source = 'offline'
          where a.event_id = p_event group by a.id) t2
      on t2.id <> t1.id and lower(btrim(t2.name)) = lower(btrim(t1.name)) and t2.category is not distinct from t1.category
      and (t1.t, t1.id) < (t2.t, t2.id);
end $function$;

CREATE OR REPLACE FUNCTION app.live_offline_set(p_event uuid, p_user uuid, p_device text, p_epoch integer, p_on boolean, p_source text, p_since timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
  -- 這台電腦的時鐘可能快幾秒：五分鐘內當作現在。差更多的由 API 先換算
  if p_on and p_since is not null and (p_since > now() + interval '5 minutes' or p_since <= now() - interval '24 hours') then raise exception 'fafa:bad_option'; end if;
  if p_on then
    if p_source is null or p_source not in ('synced', 'all') then raise exception 'fafa:bad_option'; end if;
    if e.offline_since is null then
      update public.events set offline_source = p_source, offline_since = least(coalesce(p_since, now()), now())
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
end $function$;

CREATE OR REPLACE FUNCTION app.event_checkins(p_event uuid)
 RETURNS SETOF checkin_events
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  select distinct on (c.attendee_id) c.* from public.checkin_events c
  where c.event_id = p_event and c.kind = 'checkin'
    and not exists (select 1 from public.checkin_events x
                    where x.event_id = p_event and x.attendee_id = c.attendee_id and x.kind = 'cancel'
                      and (x.occurred_at, x.seq) > (c.occurred_at, c.seq))
  order by c.attendee_id, c.occurred_at, c.seq
$function$;
