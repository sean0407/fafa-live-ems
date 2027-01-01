-- O02：抽過的獎項鎖住（AC-ONE-09）。
--
-- * 抽過第一輪之後：名稱、提供者、抽獎資格、圖片不能再改，數量只能加不能減。整輪取消、作廢的也算抽過（大螢幕上公布過了）。
-- * 還能改的：每次抽幾位、舞台動畫、揭曉方式（演出的節奏），價值、類型、依據（事後補清冊用）。
-- * 離線進行時全部獎項都先鎖住，回到線上、補傳完才看得出哪些抽過。
-- * 播出出場頁時，房間要記下當時的內容（app.intro_page）：後來改的要再按一次才上大螢幕。
-- * 彩排的分身不受限制：那裡的紀錄本來就會清掉。
--
-- 上線順序：先套用這個檔，再部署同一個 commit 的 Worker。舊的 Worker 照常能用（改到鎖住的欄位時只會顯示一般的錯誤訊息）。
-- 回滾：先回滾 Worker，再把 app.prize_save 還原成 20261215000011 的版本，app.set_prize_image、app.delete_prize_image 還原成 20261215000010 的版本，
--   最後刪掉 app.prize_locked、app.intro_page。沒有改資料表。

-- 為什麼不能改；null 是可以改。離線進行時，結果還在現場那台電腦，伺服器不知道哪些抽過了：先全部當成不能改（和刪除獎項一樣）。
create function app.prize_locked(p_event uuid, p_prize uuid) returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select case
    when e.rehearsal_of is not null then null
    when exists (select 1 from public.draws d where d.event_id = p_event and d.prize_id = p_prize) then 'prize_locked'
    when e.offline_since is not null then 'prize_locked_offline' end
  from public.events e where e.id = p_event
$$;
revoke all on function app.prize_locked(uuid, uuid) from public, anon, authenticated;

-- 其餘同 20261215000011
create or replace function app.prize_save(p_event uuid, p_id uuid, p_name text, p_quantity integer, p_per_draw integer,
                               p_provider text, p_value integer, p_animation text, p_rules jsonb, p_version integer) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.lock_open_event(p_event);
  v_id uuid;
  v_name text := btrim(coalesce(p_name, ''));
  v_provider text := nullif(btrim(coalesce(p_provider, '')), '');
begin
  if char_length(v_name) not between 1 and 60 or p_quantity is null or p_quantity not between 1 and 5000
     or p_per_draw is null or p_per_draw not between 1 and 300 or p_per_draw > p_quantity
     or char_length(coalesce(v_provider, 'x')) > 60 or coalesce(p_value, 0) not between 0 and 100000000
     or p_animation is null or p_animation not in ('slot', 'cards', 'balls') or not app.rules_ok(p_rules) then
    raise exception 'fafa:bad_prize';
  end if;
  if p_id is null then
    if (select count(*) from public.prizes p where p.event_id = p_event and p.kind in ('normal', 'bonus')) >= 100 then raise exception 'fafa:too_many_prizes'; end if;
    insert into public.prizes (org_id, event_id, name, quantity, per_draw, provider, value, animation, rules, position)
      values (v_org, p_event, v_name, p_quantity, p_per_draw, v_provider, p_value, p_animation, p_rules,
              (select coalesce(max(p.position), 0) + 1 from public.prizes p where p.event_id = p_event))
      returning id into v_id;
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (v_org, p_event, app.current_user_id(), 'prize.create', jsonb_build_object('prize', v_id, 'quantity', p_quantity));
  else
    -- 抽獎交易也會鎖這場活動的抽獎鎖：改數量和抽獎不會交錯
    perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_event::text, 0));
    if not exists (select 1 from public.prizes p where p.id = p_id and p.event_id = p_event and p.kind in ('normal', 'bonus')) then raise exception 'fafa:prize_not_found'; end if;
    if app.prize_busy(p_event, p_id) then raise exception 'fafa:draw_pending'; end if;
    if p_version is null or p_version <> (select p.version from public.prizes p where p.id = p_id) then raise exception 'fafa:prize_changed'; end if;
    if p_quantity < (select count(*) from app.valid_winners(p_event) v where v.prize_id = p_id) then raise exception 'fafa:prize_quantity_low'; end if;
    -- 抽過了：大螢幕上公布過的內容與資格不能再改，數量只能加。比對的是實際有沒有變，沒動到的照樣可以存
    if app.prize_locked(p_event, p_id) is not null and exists (
      select 1 from public.prizes p where p.id = p_id
        and (p.name <> v_name or p.provider is distinct from v_provider or p.rules <> p_rules or p_quantity < p.quantity)) then
      raise exception 'fafa:%', app.prize_locked(p_event, p_id);
    end if;
    update public.prizes p
      set name = v_name, quantity = p_quantity, per_draw = p_per_draw, provider = v_provider, value = p_value,
          animation = p_animation, rules = p_rules, version = p.version + 1, updated_at = now()
      where p.id = p_id and p.event_id = p_event and p.kind in ('normal', 'bonus')
      returning p.id into v_id;
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (v_org, p_event, app.current_user_id(), 'prize.update', jsonb_build_object('prize', v_id, 'quantity', p_quantity));
  end if;
  return v_id;
end $$;

-- 其餘同 20261215000010。先拿抽獎鎖：換圖片和開始抽獎不會交錯
create or replace function app.set_prize_image(p_event uuid, p_prize uuid, p_type text, p_bytes bytea) returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.lock_open_event(p_event);
  v_hash text := substr(encode(sha256(p_bytes), 'hex'), 1, 16);
begin
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_event::text, 0));
  if not exists (select 1 from public.prizes p where p.id = p_prize and p.event_id = p_event) then raise exception 'fafa:prize_not_found'; end if;
  if app.prize_busy(p_event, p_prize) then raise exception 'fafa:draw_pending'; end if;
  if app.prize_locked(p_event, p_prize) is not null then raise exception 'fafa:%', app.prize_locked(p_event, p_prize); end if;
  insert into public.prize_images (prize_id, org_id, event_id, content_type, bytes, hash)
    values (p_prize, v_org, p_event, p_type, p_bytes, v_hash)
  on conflict (prize_id) do update
    set content_type = excluded.content_type, bytes = excluded.bytes, hash = excluded.hash, updated_at = now();
  return v_hash;
end $$;

create or replace function app.delete_prize_image(p_event uuid, p_prize uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.lock_open_event(p_event);
begin
  perform pg_advisory_xact_lock(hashtextextended('fafa:draw:' || p_event::text, 0));
  if app.prize_busy(p_event, p_prize) then raise exception 'fafa:draw_pending'; end if;
  if app.prize_locked(p_event, p_prize) is not null then raise exception 'fafa:%', app.prize_locked(p_event, p_prize); end if;
  delete from public.prize_images i where i.prize_id = p_prize and i.event_id = p_event;
end $$;

-- 一頁出場現在的內容，格式和 app.intros_json 的每一筆一樣；沒有這一頁是 null。只給房間用：要切過去時才問。
create function app.intro_page(p_event uuid, p_id uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select x from jsonb_array_elements(app.intros_json(p_event)) x where x->>'id' = p_id::text
$$;
revoke all on function app.intro_page(uuid, uuid) from public, anon, authenticated;
grant execute on function app.intro_page(uuid, uuid) to fafa_app;
