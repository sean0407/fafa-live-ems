-- 離線紀錄入帳與對帳的補強。
--
-- * 對帳多一種 offline_check（離線抽獎和伺服器的資料對不起來）：核對資格、規則、姓名、有沒有離線紀錄；照樣入帳，由主辦決定。
-- * 對帳項目的狀況已經排除時自動結案（cleared），缺的紀錄補到了也算；作廢之前先重算一次，已經沒有這個狀況就不作廢人。
-- * 作廢要帶畫面上看到的內容代碼（sight）：看完之後又補傳了別的，就請主辦重新確認。舊版畫面沒帶，會取消整輪時一樣要重新整理。
-- * 作廢對帳時，還沒揭曉的那一輪整輪取消。
-- * 離線時取消「線上開始、還沒揭曉」的那一輪，回線後照樣取消（紀錄完整、主控沒換過才算）。
-- * 離線進行時不能刪獎項；獎項已經被刪而離線那台抽過的，用當時的快照補回來再入帳。
-- * 重掃對帳和存獎項用同一個上鎖順序。
-- * 名單重新匯入後，手機與報到站用員工編號接回原本的得獎紀錄。
--
-- 上線順序：先套用這個 migration，再部署 API（舊版 API 可以照常運作）。
--
-- 回滾：先回滾前端與 API 就好——舊版 API 可以用這個版本的資料庫，不必退資料庫。
-- 一定要退資料庫時，先 create table public.reconcile_items_backup as select * from public.reconcile_items（開 RLS、不給 fafa_app 權限），
-- 之後重新上線時把狀態照編號寫回來（不然自動結案的會變成「主辦決定保留」），再照下面做：
--   1. app.control_apply 換回 20261229000027 的版本；control_ingest、reconcile_add、reconcile_scan、reconcile_targets、reconcile_decide 換回 20261220000018 的版本；
--      app.reconcile_rescan、reconcile_list、draw_cancel、prize_delete、attendee_prizes、station_prize_rows 換回各自前一次的版本（git log -S 函式名稱 -- supabase/migrations）。
--   2. update public.reconcile_items set status = 'kept' where status = 'cleared' or (kind = 'offline_check' and status = 'open');
--      kind = 'offline_check' 的列先匯出留存再刪除，兩個檢查條件換回原本的清單，再 alter table public.reconcile_items drop column seen_at。
--   3. drop function app.draw_view(uuid, uuid)、app.reconcile_sight(public.reconcile_items)、app.reconcile_decide(uuid, uuid, boolean, text)，建回三個參數的 reconcile_decide。

alter table public.reconcile_items drop constraint reconcile_items_kind_check;
alter table public.reconcile_items add constraint reconcile_items_kind_check
  check (kind in ('removed_winner', 'double_win', 'over_quota', 'stale_epoch', 'chain_gap', 'walkin_dup', 'offline_check'));
alter table public.reconcile_items drop constraint reconcile_items_status_check;
alter table public.reconcile_items add constraint reconcile_items_status_check check (status in ('open', 'kept', 'voided', 'cleared'));
-- 最近一次重掃還看得到這個狀況的時間
alter table public.reconcile_items add column seen_at timestamptz not null default clock_timestamp();

CREATE OR REPLACE FUNCTION app.reconcile_add(p_org uuid, p_event uuid, p_kind text, p_key text, p_winner uuid, p_draw uuid, p_attendee uuid, p_other uuid, p_device text, p_seq integer, p_detail jsonb)
 RETURNS void
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  insert into public.reconcile_items (org_id, event_id, kind, key, winner_id, draw_id, attendee_id, other_attendee_id, device, seq, detail)
    values (p_org, p_event, p_kind, p_key, p_winner, p_draw, p_attendee, p_other, p_device, p_seq, coalesce(p_detail, '{}'::jsonb))
    -- 重掃算得出來的四種：狀況還在就更新內容，自動結案過又出現就重新打開；主辦決定過的不動
    on conflict (event_id, kind, key) do update set detail = excluded.detail, seen_at = clock_timestamp(), status = 'open'
      where reconcile_items.kind in ('removed_winner', 'double_win', 'over_quota', 'offline_check') and reconcile_items.status in ('open', 'cleared')
$function$;

CREATE OR REPLACE FUNCTION app.control_apply(p_org uuid, p_event uuid, p_user uuid, p_device text, p_kind text, p_epoch integer, p_at timestamp with time zone, d jsonb, p_trusted boolean)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_prize public.prizes;
  v_draw public.draws;
  v_action text;
  v_winner public.winners;
  v_claim public.prize_claims;
  v_round integer;
  v_name text;
  v_provider text;
  w jsonb;
  i integer := 0;
  v_check text[] := '{}';
begin
  if p_kind = 'draw' then
    -- 同一筆已經入帳過（同活動、同一台離線抽的）就略過；編號在別的地方用過是假的或撞號，不收
    if exists (select 1 from public.draws x where x.id = (d->>'draw')::uuid) then
      if exists (select 1 from public.draws x where x.id = (d->>'draw')::uuid and x.event_id = p_event and x.source = 'offline' and x.device = p_device) then return; end if;
      raise exception 'id_conflict';
    end if;
    select * into v_prize from public.prizes p where p.id = (d->>'prize')::uuid and p.event_id = p_event;
    if not found then
      -- 離線期間獎項在後台被刪了（要有這場刪除它的紀錄才算）：用離線那台當時的快照補回來，得獎者才不會不見
      if not app.rules_ok(d->'rules') or not exists (
        select 1 from public.audit_log l where l.event_id = p_event and l.action = 'prize.delete' and l.detail->>'prize' = d->>'prize') then raise exception 'no_prize'; end if;
      insert into public.prizes (id, org_id, event_id, name, quantity, per_draw, provider, kind, animation, rules, position)
        values ((d->>'prize')::uuid, p_org, p_event, d->'snap'->>'name', (d->'snap'->>'quantity')::integer, (d->'snap'->>'perDraw')::integer,
                nullif(d->'snap'->>'provider', ''), case when d->'snap'->>'kind' = 'bonus' then 'bonus' else 'normal' end, d->'snap'->>'animation', d->'rules',
                (select coalesce(max(p.position), 0) + 1 from public.prizes p where p.event_id = p_event))
        returning * into v_prize;
      v_check := v_check || 'prize_deleted'::text;
    end if;
    if jsonb_typeof(d->'winners') is distinct from 'array' or jsonb_array_length(d->'winners') <> (d->>'count')::integer
       or (d->>'count')::integer not between 1 and 300 then raise exception 'bad_draw'; end if;
    if exists (select 1 from public.draws x where x.event_id = p_event and x.request_id = (d->>'request')::uuid) then raise exception 'request_used'; end if;
    -- 和伺服器的資料核對（對不起來照樣入帳，重掃時列進對帳）：用的規則、得獎者的姓名與員工編號
    if d->'rules' is distinct from v_prize.rules then v_check := v_check || 'rules'::text; end if;
    if exists (select 1 from jsonb_array_elements(d->'winners') x join public.attendees a on a.id = (x->>'a')::uuid and a.event_id = p_event
               where x->>'n' is distinct from a.name or coalesce(x->>'e', '') <> coalesce(a.employee_no, '')) then v_check := v_check || 'name'::text; end if;
    -- 輪次：當時記的那一輪如果線上已經用掉了，排到後面（名額有沒有超出另外對帳）
    v_round := (d->>'round')::integer;
    if v_round is null or v_round < 1 or exists (select 1 from public.draws x where x.prize_id = v_prize.id and x.round = v_round) then
      select coalesce(max(x.round), 0) + 1 into v_round from public.draws x where x.prize_id = v_prize.id;
    end if;
    insert into public.draws (id, org_id, event_id, prize_id, round, request_id, count, pool_size, pool_hash, rules, rng, source, device,
                              actor_user_id, control_epoch, started_at, kind)
      values ((d->>'draw')::uuid, p_org, p_event, v_prize.id, v_round, (d->>'request')::uuid, (d->>'count')::integer,
              greatest((d->>'pool')::integer, (d->>'count')::integer), d->>'poolHash',
              -- 和線上抽獎同一個格式：當時的獎項快照、規則；重抽記下補的是哪幾位被作廢的人（照作廢的先後，前面補過的不算）
              jsonb_build_object('prize', jsonb_build_object('name', coalesce(d->'snap'->>'name', v_prize.name), 'quantity', v_prize.quantity,
                                   'perDraw', v_prize.per_draw, 'kind', v_prize.kind, 'provider', v_prize.provider, 'value', v_prize.value,
                                   'animation', coalesce(d->'snap'->>'animation', v_prize.animation), 'version', v_prize.version,
                                   'image', (select i.hash from public.prize_images i where i.prize_id = v_prize.id)),
                                 -- 規則只收格式正確的，不然用獎項現在的
                                 'rules', case when app.rules_ok(d->'rules') then d->'rules' else v_prize.rules end)
                -- 離線期間抽獎用的報到資料：all＝全部名單都算已到（放寬了「已報到才抽得到」），synced＝已同步的報到
                || case when d->>'source' in ('all', 'synced') then jsonb_build_object('attendance', d->>'source') else '{}'::jsonb end
                || case when cardinality(v_check) > 0 then jsonb_build_object('check', to_jsonb(v_check)) else '{}'::jsonb end
                || case when (d->>'redraw')::boolean then jsonb_build_object('redrawFor', (
                     select coalesce(jsonb_agg(q.winner_id order by q.id), '[]'::jsonb) from (
                       select v.winner_id, v.id from public.winner_actions v join public.winners w on w.id = v.winner_id
                       where w.prize_id = v_prize.id and v.action = 'void' and not app.draw_cancelled(w.draw_id)
                       order by v.id
                       offset (select coalesce(sum(x.count), 0) from public.draws x where x.prize_id = v_prize.id and x.kind = 'redraw' and not app.draw_cancelled(x.id))
                       limit (d->>'count')::integer) q)) else '{}'::jsonb end,
              left(coalesce(d->>'rng', 'crypto.getRandomValues'), 60), 'offline', p_device, p_user, p_epoch, p_at,
              case when (d->>'redraw')::boolean then 'redraw' else 'draw' end);
    for w in select * from jsonb_array_elements(d->'winners') loop
      i := i + 1;
      insert into public.winners (id, draw_id, org_id, event_id, prize_id, attendee_id, position, name, employee_no, department, category, created_at)
        values ((w->>'id')::uuid, (d->>'draw')::uuid, p_org, p_event, v_prize.id, (w->>'a')::uuid, i,
                left(w->>'n', 100), left(w->>'e', 60), nullif(left(w->>'d', 60), ''),
                (select a.category from public.attendees a where a.id = (w->>'a')::uuid and a.event_id = p_event), p_at);
    end loop;

  elsif p_kind in ('reveal', 'cancel') then
    select * into v_draw from public.draws x where x.id = (d->>'draw')::uuid and x.event_id = p_event;
    if not found then raise exception 'no_draw'; end if;
    -- 離線只能揭曉、取消這台自己離線抽的（線上抽的、別台抽的不動）。
    -- 例外：斷線前線上開始、還沒揭曉的那一輪，主控離線時可以整輪取消；紀錄完整、主控沒換過才照做
    if (v_draw.source <> 'offline' or v_draw.device is distinct from p_device)
       and not (p_kind = 'cancel' and p_trusted and v_draw.source = 'online' and coalesce((d->>'remote')::boolean, false)) then raise exception 'not_own'; end if;
    select a.action into v_action from public.draw_actions a where a.draw_id = v_draw.id;
    if found then
      if v_action = p_kind then return; end if;
      raise exception 'draw_settled';
    end if;
    insert into public.draw_actions (draw_id, org_id, event_id, action, actor_user_id, control_epoch, at, reason)
      values (v_draw.id, p_org, p_event, p_kind, p_user, p_epoch, p_at,
              case when p_kind = 'cancel' then case when d->>'reason' in ('mistake', 'rehearsal', 'host', 'other') then d->>'reason' else 'other' end end);

  elsif p_kind = 'void' then
    select * into v_winner from public.winners x where x.id = (d->>'winner')::uuid and x.event_id = p_event;
    if not found then raise exception 'no_winner'; end if;
    if not app.draw_is_revealed(v_winner.draw_id) then raise exception 'not_revealed'; end if;
    if not p_trusted and not app.control_own_winner(v_winner.id, p_device) then raise exception 'stale'; end if;
    if app.winner_voided(v_winner.id) then return; end if;
    if d->>'reason' not in ('absent', 'declined', 'ineligible', 'mistake') then raise exception 'bad_reason'; end if;
    insert into public.winner_actions (winner_id, org_id, event_id, action, reason, return_to_pool, actor_user_id, control_epoch, at)
      values (v_winner.id, p_org, p_event, 'void', d->>'reason', coalesce((d->>'returnToPool')::boolean, false), p_user, p_epoch, p_at);

  elsif p_kind = 'bonus' then
    if exists (select 1 from public.prizes p where p.id = (d->>'prize')::uuid) then
      if exists (select 1 from public.prizes p where p.id = (d->>'prize')::uuid and p.event_id = p_event and p.kind = 'bonus') then return; end if;
      raise exception 'id_conflict';
    end if;
    v_name := btrim(coalesce(d->>'name', ''));
    v_provider := nullif(btrim(coalesce(d->>'provider', '')), '');
    if exists (select 1 from public.prizes p where p.event_id = p_event and p.request_id = (d->>'request')::uuid) then raise exception 'request_used'; end if;
    insert into public.prizes (id, org_id, event_id, name, quantity, per_draw, provider, kind, animation, rules, position, request_id, request_body, created_at)
      values ((d->>'prize')::uuid, p_org, p_event, v_name, (d->>'quantity')::integer, least((d->>'quantity')::integer, 300), v_provider, 'bonus', 'slot',
              jsonb_build_object('requireEligible', true, 'categories', '[]'::jsonb, 'departments', '[]'::jsonb, 'tags', '[]'::jsonb,
                                 'hiredOnOrBefore', null, 'requireCheckedIn', true, 'excludeWinners', not coalesce((d->>'repeat')::boolean, false)),
              (select coalesce(max(p.position), 0) + 1 from public.prizes p where p.event_id = p_event), (d->>'request')::uuid,
              jsonb_build_object('name', v_name, 'quantity', (d->>'quantity')::integer, 'provider', v_provider, 'repeat', coalesce((d->>'repeat')::boolean, false)),
              p_at);

  elsif p_kind = 'claim' then
    if exists (select 1 from public.prize_claims c where c.id = (d->>'claim')::uuid) then
      if exists (select 1 from public.prize_claims c where c.id = (d->>'claim')::uuid and c.event_id = p_event and c.winner_id = (d->>'winner')::uuid) then return; end if;
      raise exception 'id_conflict';
    end if;
    select * into v_winner from public.winners x where x.id = (d->>'winner')::uuid and x.event_id = p_event;
    if not found then raise exception 'no_winner'; end if;
    if not p_trusted and not app.control_own_winner(v_winner.id, p_device) then raise exception 'stale'; end if;
    if app.winner_voided(v_winner.id) then raise exception 'winner_void'; end if;
    v_claim := app.winner_claim(v_winner.id);
    if v_claim.id is not null then raise exception 'already_claimed'; end if;
    insert into public.prize_claims (id, winner_id, org_id, event_id, kind, method, source, actor_user_id, occurred_at)
      values ((d->>'claim')::uuid, v_winner.id, p_org, p_event, 'claim', 'search', 'offline', p_user, p_at);

  elsif p_kind = 'unclaim' then
    if coalesce(d->>'claim', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then raise exception 'bad_claim'; end if;
    if exists (select 1 from public.prize_claims c where c.id = (d->>'id')::uuid) then
      if exists (select 1 from public.prize_claims c where c.id = (d->>'id')::uuid and c.event_id = p_event and c.winner_id = (d->>'winner')::uuid) then return; end if;
      raise exception 'id_conflict';
    end if;
    select * into v_winner from public.winners x where x.id = (d->>'winner')::uuid and x.event_id = p_event;
    if not found then raise exception 'no_winner'; end if;
    if not p_trusted and not app.control_own_winner(v_winner.id, p_device) then raise exception 'stale'; end if;
    v_claim := app.winner_claim(v_winner.id);
    -- 要取消的就是當時那一筆領取（之後又有別的領取就不動）
    if v_claim.id is distinct from (d->>'claim')::uuid then raise exception 'claim_changed'; end if;
    insert into public.prize_claims (id, winner_id, org_id, event_id, kind, method, source, actor_user_id, occurred_at)
      values ((d->>'id')::uuid, v_winner.id, p_org, p_event, 'cancel', 'search', 'offline', p_user, p_at);

  elsif p_kind = 'team_start' then
    if exists (select 1 from public.quiz_games g where g.id = (d->>'game')::uuid) then
      if exists (select 1 from public.quiz_games g where g.id = (d->>'game')::uuid and g.event_id = p_event and g.source = 'offline') then return; end if;
      raise exception 'id_conflict';
    end if;
    -- 離線的場次入帳時就是結束的（線上同時只能有一場進行中）；分數由 API 照每一步重算後寫入
    insert into public.quiz_games (id, org_id, event_id, quiz_id, quiz_name, mode, questions, request_id, status, actor_user_id,
                                   control_epoch, started_at, ended_at, teams, source)
      values ((d->>'game')::uuid, p_org, p_event,
              (select z.id from public.quizzes z where z.id = (d->>'quiz')::uuid and z.event_id = p_event),
              left(coalesce(nullif(d->>'name', ''), '離線問答'), 200), 'stage', d->'questions', (d->>'game')::uuid, 'ended', p_user,
              p_epoch, p_at, p_at, d->'teams', 'offline');

  elsif p_kind = 'team' then
    if not exists (select 1 from public.quiz_games g where g.id = (d->>'game')::uuid and g.event_id = p_event and g.source = 'offline') then
      raise exception 'no_game';
    end if;
  end if;
end $function$;

CREATE OR REPLACE FUNCTION app.control_ingest(p_event uuid, p_user uuid, p_device text, p_records jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_org uuid := app.live_org(p_event, p_user);
  v_status text;
  v_epoch integer;
  r jsonb;
  d jsonb;
  have public.control_records;
  v_prev text;
  v_linked boolean;
  v_trusted boolean;
  v_result text;
  v_reason text;
  v_at timestamptz;
  v_created timestamptz;
  v_draws uuid[] := '{}';
  v_touched uuid[] := '{}';
  v_who uuid[] := '{}';
  v_new integer := 0;
  v_total integer;
  v_fresh integer;
begin
  if p_device is null or p_device !~ '^c-[0-9a-f]{40}$' or jsonb_typeof(p_records) is distinct from 'array'
     or jsonb_array_length(p_records) > 500 then raise exception 'fafa:bad_sync'; end if;
  select e.status, e.control_epoch, e.created_at into v_status, v_epoch, v_created from public.events e where e.id = p_event for share;
  if v_status = 'readonly' then raise exception 'fafa:event_closed'; end if;
  -- 只有在這場活動當過主控（下載過離線資料）的控台才能上傳
  if not exists (select 1 from public.control_holders h where h.event_id = p_event and h.device = p_device) then raise exception 'fafa:not_holder'; end if;
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_event::text, 0));
  -- 上限算的是這一台真的新增的筆數（重傳已經收過的不算）
  select count(*) into v_total from public.control_records c where c.event_id = p_event and c.device = p_device;
  select count(*) into v_fresh from jsonb_array_elements(p_records) x
    where not exists (select 1 from public.control_records c where c.event_id = p_event and c.device = p_device and c.seq = (x->>'seq')::integer);
  if v_total + v_fresh > 50000 then raise exception 'fafa:sync_limit'; end if;

  for r in select * from jsonb_array_elements(p_records) loop
    d := r->'data';
    select * into have from public.control_records c where c.event_id = p_event and c.device = p_device and c.seq = (r->>'seq')::integer;
    if found then
      if have.hash <> r->>'hash' then
        -- 同一個序號、內容不同：不寫，列進對帳（同一個序號只列一次）
        perform app.reconcile_add(v_org, p_event, 'chain_gap', p_device || ':' || (r->>'seq') || ':different', null, null, null, null,
          p_device, (r->>'seq')::integer, jsonb_build_object('reason', 'different'));
        continue;
      elsif have.result = 'held' and coalesce((r->>'hashOk')::boolean, false) then
        -- 上次收到的內容壞了（對不上雜湊），這次是完整的：換成這一份重新入帳
        delete from public.control_records c where c.event_id = p_event and c.device = p_device and c.seq = have.seq;
      else
        -- 已經收過：手機通知照樣再補一次（上次可能沒送出去）
        if have.result = 'ok' then
          if have.kind in ('draw', 'reveal') then v_draws := v_draws || (have.data->>'draw')::uuid; end if;
          if have.kind in ('void', 'claim', 'unclaim') then
            v_who := v_who || (select w.attendee_id from public.winners w where w.id = (have.data->>'winner')::uuid and w.event_id = p_event);
          end if;
        end if;
        continue;
      end if;
    end if;
    select c.hash into v_prev from public.control_records c where c.event_id = p_event and c.device = p_device and c.seq = (r->>'seq')::integer - 1;
    v_linked := coalesce((r->>'hashOk')::boolean, false)
      and r->>'prev' = case when (r->>'seq')::integer = 1 then repeat('0', 64) else coalesce(v_prev, '') end;
    -- 受信任：接得上、這台前面每一筆都收到了也都接得上、入帳了，而且世代就是現在的主控世代
    v_trusted := v_linked and (r->>'epoch')::integer = v_epoch
      and not exists (select 1 from public.control_records c where c.event_id = p_event and c.device = p_device and c.seq < (r->>'seq')::integer
                        and (not c.linked or c.result <> 'ok'))
      and (select count(*) from public.control_records c where c.event_id = p_event and c.device = p_device and c.seq < (r->>'seq')::integer)
          = (r->>'seq')::integer - 1;
    -- 時間：裝置的時鐘可能不準，收在「活動建立之後、現在之前」
    v_at := least(greatest((r->>'at')::timestamptz, v_created), now());
    v_result := 'ok';
    if not coalesce((r->>'hashOk')::boolean, false) then
      v_result := 'held';
    elsif not exists (select 1 from public.control_holders h where h.event_id = p_event and h.device = p_device and h.epoch = (r->>'epoch')::integer) then
      -- 這台在這個世代沒有當過主控：不入帳
      v_result := 'skipped:epoch';
    else
      begin
        perform app.control_apply(v_org, p_event, p_user, p_device, r->>'kind', (r->>'epoch')::integer, v_at, d, v_trusted);
      exception when raise_exception or data_exception or integrity_constraint_violation then
        -- 只記固定的原因代碼（資料庫原本的錯誤訊息可能帶著輸入的內容）
        v_result := 'skipped:' || case when sqlerrm ~ '^[a-z_:]{1,40}$' then sqlerrm else 'error' end;
      end;
    end if;
    insert into public.control_records (event_id, org_id, device, seq, id, kind, epoch, at, since, prev, hash, hash_ok, linked, data, result, uploaded_by)
      values (p_event, v_org, p_device, (r->>'seq')::integer, (r->>'id')::uuid, r->>'kind', (r->>'epoch')::integer, v_at, (r->>'since')::integer,
              r->>'prev', r->>'hash', coalesce((r->>'hashOk')::boolean, false), v_linked,
              -- 姓名、員編、部門不留在這裡（已經寫進 winners）；內容對不上雜湊的整筆不留
              case when v_result = 'held' then '{}'::jsonb
                   when r->>'kind' = 'draw' and jsonb_typeof(d->'winners') = 'array'
                   then jsonb_set(d, '{winners}', (select coalesce(jsonb_agg(x - 'n' - 'e' - 'd'), '[]'::jsonb) from jsonb_array_elements(d->'winners') x))
                   else d end,
              v_result, p_user);
    v_new := v_new + 1;
    -- 先前缺的這一筆補到了：下一筆（之前收下時接不上）現在接得上了，列過的「少了一筆」自動結案。
    -- 這一筆之前收到的內容壞了、現在是完整的，也一樣
    if coalesce((r->>'hashOk')::boolean, false) then
      update public.control_records c set linked = true
        where c.event_id = p_event and c.device = p_device and c.seq = (r->>'seq')::integer + 1 and c.prev = r->>'hash' and c.hash_ok and not c.linked;
      update public.reconcile_items i set status = 'cleared'
        where i.event_id = p_event and i.kind = 'chain_gap' and i.device = p_device and i.status = 'open'
          and i.detail->>'reason' in ('gap', 'hash') and exists (select 1 from public.control_records c
                where c.event_id = p_event and c.device = p_device and c.seq = i.seq and c.hash_ok and c.linked and c.result = 'ok');
    end if;

    -- 5. 紀錄不連續：接不上前一筆、內容對不上雜湊、或這一筆沒辦法入帳
    if not v_linked or v_result <> 'ok' then
      v_reason := case when v_result = 'held' then 'hash' when v_result = 'skipped:stale' then 'stale' when v_result = 'skipped:epoch' then 'epoch'
                       when v_result <> 'ok' then 'apply' else 'gap' end;
      perform app.reconcile_add(v_org, p_event, 'chain_gap', p_device || ':' || (r->>'seq'), null,
        case when r->>'kind' in ('draw', 'reveal', 'cancel') and v_result = 'ok' then (d->>'draw')::uuid end, null, null,
        p_device, (r->>'seq')::integer, jsonb_build_object('reason', v_reason, 'kind', r->>'kind'));
    end if;
    if v_result = 'ok' then
      -- 4. 主控被接手之後才上傳的離線抽獎（世代編號比較舊）
      if r->>'kind' = 'draw' and (r->>'epoch')::integer < v_epoch then
        perform app.reconcile_add(v_org, p_event, 'stale_epoch', d->>'draw', null, (d->>'draw')::uuid, null, null, p_device, (r->>'seq')::integer,
          jsonb_build_object('epoch', (r->>'epoch')::integer, 'now', v_epoch));
      end if;
      if r->>'kind' in ('draw', 'reveal') then v_draws := v_draws || (d->>'draw')::uuid; end if;
      -- 舞台可能正停在這一輪（取消、作廢之後要跟著換）
      if r->>'kind' = 'cancel' then v_touched := v_touched || (d->>'draw')::uuid; end if;
      if r->>'kind' = 'void' then v_touched := v_touched || (select w.draw_id from public.winners w where w.id = (d->>'winner')::uuid and w.event_id = p_event); end if;
      if r->>'kind' in ('void', 'claim', 'unclaim') then
        v_who := v_who || (select w.attendee_id from public.winners w where w.id = (d->>'winner')::uuid and w.event_id = p_event);
      end if;
    end if;
  end loop;

  if v_new > 0 then
    perform app.reconcile_scan(p_event);
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (v_org, p_event, p_user, 'offline.upload', jsonb_build_object('device', p_device, 'records', v_new));
  end if;
  return app.control_sync_state(p_event, p_user, p_device) || jsonb_build_object(
    'added', v_new,
    'draws', (select coalesce(jsonb_agg(distinct x), '[]'::jsonb) from unnest(v_touched) t(x) where x is not null),
    -- 這台離線開過的問答場次：每次都重算（上次重算可能沒做完）
    'games', (select coalesce(jsonb_agg(distinct (c.data->>'game')::uuid), '[]'::jsonb) from public.control_records c
              where c.event_id = p_event and c.device = p_device and c.kind = 'team_start' and c.result = 'ok'),
    'who', (select coalesce(jsonb_agg(distinct x), '[]'::jsonb) from (
              select unnest(v_who) as x
              union select w.attendee_id from public.winners w where w.draw_id = any(v_draws) and w.event_id = p_event and app.draw_is_revealed(w.draw_id)) t
            where x is not null));
end $function$;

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

  -- 1. 得獎者已經不在名單上
  perform app.reconcile_add(v_org, p_event, 'removed_winner', v.winner_id::text, v.winner_id, v.draw_id, v.attendee_id, null, null, null, null)
    from pg_temp.fafa_valid v
    where v.offline and v.revealed and not v.voided and not exists (select 1 from public.attendees a where a.id = v.attendee_id and a.event_id = p_event);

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
             || case when not exists (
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

CREATE OR REPLACE FUNCTION app.reconcile_targets(it reconcile_items)
 RETURNS uuid[]
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  select case
    when it.kind in ('removed_winner', 'double_win', 'over_quota') then array[it.winner_id]
    when it.kind = 'offline_check' and it.winner_id is not null then array[it.winner_id]
    when it.kind in ('stale_epoch', 'offline_check') then (select coalesce(array_agg(w.id order by w.position), '{}') from public.winners w where w.draw_id = it.draw_id and w.event_id = it.event_id)
    -- 那一台從這一筆起（含這一筆）離線抽出的
    when it.kind = 'chain_gap' and it.device is not null and it.seq is not null then (
      select coalesce(array_agg(w.id order by c.seq, w.position), '{}')
      from public.control_records c
      join public.draws d on d.id = (c.data->>'draw')::uuid and d.event_id = it.event_id and d.source = 'offline' and d.device = it.device
      join public.winners w on w.draw_id = d.id
      where c.event_id = it.event_id and c.device = it.device and c.seq >= it.seq and c.kind = 'draw' and c.result = 'ok')
    else '{}'::uuid[] end
$function$;

CREATE OR REPLACE FUNCTION app.reconcile_rescan(p_event uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
  -- 上鎖的順序和其他動作一樣：先活動、再抽獎鎖（不然會和存獎項、刪獎項互相等）
  perform 1 from public.events e where e.id = p_event for share;
  -- 和入帳、抽獎同一把鎖：兩次重掃不會同時跑
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_event::text, 0));
  perform app.reconcile_scan(p_event);
  return app.reconcile_open(p_event);
end $function$;

-- 作廢這一筆會動到哪些：畫面上的說明、得獎者、揭曉了沒、作廢了沒、領了沒（重複的現場新增：那一位最近一次報到）。主辦按下去時和畫面上看到的不一樣，就要重新確認
create function app.reconcile_sight(it public.reconcile_items) returns text
language sql stable security definer set search_path to 'public', 'pg_temp' as $$
  select md5(it.kind || it.detail::text
    || coalesce((select c.id::text from public.checkin_events c where it.kind = 'walkin_dup' and c.event_id = it.event_id and c.attendee_id = it.other_attendee_id
                 order by c.occurred_at desc, c.seq desc limit 1), '')
    || coalesce(string_agg(w.id::text || app.draw_is_revealed(w.draw_id) || app.draw_cancelled(w.draw_id) || app.winner_voided(w.id)
                                 || ((app.winner_claim(w.id)).id is not null), ',' order by w.id), ''))
  from unnest(app.reconcile_targets(it)) t(x) join public.winners w on w.id = t.x
$$;
revoke all on function app.reconcile_sight(public.reconcile_items) from public;

drop function app.reconcile_decide(uuid, uuid, boolean);
CREATE FUNCTION app.reconcile_decide(p_event uuid, p_item uuid, p_keep boolean, p_sight text default null)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_org uuid := app.authorized_org();
  v_user uuid := app.current_user_id();
  v_epoch integer;
  v_status text;
  it public.reconcile_items;
  v_ids uuid[] := '{}';
  v_who uuid[] := '{}';
  v_done integer := 0;
  v_draws uuid[] := '{}';
  x uuid;
begin
  if v_org is null or p_keep is null then raise exception 'fafa:bad_option'; end if;
  select e.control_epoch, e.status into v_epoch, v_status from public.events e where e.id = p_event and e.org_id = v_org for share;
  if not found then raise exception 'fafa:event_not_found'; end if;
  if v_status = 'readonly' then raise exception 'fafa:event_closed'; end if;
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_event::text, 0));
  select * into it from public.reconcile_items i where i.id = p_item and i.event_id = p_event for update;
  if not found then raise exception 'fafa:reconcile_not_found'; end if;
  if it.status <> 'open' then
    if (it.status = 'kept') = p_keep then return jsonb_build_object('status', it.status, 'who', '[]'::jsonb); end if;
    raise exception 'fafa:reconcile_decided';
  end if;

  if not p_keep then
    -- 作廢之前先重算一次：別的處理已經排除這個狀況就自動結案，不再作廢人
    if it.kind in ('removed_winner', 'double_win', 'over_quota', 'offline_check') then
      perform app.reconcile_scan(p_event);
      select * into it from public.reconcile_items i where i.id = p_item;
      if it.status = 'cleared' then
        return jsonb_build_object('status', 'cleared', 'who', '[]'::jsonb, 'draws', '[]'::jsonb, 'checkin', false);
      end if;
    end if;
    v_ids := app.reconcile_targets(it);
    -- 和主辦確認時看到的不一樣（又補傳了別的、剛揭曉、剛領獎）：請他重新看過。
    -- 舊版的畫面沒帶 sight：會取消還沒揭曉的那一輪、或範圍會隨補傳變大的（紀錄不連續）都擋，更新畫面後再作廢
    if p_sight is distinct from app.reconcile_sight(it) and (p_sight is not null or it.kind = 'chain_gap'
        or exists (select 1 from public.winners w where w.id = any(v_ids) and not exists (select 1 from public.draw_actions a where a.draw_id = w.draw_id))) then
      raise exception 'fafa:reconcile_changed';
    end if;
    if it.kind = 'walkin_dup' then
      if exists (select 1 from app.event_checkins(p_event) c where c.attendee_id = it.other_attendee_id) then
        insert into public.checkin_events (id, org_id, event_id, attendee_id, kind, method, source, actor_user_id, occurred_at)
          values (gen_random_uuid(), v_org, p_event, it.other_attendee_id, 'cancel', 'search', 'online', v_user, now());
        v_who := array[it.other_attendee_id];
      end if;
    end if;
    -- 還沒揭曉的那幾輪整輪取消（不然之後揭曉，得獎又算數）
    with gone as (
      insert into public.draw_actions (draw_id, org_id, event_id, action, actor_user_id, control_epoch, reason)
        select distinct w.draw_id, v_org, p_event, 'cancel', v_user, v_epoch, 'other' from public.winners w
        where w.id = any(v_ids) and not exists (select 1 from public.draw_actions a where a.draw_id = w.draw_id)
        returning draw_id)
    select coalesce(array_agg(g.draw_id), '{}') into v_draws from gone g;
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      select v_org, p_event, v_user, 'draw.cancel', jsonb_build_object('draw', d.id, 'prize', d.prize_id, 'round', d.round, 'count', d.count, 'reason', 'other')
      from public.draws d where d.id = any(v_draws);
    foreach x in array v_ids loop
      if exists (select 1 from public.winners w where w.id = x and app.draw_is_revealed(w.draw_id)) and not app.winner_voided(x) then
        if (app.winner_claim(x)).id is not null then raise exception 'fafa:winner_claimed'; end if;
        insert into public.winner_actions (winner_id, org_id, event_id, action, reason, return_to_pool, actor_user_id, control_epoch)
          values (x, v_org, p_event, 'void', case when it.kind = 'removed_winner' or it.detail->'reasons' ? 'ineligible' then 'ineligible' else 'mistake' end, false, v_user, v_epoch);
        v_done := v_done + 1;
        v_who := v_who || (select w.attendee_id from public.winners w where w.id = x);
        v_draws := v_draws || (select w.draw_id from public.winners w where w.id = x);
      end if;
    end loop;
  end if;

  update public.reconcile_items i set status = case when p_keep then 'kept' else 'voided' end, decided_by = v_user, decided_at = now() where i.id = p_item;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, v_user, 'reconcile.decide', jsonb_build_object('item', p_item, 'kind', it.kind, 'keep', p_keep, 'voided', v_done,
                                   'checkinCancelled', coalesce(array_length(v_who, 1), 0) > 0 and it.kind = 'walkin_dup'));
  return jsonb_build_object('status', case when p_keep then 'kept' else 'voided' end, 'who', to_jsonb(v_who),
    -- 舞台可能正停在這幾輪：呼叫端要跟著更新
    'draws', (select coalesce(jsonb_agg(distinct t.d), '[]'::jsonb) from unnest(v_draws) t(d)),
    'checkin', it.kind = 'walkin_dup' and not p_keep);
end $function$;

revoke all on function app.reconcile_decide(uuid, uuid, boolean, text) from public;
grant execute on function app.reconcile_decide(uuid, uuid, boolean, text) to fafa_app;

CREATE OR REPLACE FUNCTION app.reconcile_list(p_event uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare v_org uuid := app.authorized_org();
begin
  if v_org is null or not exists (select 1 from public.events e where e.id = p_event and e.org_id = v_org) then raise exception 'fafa:event_not_found'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object(
      'id', i.id, 'kind', i.kind, 'status', i.status, 'at', i.created_at, 'decidedAt', i.decided_at, 'detail', i.detail, 'seq', i.seq,
      'winner', (select jsonb_build_object('name', w.name, 'employeeNo', w.employee_no, 'department', w.department,
                    'prize', (select p.name from public.prizes p where p.id = w.prize_id),
                    'voided', app.winner_voided(w.id), 'claimed', (app.winner_claim(w.id)).id is not null)
                 from public.winners w where w.id = i.winner_id),
      'draw', (select jsonb_build_object('prize', (select p.name from public.prizes p where p.id = d.prize_id), 'round', d.round, 'count', d.count,
                    'at', d.started_at, 'cancelled', app.draw_cancelled(d.id),
                    'valid', (select count(*) from public.winners w where w.draw_id = d.id and not app.winner_voided(w.id)))
               from public.draws d where d.id = i.draw_id),
      -- 作廢時真的會作廢幾位（已揭曉、還沒作廢的）、其中幾位已經領獎（有人已領獎就不能作廢，要先取消領取）
      'affected', (select count(*) from unnest(app.reconcile_targets(i)) t(x) join public.winners w on w.id = t.x
                   where app.draw_is_revealed(w.draw_id) and not app.winner_voided(w.id)),
      -- 其中還沒揭曉的有幾輪（作廢時整輪取消）
      'pending', (select count(distinct w.draw_id) from unnest(app.reconcile_targets(i)) t(x) join public.winners w on w.id = t.x
                  where not exists (select 1 from public.draw_actions a where a.draw_id = w.draw_id)),
      'claimed', (select count(*) from unnest(app.reconcile_targets(i)) t(x) join public.winners w on w.id = t.x
                  where app.draw_is_revealed(w.draw_id) and not app.winner_voided(w.id) and (app.winner_claim(w.id)).id is not null),
      'device', i.device, 'sight', app.reconcile_sight(i),
      'cancels', case when i.kind = 'walkin_dup' then i.other_attendee_id end,
      'people', (select coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name, 'category', a.category, 'table', a.table_label,
                    'here', exists (select 1 from app.event_checkins(p_event) c where c.attendee_id = a.id)) order by a.id = i.other_attendee_id, a.id), '[]'::jsonb)
                 from public.attendees a where i.kind = 'walkin_dup' and a.id in (i.attendee_id, i.other_attendee_id))
    ) order by (i.status = 'open') desc, i.created_at, i.id), '[]'::jsonb)
    from public.reconcile_items i where i.event_id = p_event);
end $function$;

CREATE OR REPLACE FUNCTION app.draw_cancel(p_event uuid, p_user uuid, p_draw uuid, p_epoch integer, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
                          -- 這次真的取消了就不算舊的：離線補傳的抽獎序號比較大，但舞台還停在這一輪
                          'stale', v_repeat and (app.pending_draw(p_event) is not null or app.last_draw_seq(p_event) > v_draw.seq));
end $function$;

CREATE OR REPLACE FUNCTION app.prize_delete(p_event uuid, p_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare v_org uuid := app.lock_open_event(p_event);
begin
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_event::text, 0));
  -- 先確認是這場活動的獎項，再看有沒有抽過：別場活動的獎項一律當成不存在
  if not exists (select 1 from public.prizes p where p.id = p_id and p.event_id = p_event) then raise exception 'fafa:prize_not_found'; end if;
  -- 離線進行時，那台可能正在抽這個獎項
  if exists (select 1 from public.events e where e.id = p_event and e.offline_since is not null) then raise exception 'fafa:prize_offline'; end if;
  if exists (select 1 from public.draws d where d.prize_id = p_id and d.event_id = p_event) then raise exception 'fafa:prize_in_use'; end if;
  delete from public.prizes p where p.id = p_id and p.event_id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'prize.delete', jsonb_build_object('prize', p_id));
end $function$;

CREATE OR REPLACE FUNCTION app.attendee_prizes(p_event uuid, p_attendee uuid, p_version integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
declare v_no text; v_name text;
begin
  if not exists (select 1 from public.attendees a
                 where a.id = p_attendee and a.event_id = p_event and a.code_version = p_version) then
    return null;
  end if;
  select app.norm_employee_no(a.employee_no), app.norm_key(a.name) into v_no, v_name from public.attendees a where a.id = p_attendee;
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
        where w.event_id = p_event and (w.attendee_id = p_attendee
          -- 名單重新匯入過：原本那一筆已經不在，用員工編號接回來。姓名也要一樣：編號可能換了人用，不同人由報到站查姓名處理
          or (v_no is not null and app.norm_employee_no(w.employee_no) = v_no and app.norm_key(w.name) = v_name and not exists (select 1 from public.attendees x where x.id = w.attendee_id))) and app.draw_is_revealed(d.id)
      ) x
      order by (x.state = 'won') desc, x.seq desc, x.position
      limit 50
    ) t);
end $function$;

CREATE OR REPLACE FUNCTION app.station_prize_rows(p_token text, p_q text, p_short integer, p_sig text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
declare
  s public.stations := app.station_auth(p_token);
  v_key text := app.norm_key(left(coalesce(p_q, ''), 50));
  v_like text;
  v_attendee uuid;
  v_no text;
  v_name text;
  v jsonb;
begin
  perform app.station_require_open(s.event_id, 'none');
  if p_short is not null then
    select a.id, app.norm_employee_no(a.employee_no), app.norm_key(a.name) into v_attendee, v_no, v_name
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
      and case when v_attendee is not null then (w.attendee_id = v_attendee
          -- 名單重新匯入過：原本那一筆已經不在，用員工編號接回來。姓名也要一樣：編號可能換了人用，不同人由報到站查姓名處理
          or (v_no is not null and app.norm_employee_no(w.employee_no) = v_no and app.norm_key(w.name) = v_name and not exists (select 1 from public.attendees x where x.id = w.attendee_id)))
               else app.norm_key(w.name) like v_like or app.norm_key(w.employee_no) like v_like or app.norm_key(w.department) like v_like end
    order by rn
    limit 21
  )
  select jsonb_build_object('result', 'ok',
                            'rows', coalesce(jsonb_agg(hit.j order by hit.rn) filter (where hit.rn <= 20), '[]'::jsonb),
                            'more', count(*) > 20)
  into v from hit;
  return v;
end $function$;

-- 一輪已經揭曉的抽獎現在的樣子（對帳作廢後更新舞台用；只給伺服器自己呼叫，不經過使用者輸入）
create function app.draw_view(p_event uuid, p_draw uuid) returns jsonb
language sql stable security definer set search_path to 'public', 'pg_temp' as $$
  select jsonb_build_object('seq', d.seq, 'cancelled', app.draw_cancelled(d.id),
                            'view', case when app.draw_is_revealed(d.id) then app.draw_revealed_view(d) end)
  from public.draws d where d.id = p_draw and d.event_id = p_event
$$;
revoke all on function app.draw_view(uuid, uuid) from public;
grant execute on function app.draw_view(uuid, uuid) to fafa_app;
