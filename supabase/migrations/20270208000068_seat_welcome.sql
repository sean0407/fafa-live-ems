-- 大螢幕歡迎（AC-SEA-06～09）：剛報到的人是誰、坐哪一桌
--
-- * welcome_names 多一種 nick：有暱稱用暱稱，沒有就遮名（李○哲）。新活動預設用這個；沒有人填暱稱時和 masked 一樣。舊活動不變。
-- * welcome_feed 多給 guests（最近 75 秒報到的人，最多 60 位）：座位圖設成給賓客看才有。不帶參加者編號，用報到紀錄的序號認。
-- * 名單上「上大螢幕」填否的人（stage_ok = false），歡迎牆的名單也不放。人數照算。
-- * 要不要播、播幾秒存在座位圖裡（seats.show），不另外加欄位。
--
-- 上線順序：先套用這個 migration，再部署 API。舊版 API 遇到 nick 會當成不顯示姓名。
-- 退回：先退回舊版 API；update public.events set welcome_names = 'masked' where welcome_names = 'nick'；
--   把 check 換回 ('off', 'masked', 'full')、預設換回 'masked'；welcome_feed、set_live_options 換回 20261215000009 的版本。

alter table public.events drop constraint events_welcome_names_check;
alter table public.events add constraint events_welcome_names_check check (welcome_names in ('off', 'nick', 'masked', 'full'));
alter table public.events alter column welcome_names set default 'nick';

create or replace function app.set_live_options(p_event uuid, p_self text, p_welcome text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v_status text;
begin
  select status into v_status from public.events where id = p_event and org_id = v_org for update;
  if not found then raise exception 'fafa:event_not_found'; end if;
  if v_status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  if p_self not in ('off', 'static', 'dynamic') or p_welcome not in ('off', 'nick', 'masked', 'full') then
    raise exception 'fafa:bad_option';
  end if;
  update public.events set self_checkin = p_self, welcome_names = p_welcome where id = p_event;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'event.live_options',
            jsonb_build_object('self_checkin', p_self, 'welcome_names', p_welcome));
end $$;

-- 姓名照原樣給房間，由房間遮（和以前一樣）；不顯示姓名時連房間都拿不到
create or replace function app.welcome_feed(p_event uuid, p_who uuid[]) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  with c as materialized (select v.attendee_id, v.occurred_at, v.seq from app.event_checkins(p_event) v),
  r as materialized (select a.name, a.nickname, c.occurred_at, c.seq from c join public.attendees a on a.id = c.attendee_id where a.stage_ok
                     order by c.occurred_at desc, c.seq desc limit 6)
  select jsonb_build_object(
    'n', (select count(*) from c),
    'total', (select count(*) from public.attendees a where a.event_id = e.id),
    'mode', e.welcome_names,
    'here', coalesce((select jsonb_agg(c.attendee_id) from c where c.attendee_id = any(p_who)), '[]'::jsonb),
    'recent', case when e.welcome_names = 'off' then '[]'::jsonb else coalesce((select jsonb_agg(left(r.name, 20) order by r.occurred_at desc, r.seq desc) from r), '[]'::jsonb) end,
    -- 和 recent 同一個順序的暱稱；沒填的是 null
    'nicks', case when e.welcome_names = 'nick' then coalesce((select jsonb_agg(r.nickname order by r.occurred_at desc, r.seq desc) from r), '[]'::jsonb) end,
    'guests', case when app.seats_shown(e.id) is null then '[]'::jsonb else coalesce((
      select jsonb_agg(jsonb_build_object('k', g.seq, 'n', case when e.welcome_names = 'off' then null else left(g.name, 20) end,
               'q', case when e.welcome_names = 'nick' then g.nickname end, 't', g.table_label,
               'at', floor(extract(epoch from g.occurred_at) * 1000)::bigint) order by g.occurred_at, g.seq)
      from (select a.name, a.nickname, a.table_label, c.occurred_at, c.seq
            from c join public.attendees a on a.id = c.attendee_id
            where a.stage_ok and c.occurred_at > now() - interval '75 seconds'
            order by c.occurred_at desc, c.seq desc limit 60) g), '[]'::jsonb) end)
  from public.events e where e.id = p_event
$$;
