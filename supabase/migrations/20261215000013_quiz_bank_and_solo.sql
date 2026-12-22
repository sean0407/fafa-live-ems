-- T12 問答：題庫、題目圖片、個人模式的場次與作答紀錄。
--
-- 題庫在後台編（AC-QUZ-01）。開始一場問答時把題目（含正解）抄一份存在場次上，之後改題庫不影響進行中或已結束的場次。
-- 進行中的狀態（出到第幾題、計時）在房間物件；每題截止時房間物件把收到的答案整批寫進 quiz_answers，
-- 分數一律由 quiz_answers 加總（作廢的題目不算），所以作廢之後重算不會漏（AC-QUZ-06）。
-- 這些資料表都不開放直接讀寫，只能透過下面的函式。

-- 資料表 ---------------------------------------------------------------------

create table public.quizzes (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  event_id uuid not null,
  name text not null check (char_length(btrim(name)) between 1 and 40),
  position integer not null default 0,
  -- 每存一次加一：兩個人同時編同一份題庫時，後存的不會蓋掉先存的
  version integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (event_id, org_id) references public.events(id, org_id) on delete cascade,
  unique (id, event_id)
);
create index quizzes_event_idx on public.quizzes(event_id, position, created_at);

create table public.questions (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  event_id uuid not null,
  quiz_id uuid not null,
  position integer not null,
  kind text not null check (kind in ('single', 'truefalse')),
  text text not null check (char_length(text) between 1 and 120),
  options jsonb not null check (jsonb_typeof(options) = 'array' and jsonb_array_length(options) between 2 and 4),
  answer integer not null check (answer >= 0 and answer < jsonb_array_length(options)),
  time_limit integer not null check (time_limit between 5 and 120),
  points text not null check (points in ('standard', 'double', 'none')),
  foreign key (quiz_id, event_id) references public.quizzes(id, event_id) on delete cascade,
  foreign key (event_id, org_id) references public.events(id, org_id) on delete cascade,
  unique (id, event_id)
);
create index questions_quiz_idx on public.questions(quiz_id, position);

create table public.question_images (
  question_id uuid primary key references public.questions(id) on delete cascade,
  org_id uuid not null references public.orgs(id) on delete cascade,
  event_id uuid not null references public.events(id) on delete cascade,
  content_type text not null check (content_type in ('image/png', 'image/jpeg', 'image/webp')),
  bytes bytea not null check (octet_length(bytes) between 1 and 153600),
  hash text not null,
  updated_at timestamptz not null default now(),
  constraint question_images_is_image check (
    (content_type = 'image/png' and substring(bytes from 1 for 8) = '\x89504e470d0a1a0a'::bytea)
    or (content_type = 'image/jpeg' and substring(bytes from 1 for 3) = '\xffd8ff'::bytea)
    or (content_type = 'image/webp' and substring(bytes from 1 for 4) = '\x52494646'::bytea and substring(bytes from 9 for 4) = '\x57454250'::bytea)
  )
);

-- 一場問答。questions 是開始時抄下來的題目（含正解與圖片指紋）。
create table public.quiz_games (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  event_id uuid not null,
  quiz_id uuid,
  quiz_name text not null,
  mode text not null default 'solo' check (mode in ('solo')),
  questions jsonb not null check (jsonb_typeof(questions) = 'array' and jsonb_array_length(questions) between 1 and 100),
  request_id uuid not null,
  status text not null default 'running' check (status in ('running', 'ended')),
  -- 作廢的題目（題號從 0 起算）
  voided integer[] not null default '{}',
  actor_user_id uuid,
  control_epoch integer not null,
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  foreign key (event_id, org_id) references public.events(id, org_id) on delete cascade,
  unique (event_id, request_id)
);
create index quiz_games_event_idx on public.quiz_games(event_id, started_at);
-- 一場活動同時只有一場進行中
create unique index quiz_games_one_running on public.quiz_games(event_id) where status = 'running';

-- 每人每題的答案（每人每題只有一筆：第一個答案，AC-QUZ-04）。attendee_id 不連到名單：名單之後改了或刪了，紀錄還在。
create table public.quiz_answers (
  game_id uuid not null references public.quiz_games(id) on delete cascade,
  org_id uuid not null references public.orgs(id) on delete cascade,
  event_id uuid not null,
  idx integer not null check (idx between 0 and 99),
  attendee_id uuid not null,
  choice integer not null check (choice between 0 and 3),
  -- 計分用的作答時間，與手機回報的、伺服器看到的（毫秒）
  time_ms integer not null check (time_ms >= 0),
  reported_ms integer,
  observed_ms integer not null,
  correct boolean not null,
  points integer not null check (points between 0 and 2000),
  created_at timestamptz not null default now(),
  primary key (game_id, idx, attendee_id)
);
create index quiz_answers_event_idx on public.quiz_answers(event_id);

insert into public.data_registry (table_name, has_personal_data, retention) values
  ('quizzes', false, '與活動相同'),
  ('questions', false, '與活動相同'),
  ('question_images', false, '與題目相同'),
  ('quiz_games', false, '長期保留（不含個資）'),
  ('quiz_answers', true, '活動日後 90 天');

alter table public.quizzes enable row level security;
alter table public.questions enable row level security;
alter table public.question_images enable row level security;
alter table public.quiz_games enable row level security;
alter table public.quiz_answers enable row level security;

-- 後台：題庫 ---------------------------------------------------------------------

-- 正在進行的問答用的題庫不能改題目、換圖、刪除：場次只抄了圖片指紋，換掉或刪掉舞台上那一題就沒有圖。
create function app.quiz_not_in_use(p_quiz uuid) returns void
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if exists (select 1 from public.quiz_games g where g.quiz_id = p_quiz and g.status = 'running') then raise exception 'fafa:quiz_in_use'; end if;
end $$;

create function app.question_json(q public.questions) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object('id', q.id, 'kind', q.kind, 'text', q.text, 'options', q.options, 'answer', q.answer,
    'limit', q.time_limit, 'points', q.points,
    'image', (select i.hash from public.question_images i where i.question_id = q.id))
$$;

create function app.quiz_list(p_event uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.authorized_org();
begin
  if not exists (select 1 from public.events e where e.id = p_event and e.org_id = v_org) then raise exception 'fafa:event_not_found'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', z.id, 'name', z.name, 'version', z.version,
      'questions', coalesce((select jsonb_agg(app.question_json(q) order by q.position) from public.questions q where q.quiz_id = z.id), '[]'::jsonb))
      order by z.position, z.created_at)
    from public.quizzes z where z.event_id = p_event), '[]'::jsonb);
end $$;

-- 新增（p_id 是 null）或改名。改名要帶畫面上那一份的版本。
create function app.quiz_save(p_event uuid, p_id uuid, p_name text, p_version integer) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.lock_open_event(p_event);
  v_name text := btrim(coalesce(p_name, ''));
  v_id uuid;
begin
  if char_length(v_name) not between 1 and 40 then raise exception 'fafa:bad_quiz'; end if;
  if p_id is null then
    if (select count(*) from public.quizzes z where z.event_id = p_event) >= 30 then raise exception 'fafa:too_many_quizzes'; end if;
    insert into public.quizzes (org_id, event_id, name, position)
      values (v_org, p_event, v_name, (select coalesce(max(z.position), 0) + 1 from public.quizzes z where z.event_id = p_event))
      returning id into v_id;
    insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
      values (v_org, p_event, app.current_user_id(), 'quiz.create', jsonb_build_object('quiz', v_id));
    return v_id;
  end if;
  update public.quizzes z set name = v_name, version = z.version + 1, updated_at = now()
    where z.id = p_id and z.event_id = p_event and z.version = p_version
    returning z.id into v_id;
  if v_id is null then
    if exists (select 1 from public.quizzes z where z.id = p_id and z.event_id = p_event) then raise exception 'fafa:quiz_changed'; end if;
    raise exception 'fafa:quiz_not_found';
  end if;
  return v_id;
end $$;

create function app.quiz_delete(p_event uuid, p_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.lock_open_event(p_event);
begin
  perform app.quiz_not_in_use(p_id);
  delete from public.quizzes z where z.id = p_id and z.event_id = p_event;
  if not found then raise exception 'fafa:quiz_not_found'; end if;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'quiz.delete', jsonb_build_object('quiz', p_id));
end $$;

-- 整份題目一次存：p_questions 的順序就是出題順序。帶 id 的是原本那一題（保留它的圖片），沒帶的是新題，清單裡沒有的刪掉。
-- 題目內容已經在 API 用 packages/core 的 checkQuestion 檢查過；資料表的限制是最後一道防線。
create function app.quiz_set_questions(p_event uuid, p_quiz uuid, p_questions jsonb, p_version integer) returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.lock_open_event(p_event);
  v_version integer;
  v_keep uuid[];
  r record;
begin
  select z.version into v_version from public.quizzes z where z.id = p_quiz and z.event_id = p_event for update;
  if not found then raise exception 'fafa:quiz_not_found'; end if;
  if p_version is null or p_version <> v_version then raise exception 'fafa:quiz_changed'; end if;
  perform app.quiz_not_in_use(p_quiz);
  if jsonb_typeof(p_questions) <> 'array' or jsonb_array_length(p_questions) > 100 then raise exception 'fafa:bad_question'; end if;
  -- 帶來的編號一定要是這份題庫裡的題目，而且不重複
  select array_agg((x->>'id')::uuid) into v_keep from jsonb_array_elements(p_questions) x where x ? 'id';
  if exists (select 1 from unnest(coalesce(v_keep, '{}')) k where not exists (select 1 from public.questions q where q.id = k and q.quiz_id = p_quiz))
     or (select count(distinct k) from unnest(coalesce(v_keep, '{}')) k) <> coalesce(cardinality(v_keep), 0) then
    raise exception 'fafa:bad_question';
  end if;
  delete from public.questions q where q.quiz_id = p_quiz and not (q.id = any(coalesce(v_keep, '{}')));
  for r in select x, n from jsonb_array_elements(p_questions) with ordinality as t(x, n) loop
    if r.x ? 'id' then
      update public.questions q set position = r.n, kind = r.x->>'kind', text = r.x->>'text', options = r.x->'options',
        answer = (r.x->>'answer')::integer, time_limit = (r.x->>'limit')::integer, points = r.x->>'points'
        where q.id = (r.x->>'id')::uuid and q.quiz_id = p_quiz;
    else
      insert into public.questions (org_id, event_id, quiz_id, position, kind, text, options, answer, time_limit, points)
        values (v_org, p_event, p_quiz, r.n, r.x->>'kind', r.x->>'text', r.x->'options', (r.x->>'answer')::integer, (r.x->>'limit')::integer, r.x->>'points');
    end if;
  end loop;
  update public.quizzes z set version = z.version + 1, updated_at = now() where z.id = p_quiz returning z.version into v_version;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, app.current_user_id(), 'quiz.questions', jsonb_build_object('quiz', p_quiz, 'count', jsonb_array_length(p_questions)));
  return v_version;
exception
  when check_violation or not_null_violation or invalid_text_representation then raise exception 'fafa:bad_question';
end $$;

-- 複製題庫：複製到同一場（名字加「複本」）或同一個組織的另一場活動，題目與圖片一起複製。
create function app.quiz_copy(p_event uuid, p_quiz uuid, p_to_event uuid) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.authorized_org();
  v_name text;
  v_new uuid;
  r record;
  v_q uuid;
begin
  if not exists (select 1 from public.events e where e.id = p_event and e.org_id = v_org) then raise exception 'fafa:event_not_found'; end if;
  perform app.lock_open_event(p_to_event);
  select z.name into v_name from public.quizzes z where z.id = p_quiz and z.event_id = p_event;
  if not found then raise exception 'fafa:quiz_not_found'; end if;
  if (select count(*) from public.quizzes z where z.event_id = p_to_event) >= 30 then raise exception 'fafa:too_many_quizzes'; end if;
  if p_to_event = p_event then v_name := left(v_name, 36) || '（複本）'; end if;
  insert into public.quizzes (org_id, event_id, name, position)
    values (v_org, p_to_event, v_name, (select coalesce(max(z.position), 0) + 1 from public.quizzes z where z.event_id = p_to_event))
    returning id into v_new;
  for r in select * from public.questions q where q.quiz_id = p_quiz order by q.position loop
    insert into public.questions (org_id, event_id, quiz_id, position, kind, text, options, answer, time_limit, points)
      values (v_org, p_to_event, v_new, r.position, r.kind, r.text, r.options, r.answer, r.time_limit, r.points)
      returning id into v_q;
    insert into public.question_images (question_id, org_id, event_id, content_type, bytes, hash)
      select v_q, v_org, p_to_event, i.content_type, i.bytes, i.hash from public.question_images i where i.question_id = r.id;
  end loop;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_to_event, app.current_user_id(), 'quiz.copy', jsonb_build_object('quiz', v_new, 'from', p_quiz));
  return v_new;
end $$;

create function app.set_question_image(p_event uuid, p_question uuid, p_type text, p_bytes bytea) returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.lock_open_event(p_event);
  v_hash text := substr(encode(sha256(p_bytes), 'hex'), 1, 16);
  v_quiz uuid;
begin
  select q.quiz_id into v_quiz from public.questions q where q.id = p_question and q.event_id = p_event;
  if not found then raise exception 'fafa:question_not_found'; end if;
  perform app.quiz_not_in_use(v_quiz);
  insert into public.question_images (question_id, org_id, event_id, content_type, bytes, hash)
    values (p_question, v_org, p_event, p_type, p_bytes, v_hash)
  on conflict (question_id) do update
    set content_type = excluded.content_type, bytes = excluded.bytes, hash = excluded.hash, updated_at = now();
  return v_hash;
end $$;

create function app.delete_question_image(p_event uuid, p_question uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.lock_open_event(p_event);
  v_quiz uuid;
begin
  select q.quiz_id into v_quiz from public.questions q where q.id = p_question and q.event_id = p_event;
  if not found then raise exception 'fafa:question_not_found'; end if;
  perform app.quiz_not_in_use(v_quiz);
  delete from public.question_images i where i.question_id = p_question and i.event_id = p_event;
end $$;

-- 公開：題目圖片投在大螢幕上，用活動編號、題目編號與指紋就能讀。
-- 已經開始的場次用的是開始時的圖片指紋：之後換了圖，舊指紋就讀不到（舞台改顯示沒有圖）。
create function app.question_image(p_event uuid, p_question uuid, p_hash text) returns table (content_type text, bytes bytea)
language sql stable security definer set search_path = public, pg_temp as $$
  select i.content_type, i.bytes from public.question_images i
  where i.event_id = p_event and i.question_id = p_question and i.hash = p_hash
$$;

-- 控台 -----------------------------------------------------------------------------

create function app.live_quiz_board(p_event uuid, p_user uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_org uuid := app.live_org(p_event, p_user);
begin
  return (select jsonb_build_object('epoch', e.control_epoch, 'status', e.status,
    'quizzes', coalesce((select jsonb_agg(jsonb_build_object('id', z.id, 'name', z.name,
        'count', (select count(*) from public.questions q where q.quiz_id = z.id)) order by z.position, z.created_at)
      from public.quizzes z where z.event_id = p_event), '[]'::jsonb))
    from public.events e where e.id = p_event);
end $$;

-- 控台的指令（下一步、作廢、結束…）送到房間物件之前，先確認這個人還是成員、主控權沒有換人、活動還沒結束。
create function app.live_quiz_check(p_event uuid, p_user uuid, p_epoch integer) returns boolean
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  v_status text;
  v_epoch integer;
begin
  select e.status, e.control_epoch into v_status, v_epoch from public.events e where e.id = p_event;
  if v_status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  if p_epoch is null or v_epoch <> p_epoch then raise exception 'fafa:control_lost'; end if;
  return true;
end $$;

-- 開始一場問答：把題目抄進場次。同一個 request 再送一次回傳同一場（status 告訴房間它是不是已經結束了）。
-- 只由房間物件在它的佇列裡呼叫，而且房間已經確認自己沒有在跑：還標著進行中的舊場次是沒開成或結束沒寫進來的，一律結束。
create function app.quiz_game_start(p_event uuid, p_user uuid, p_quiz uuid, p_epoch integer, p_request uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid := app.live_org(p_event, p_user);
  v_status text;
  v_epoch integer;
  v_game public.quiz_games;
  v_name text;
  v_questions jsonb;
begin
  if p_request is null or p_epoch is null then raise exception 'fafa:bad_option'; end if;
  -- 鎖住活動：同一場活動的開始一個一個來
  select e.status, e.control_epoch into v_status, v_epoch from public.events e where e.id = p_event for update;
  if v_status = 'draft' then raise exception 'fafa:quiz_not_open'; end if;
  if v_status in ('ended', 'readonly') then raise exception 'fafa:event_closed'; end if;
  if v_epoch <> p_epoch then raise exception 'fafa:control_lost'; end if;
  select * into v_game from public.quiz_games g where g.event_id = p_event and g.request_id = p_request;
  if found then
    if v_game.quiz_id is distinct from p_quiz then raise exception 'fafa:request_conflict'; end if;
    return jsonb_build_object('game', v_game.id, 'name', v_game.quiz_name, 'questions', v_game.questions, 'repeat', true, 'status', v_game.status);
  end if;
  select z.name into v_name from public.quizzes z where z.id = p_quiz and z.event_id = p_event;
  if not found then raise exception 'fafa:quiz_not_found'; end if;
  select jsonb_agg(jsonb_build_object('id', q.id, 'kind', q.kind, 'text', q.text, 'options', q.options, 'answer', q.answer,
      'limit', q.time_limit, 'points', q.points, 'image', (select i.hash from public.question_images i where i.question_id = q.id))
      order by q.position)
    into v_questions from public.questions q where q.quiz_id = p_quiz;
  if v_questions is null then raise exception 'fafa:quiz_empty'; end if;
  update public.quiz_games g set status = 'ended', ended_at = now() where g.event_id = p_event and g.status = 'running';
  insert into public.quiz_games (org_id, event_id, quiz_id, quiz_name, questions, request_id, actor_user_id, control_epoch)
    values (v_org, p_event, p_quiz, v_name, v_questions, p_request, p_user, v_epoch)
    returning * into v_game;
  insert into public.audit_log (org_id, event_id, actor_user_id, action, detail)
    values (v_org, p_event, p_user, 'quiz.start', jsonb_build_object('game', v_game.id, 'quiz', p_quiz, 'count', jsonb_array_length(v_questions)));
  return jsonb_build_object('game', v_game.id, 'name', v_game.quiz_name, 'questions', v_game.questions, 'repeat', false, 'status', v_game.status);
end $$;

-- 房間物件呼叫（伺服器內部，不經過 API）-------------------------------------------------

-- 一題截止：寫入收到的答案（再寫一次同一批不會重複），回傳每個選項各幾人選。
-- p_answers：[{a, c, t, r, o, ok, p}]：參加者、選項、計分用時間、手機回報、伺服器看到、答對、得分。
-- 下面幾個房間用的函式都要帶活動編號：場次不是這場活動的就當作找不到；不是這場活動名單上的人不寫入。
create function app.quiz_record(p_event uuid, p_game uuid, p_idx integer, p_answers jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_game public.quiz_games;
begin
  select * into v_game from public.quiz_games g where g.id = p_game and g.event_id = p_event;
  if not found then raise exception 'fafa:quiz_not_found'; end if;
  if p_idx < 0 or p_idx >= jsonb_array_length(v_game.questions) then raise exception 'fafa:bad_option'; end if;
  insert into public.quiz_answers (game_id, org_id, event_id, idx, attendee_id, choice, time_ms, reported_ms, observed_ms, correct, points)
    select p_game, v_game.org_id, v_game.event_id, p_idx, (x->>'a')::uuid, (x->>'c')::integer, (x->>'t')::integer,
           (x->>'r')::integer, (x->>'o')::integer, (x->>'ok')::boolean, (x->>'p')::integer
    from jsonb_array_elements(coalesce(p_answers, '[]'::jsonb)) x
    where exists (select 1 from public.attendees at where at.id = (x->>'a')::uuid and at.event_id = p_event)
  on conflict (game_id, idx, attendee_id) do nothing;
  return (select jsonb_build_array(
    count(*) filter (where a.choice = 0), count(*) filter (where a.choice = 1),
    count(*) filter (where a.choice = 2), count(*) filter (where a.choice = 3))
    from public.quiz_answers a where a.game_id = p_game and a.idx = p_idx);
end $$;

-- 目前的累計：每位答過題的人的總分、答對題數、答對題目的作答時間合計（作廢的題目不算），
-- 與他在 p_idx 這一題的結果（沒答是 null）。名次由房間物件用 packages/core 的 rankStandings 排。
-- 顯示名稱照主辦的歡迎牆設定：顯示全名才給全名，其他一律交給房間遮名（mode）。
create function app.quiz_standings(p_event uuid, p_game uuid, p_idx integer) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  with g as (select * from public.quiz_games where id = p_game and event_id = p_event),
  t as (
    select a.attendee_id,
      sum(a.points) filter (where not (a.idx = any(g.voided)))::integer as s,
      count(*) filter (where a.correct and not (a.idx = any(g.voided)))::integer as c,
      coalesce(sum(a.time_ms) filter (where a.correct and not (a.idx = any(g.voided))), 0)::integer as t,
      bool_or(a.correct) filter (where a.idx = p_idx) as ok,
      max(a.points) filter (where a.idx = p_idx) as p,
      max(a.choice) filter (where a.idx = p_idx) as ch
    from public.quiz_answers a, g where a.game_id = g.id group by a.attendee_id
  )
  select jsonb_build_object(
    'mode', (select e.welcome_names from public.events e, g where e.id = g.event_id),
    'voided', (select to_jsonb(g.voided) from g),
    'rows', coalesce(jsonb_agg(jsonb_build_object('a', t.attendee_id, 's', coalesce(t.s, 0), 'c', t.c, 't', t.t,
      'ok', t.ok, 'p', t.p, 'ch', t.ch, 'n', coalesce(left(at.name, 20), '來賓'))), '[]'::jsonb))
  from t left join public.attendees at on at.id = t.attendee_id and at.event_id = p_event
$$;

-- 作廢一題：分數重算時不算這一題（再作廢一次不會重複）。
create function app.quiz_void(p_event uuid, p_game uuid, p_idx integer) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_game public.quiz_games;
begin
  select * into v_game from public.quiz_games g where g.id = p_game and g.event_id = p_event for update;
  if not found then raise exception 'fafa:quiz_not_found'; end if;
  if p_idx < 0 or p_idx >= jsonb_array_length(v_game.questions) then raise exception 'fafa:bad_option'; end if;
  if p_idx = any(v_game.voided) then return; end if;
  update public.quiz_games g set voided = g.voided || p_idx where g.id = p_game;
  insert into public.audit_log (org_id, event_id, action, detail)
    values (v_game.org_id, v_game.event_id, 'quiz.void', jsonb_build_object('game', p_game, 'question', p_idx + 1));
end $$;

create function app.quiz_game_end(p_event uuid, p_game uuid) returns void
language sql security definer set search_path = public, pg_temp as $$
  update public.quiz_games set status = 'ended', ended_at = coalesce(ended_at, now()) where id = p_game and event_id = p_event
$$;

-- 權限 -----------------------------------------------------------------------
revoke all on function
  app.question_json(public.questions), app.quiz_list(uuid), app.quiz_save(uuid, uuid, text, integer), app.quiz_delete(uuid, uuid),
  app.quiz_set_questions(uuid, uuid, jsonb, integer), app.quiz_copy(uuid, uuid, uuid),
  app.set_question_image(uuid, uuid, text, bytea), app.delete_question_image(uuid, uuid), app.question_image(uuid, uuid, text),
  app.live_quiz_board(uuid, uuid), app.live_quiz_check(uuid, uuid, integer), app.quiz_game_start(uuid, uuid, uuid, integer, uuid),
  app.quiz_record(uuid, uuid, integer, jsonb), app.quiz_standings(uuid, uuid, integer), app.quiz_void(uuid, uuid, integer), app.quiz_game_end(uuid, uuid),
  app.quiz_not_in_use(uuid)
  from public, anon, authenticated;
grant execute on function
  app.quiz_list(uuid), app.quiz_save(uuid, uuid, text, integer), app.quiz_delete(uuid, uuid),
  app.quiz_set_questions(uuid, uuid, jsonb, integer), app.quiz_copy(uuid, uuid, uuid),
  app.set_question_image(uuid, uuid, text, bytea), app.delete_question_image(uuid, uuid), app.question_image(uuid, uuid, text),
  app.live_quiz_board(uuid, uuid), app.live_quiz_check(uuid, uuid, integer), app.quiz_game_start(uuid, uuid, uuid, integer, uuid),
  app.quiz_record(uuid, uuid, integer, jsonb), app.quiz_standings(uuid, uuid, integer), app.quiz_void(uuid, uuid, integer), app.quiz_game_end(uuid, uuid)
  to fafa_app;
