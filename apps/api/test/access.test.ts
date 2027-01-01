import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';
import { call, shards } from './api-client';
import { codeOutdated } from '../src/room-rules.js';

// 人離開公司、重新產生個人碼之後，舊的入口還開著哪些。需要本機 Supabase。

const admin = <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> =>
  asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
let owner: TestUser; let second: TestUser; let orgId: string;
const as = (user: TestUser) => (method: string, path: string, body?: unknown) => call(method, path, { user, org: orgId, body });

afterAll(async () => { await admin('delete from orgs where id = $1', [orgId]); });
beforeEach(async () => {
  shards.down = false; shards.resets.length = 0;
  owner = await createUser('owner');
  second = await createUser('second');
  orgId = await asApp({ userId: owner.id }, async (c) => (await c.query('select app.create_org($1) as id', ['入口測試'])).rows[0].id as string);
  const inv = await as(owner)('POST', '/api/invites', { email: second.email });
  expect(inv.status, inv.text).toBeLessThan(300);
  const [row] = await admin<{ id: string }>('select id from org_invites where org_id = $1 and email = $2', [orgId, second.email]);
  expect((await call('POST', `/api/invites/${row!.id}/accept`, { user: second })).status).toBe(200);
  expect((await as(owner)('PATCH', `/api/members/${second.id}`, { role: 'owner' })).status).toBe(200);
});

const makeEvent = async () => {
  const [ev] = await admin<{ id: string }>(
    `insert into events (org_id, code, name, event_date) values ($1, $2, '尾牙', current_date + 30) returning id`,
    [orgId, `t${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`]);
  return ev!.id;
};
const invited = async () => {
  const guest = await createUser('guest');
  expect((await as(second)('POST', '/api/invites', { email: guest.email })).status).toBeLessThan(300);
  const [row] = await admin<{ id: string }>('select id from org_invites where org_id = $1 and email = $2', [orgId, guest.email]);
  return { guest, id: row!.id };
};

describe('發出邀請的人不在了，邀請也關掉', () => {
  it('被移除', async () => {
    const { guest, id } = await invited();
    expect((await as(owner)('DELETE', `/api/members/${second.id}`)).status).toBe(200);
    expect((await call('POST', `/api/invites/${id}/accept`, { user: guest })).status).toBe(404);
    expect(await admin('select 1 from org_members where org_id = $1 and user_id = $2', [orgId, guest.id])).toEqual([]);
  });

  it('自己離開', async () => {
    const { guest, id } = await invited();
    expect((await as(second)('POST', '/api/members/leave')).status).toBe(200);
    expect((await call('POST', `/api/invites/${id}/accept`, { user: guest })).status).toBe(404);
  });

  it('改成一般成員；別人發的邀請不受影響', async () => {
    const { guest, id } = await invited();
    const other = await createUser('other');
    await as(owner)('POST', '/api/invites', { email: other.email });
    expect((await as(owner)('PATCH', `/api/members/${second.id}`, { role: 'member' })).status).toBe(200);
    expect((await call('POST', `/api/invites/${id}/accept`, { user: guest })).status).toBe(404);
    const [row] = await admin<{ id: string }>('select id from org_invites where org_id = $1 and email = $2', [orgId, other.email]);
    expect((await call('POST', `/api/invites/${row!.id}/accept`, { user: other })).status).toBe(200);
  });
});

describe('移除成員時列出還開著的入口', () => {
  it('有效的報到站連結與配對的舞台都在；停用的、只能查看的活動不列', async () => {
    const ev = await makeEvent();
    const link = async (id: string) => {
      const r = await as(second)('POST', `/api/events/${id}/staff-links`, { label: '門口' });
      expect(r.status, r.text).toBeLessThan(300);
      return (await admin<{ id: string }>('select id from staff_links where event_id = $1 order by created_at desc, id limit 1', [id]))[0]!.id;
    };
    const off = await link(ev);
    expect((await as(owner)('DELETE', `/api/events/${ev}/staff-links/${off}`)).status).toBe(200);
    const kept = await link(ev);
    await admin(`insert into stage_pairings (org_id, event_id, code_hash, secret_hash, expires_at, paired_at)
      select $1, $2, app.device_hash('x'), repeat('a', 64), now() + interval '5 minutes', now()`, [orgId, ev]);
    const old = await makeEvent();
    await link(old);
    await admin("update events set status = 'readonly' where id = $1", [old]);
    const res = await as(owner)('DELETE', `/api/members/${second.id}`);
    expect(res.status, res.text).toBe(200);
    expect(res.json.open).toEqual([{ event: ev, name: '尾牙', links: [kept], stages: 1 }]);
    // 一般成員問不到
    await expect(asApp({ userId: second.id, orgId }, (c) => c.query('select app.org_open_access()'))).rejects.toThrow();
  });
});

describe('重新產生個人碼', () => {
  it('通知每一片斷開舊的手機；有一片通知不到時照實說', async () => {
    const ev = await makeEvent();
    await admin('update events set shard_count = 3 where id = $1', [ev]);
    const res = await as(owner)('POST', `/api/events/${ev}/codes/regenerate`);
    expect(res.status, res.text).toBe(200);
    expect(res.json.closed).toBe(true);
    const [row] = await admin<{ f: number }>('select code_floor as f from events where id = $1', [ev]);
    expect(shards.resets).toEqual([0, 1, 2].map((i) => ({ shard: `${ev}:${i}`, floor: row!.f })));
    shards.down = true;
    expect((await as(owner)('POST', `/api/events/${ev}/codes/regenerate`)).json.closed).toBe(false);
  });

  it('還沒開放報到（分片數還沒定）：照名單人數通知，彩排時連著的手機也會斷開', async () => {
    const ev = await makeEvent();
    await admin(`select app.attendee_insert($1, $2, '{"name":"來賓","category":"employee"}', 'manual', $3, null)`, [orgId, ev, owner.id]);
    shards.resets.length = 0;
    expect((await as(owner)('POST', `/api/events/${ev}/codes/regenerate`)).json).toMatchObject({ count: 1, closed: true });
    expect(shards.resets.map((r) => r.shard)).toEqual([`${ev}:0`]);
  });

  it('只斷開比較舊的那一版：已經用新的 QR 進來的留著，重複通知也一樣', () => {
    expect(codeOutdated({ role: 'attendee', codeVersion: 1 }, 2)).toBe(true);
    expect(codeOutdated({ role: 'attendee' }, 2)).toBe(true);
    expect(codeOutdated({ role: 'attendee', codeVersion: 2 }, 2)).toBe(false);
    expect(codeOutdated({ role: 'console' }, 2)).toBe(false);
    expect(codeOutdated(null, 2)).toBe(false);
  });
});

describe('自訂隊名', () => {
  it('名單到期刪除時換成第幾隊', async () => {
    const ev = await makeEvent();
    await admin(`insert into quiz_games (org_id, event_id, quiz_name, mode, teams, team_state, questions, request_id, control_epoch, status, ended_at)
      values ($1, $2, '賽', 'stage', '["甲乙丙","丁戊己"]', '{"teams":["甲乙丙","丁戊己"],"step":3}', '[{}]', gen_random_uuid(), 0, 'ended', now())`, [orgId, ev]);
    await admin("update events set event_date = current_date - 200, status = 'ended' where id = $1", [ev]);
    await admin('select app.purge_event($1, \'event_data\', null)', [ev]);
    expect(await admin('select teams, team_state from quiz_games where event_id = $1', [ev]))
      .toEqual([{ teams: ['第 1 隊', '第 2 隊'], team_state: { teams: ['第 1 隊', '第 2 隊'], step: 3 } }]);
  });
});

describe('回應不留快取', () => {
  it('有個資的回應都帶 no-store；自己指定快取的不變', async () => {
    const ev = await makeEvent();
    for (const p of ['/api/members', '/api/audit', `/api/events/${ev}`, `/api/events/${ev}/checkin`, '/api/me']) {
      expect((await as(owner)('GET', p)).headers.get('cache-control'), p).toBe('no-store');
    }
    expect((await call('GET', '/api/config')).headers.get('cache-control')).toMatch(/max-age/);
  });
});
