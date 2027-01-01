import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { noticeOpened, runScheduled } from '../src/scheduled.js';
import { call, env, openedRooms, room } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';

// 開放報到時通知等在頁面上的手機（AC-CHK-03、04）：手動開放由 API 通知，定時開放由每分鐘的排程開並通知。需要本機 Supabase。

let owner: TestUser;
let orgId: string;
const admin = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const api = (method: string, path: string, body?: unknown) => call(method, path, { user: owner, org: orgId, body });
const makeEvent = async (name: string, people = 1) => {
  const { id } = (await api('POST', '/api/events', { name, date: '2028-01-22' })).json.event as { id: string };
  for (let i = 0; i < people; i++) expect((await api('POST', `/api/events/${id}/attendees`, { name: `賓客${i}` })).status).toBeLessThan(300);
  return id;
};
const statusOf = async (id: string) => (await admin<{ status: string }>('select status from events where id = $1', [id]))[0]!.status;
const times = (id: string) => openedRooms.filter((x) => x === id).length;

beforeAll(async () => {
  owner = await createUser('open-notice');
  orgId = (await asApp({ userId: owner.id }, async (c) => (await c.query('select app.create_org($1) as id', ['開放通知公司'])).rows[0] as { id: string })).id;
}, 60_000);
beforeEach(() => { room.down = false; });

describe('開放報到的通知', () => {
  it('手動開放：馬上通知房間；房間沒回應也照樣開放成功', async () => {
    const ev = await makeEvent('手動開放');
    expect((await api('POST', `/api/events/${ev}/open-checkin`)).status).toBe(200);
    expect(times(ev)).toBe(1);
    // 已經開放的不能再開，也不再通知
    expect((await api('POST', `/api/events/${ev}/open-checkin`)).status).toBe(409);
    expect(times(ev)).toBe(1);
    const other = await makeEvent('房間沒回應');
    room.down = true;
    expect((await api('POST', `/api/events/${other}/open-checkin`)).status).toBe(200);
    expect(await statusOf(other)).toBe('checkin_open');
  });

  it('名單是空的不能開始：手動擋下、時間到了也先不開，不留紀錄也不算錯誤；放進名單後時間已過就自動開始（AC-ONE-04）', async () => {
    const ev = await makeEvent('空名單', 0);
    const no = await api('POST', `/api/events/${ev}/open-checkin`);
    expect([no.status, no.json.code]).toEqual([409, 'no_roster']);
    await admin("update events set checkin_opens_at = now() - interval '5 seconds' where id = $1", [ev]);
    await noticeOpened(env());
    expect((await api('GET', `/api/events/${ev}/checkin`)).json.status).toBe('draft');
    expect(times(ev)).toBe(0);
    expect(await admin("select 1 from audit_log where event_id = $1 and action = 'event.open_checkin'", [ev])).toEqual([]);
    expect(await admin('select 1 from error_events where event_id = $1', [ev])).toEqual([]);
    expect((await api('GET', `/api/events/${ev}/ready`)).json).toMatchObject({ status: 'draft', roster: 0, unseated: 0, opensAt: expect.any(String) });
    expect((await api('POST', `/api/events/${ev}/attendees`, { name: '第一位' })).status).toBeLessThan(300);
    await noticeOpened(env());
    expect(await statusOf(ev)).toBe('checkin_open');
    expect(times(ev)).toBe(1);
  });

  it('審查回歸：時間到的同時有人正在刪掉最後一位，等他刪完再看名單，不會開出空的活動', async () => {
    const ev = await makeEvent('同時刪光');
    await admin("update events set checkin_opens_at = now() - interval '1 second' where id = $1", [ev]);
    let opening: Promise<unknown> | undefined;
    await asAdmin(async (c) => {
      await c.query('begin');
      await c.query('select 1 from events where id = $1 for update', [ev]);
      await c.query('delete from attendees where event_id = $1', [ev]);
      const pid = await new Promise<number>((ok, no) => {
        opening = asAdmin(async (d) => { ok((await d.query('select pg_backend_pid() as p')).rows[0].p as number); await d.query('select app.auto_open_checkin($1)', [ev]); });
        opening.catch(no);
      });
      // 真的等到它卡在鎖上，才算「同時」
      await expect.poll(async () => (await c.query('select cardinality(pg_blocking_pids($1)) as n', [pid])).rows[0].n, { timeout: 10_000 }).toBeGreaterThan(0);
      await c.query('commit');
    });
    await opening;
    expect(await statusOf(ev)).toBe('draft');
    expect(await admin("select 1 from audit_log where event_id = $1 and action = 'event.open_checkin'", [ev])).toEqual([]);
  });

  it('還有幾位沒有座位：整場都沒排不算，排了一部分才算', async () => {
    const ev = await makeEvent('座位', 2);
    const unseated = async () => (await api('GET', `/api/events/${ev}/ready`)).json.unseated;
    expect(await unseated()).toBe(0);
    expect((await api('POST', `/api/events/${ev}/attendees`, { name: '有座位的', table: '1' })).status).toBeLessThan(300);
    expect(await unseated()).toBe(2);
  });

  it('一場開放失敗：其他場照樣開放，失敗的記進錯誤紀錄，修好之後下一輪就開', async () => {
    const [bad, good] = [await makeEvent('會失敗的'), await makeEvent('正常的')];
    await admin("update events set checkin_opens_at = now() - interval '9 seconds' where id = $1", [bad]);
    await admin("update events set checkin_opens_at = now() - interval '5 seconds' where id = $1", [good]);
    const name = `t_fail_${bad.replaceAll('-', '')}`;
    await admin(`create function ${name}() returns trigger language plpgsql as $$ begin raise exception 'broken'; end $$`);
    await admin(`create trigger ${name} before insert on audit_log for each row when (new.event_id = '${bad}' and new.action = 'event.open_checkin') execute function ${name}()`);
    try {
      await noticeOpened(env());
      expect(await statusOf(good)).toBe('checkin_open');
      expect(times(good)).toBe(1);
      expect(await statusOf(bad)).toBe('draft');
      expect(await admin("select source, path from error_events where event_id = $1", [bad])).toEqual([{ source: 'scheduled', path: 'scheduled/open_event' }]);
    } finally {
      await admin(`drop trigger ${name} on audit_log`);
      await admin(`drop function ${name}()`);
    }
    await noticeOpened(env());
    expect(await statusOf(bad)).toBe('checkin_open');
  });

  it('定時開放：沒有人碰到這場活動，排程到時間也會開放並通知；還沒到的不動；開很久的不再通知', async () => {
    const [due, later, old] = [await makeEvent('到時間了'), await makeEvent('還沒到'), await makeEvent('早就開了')];
    await admin("update events set checkin_opens_at = now() - interval '5 seconds' where id = $1", [due]);
    await admin("update events set checkin_opens_at = now() + interval '1 hour' where id = $1", [later]);
    await admin("update events set checkin_opens_at = now() - interval '2 hours', status = 'checkin_open', shard_count = 1, checkin_opened_at = now() - interval '2 hours' where id = $1", [old]);
    // 不在第 23 分跑：不會動到資料刪除
    const r = await runScheduled(env(), Date.parse('2027-01-01T00:05:00Z'));
    expect(r.opened).toBeGreaterThanOrEqual(1);
    expect([await statusOf(due), await statusOf(later)]).toEqual(['checkin_open', 'draft']);
    expect([times(due), times(later), times(old)]).toEqual([1, 0, 0]);
    expect(await admin("select detail->>'auto' as auto from audit_log where event_id = $1 and action = 'event.open_checkin'", [due])).toEqual([{ auto: 'true' }]);
  });

  it('一場正被別的動作鎖著：其他場照樣準時開放，那一場下一次再開', async () => {
    const [busy, next] = [await makeEvent('正在忙'), await makeEvent('下一場')];
    await admin("update events set checkin_opens_at = now() - interval '9 seconds' where id = $1", [busy]);
    await admin("update events set checkin_opens_at = now() - interval '5 seconds' where id = $1", [next]);
    await asAdmin(async (c) => {
      await c.query('begin');
      await c.query('select 1 from events where id = $1 for update', [busy]);
      try {
        await Promise.race([noticeOpened(env()), new Promise((_, no) => setTimeout(() => no(new Error('排程卡住了')), 5000))]);
        expect([await statusOf(busy), await statusOf(next)]).toEqual(['draft', 'checkin_open']);
      } finally { await c.query('rollback'); }
    });
    await noticeOpened(env());
    expect(await statusOf(busy)).toBe('checkin_open');
  });

  it('先被別的請求打開的（例如報到站掃碼）、手動開放但第一次沒送到的，下一次排程都會通知', async () => {
    const ev = await makeEvent('先被打開');
    await admin("update events set checkin_opens_at = now() - interval '5 seconds' where id = $1", [ev]);
    expect((await api('GET', `/api/events/${ev}/checkin`)).json.status).toBe('checkin_open');
    expect(times(ev)).toBe(0);
    const manual = await makeEvent('手動開放沒送到');
    room.down = true;
    expect((await api('POST', `/api/events/${manual}/open-checkin`)).status).toBe(200);
    room.down = false;
    expect(times(manual)).toBe(0);
    await noticeOpened(env());
    expect([times(ev), times(manual)]).toEqual([1, 1]);
  });

  it('房間沒回應：排程照樣跑完，活動照樣開放', async () => {
    const ev = await makeEvent('通知失敗');
    await admin("update events set checkin_opens_at = now() - interval '5 seconds' where id = $1", [ev]);
    room.down = true;
    const r = await runScheduled(env(), Date.parse('2027-01-01T00:05:00Z'));
    expect(r.opened).toBe(0);
    expect(await statusOf(ev)).toBe('checkin_open');
  });

  it('只有應用程式角色能呼叫', async () => {
    expect(await admin("select has_function_privilege('anon', 'app.opened_recently()', 'EXECUTE') as a, has_function_privilege('authenticated', 'app.opened_recently()', 'EXECUTE') as b, has_function_privilege('fafa_app', 'app.opened_recently()', 'EXECUTE') as c")).toEqual([{ a: false, b: false, c: true }]);
  });
});
