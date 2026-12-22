import { beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { seedRehearsal } from '../../../scripts/seed-rehearsal.mjs';
import { call } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';

// 實機彩排的假資料真的寫進資料庫，而且拿來就能用（AC-SCL-04）。需要本機 Supabase。

let owner: TestUser;
let orgId: string;
let made: { main: { id: string; code: string }; many: { id: string }; people: { employeeNo: string; name: string; code: string }[] };
const admin = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const api = (method: string, path: string, body?: unknown) => call(method, path, { user: owner, org: orgId, body });
const date = new Date(Date.now() + 8 * 3600_000 + 14 * 86400_000).toISOString().slice(0, 10);

beforeAll(async () => {
  owner = await createUser('seed-rehearsal');
  orgId = (await asApp({ userId: owner.id }, async (c) => (await c.query('select app.create_org($1) as id', ['彩排假資料公司'])).rows[0] as { id: string })).id;
  made = await asAdmin(async (c) => {
    await c.query('begin');
    const r = await seedRehearsal(c, { user: owner.id, org: orgId, date, size: 30 });
    await c.query('commit');
    return r;
  });
}, 60_000);

describe('實機彩排的假資料', () => {
  it('兩場活動：名單、桌次、獎項、題庫、舞台圖片都在，後台讀得到；使用期限照一般規則', async () => {
    const page = (await api('GET', `/api/events/${made.main.id}`)).json as { event: { trial: boolean }; usage: { roster: number } };
    expect(page.event.trial).toBe(false);
    expect(page.usage.roster).toBe(30);
    expect(await admin('select count(distinct table_label)::int as t, count(*)::int as n from attendees where event_id = $1', [made.main.id])).toEqual([{ t: 5, n: 30 }]);
    expect(await admin('select animation, quantity from prizes where event_id = $1 order by position', [made.main.id]))
      .toEqual([{ animation: 'slot', quantity: 10 }, { animation: 'cards', quantity: 10 }, { animation: 'balls', quantity: 10 }, { animation: 'slot', quantity: 3 }]);
    expect(await admin('select count(*)::int as n, count(i.question_id)::int as pics from questions x left join question_images i on i.question_id = x.id where x.event_id = $1', [made.main.id])).toEqual([{ n: 10, pics: 2 }]);
    expect(await admin('select name from stage_images where event_id = $1 order by position', [made.main.id])).toEqual([{ name: '節目表（橫式）' }, { name: '直式圖片' }]);
    expect(await admin('select usable_until = app.usable_until(event_date) as ok from events where id = any($1::uuid[])', [[made.main.id, made.many.id]])).toEqual([{ ok: true }, { ok: true }]);
    expect(await admin('select count(*)::int as n from attendees where event_id = $1', [made.many.id])).toEqual([{ n: 60 }]);
  });

  it('CSV 上的驗證碼真的能報到；之後新增的人不會撞號', async () => {
    expect((await api('POST', `/api/events/${made.main.id}/open-checkin`)).status).toBe(200);
    const p = made.people[4]!;
    const self = (body: object) => call('POST', `/api/a/${made.main.code}/self-checkin`, { body: { id: crypto.randomUUID(), device: `dev_${crypto.randomUUID().replace(/-/g, '')}`, ...body } });
    expect((await self({ name: p.name, verifyCode: p.code })).json.result).toBe('ok');
    expect((await self({ employeeNo: made.people[5]!.employeeNo, name: made.people[5]!.name })).json.result).toBe('ok');
    expect((await self({ name: p.name, verifyCode: 'WRONG9' })).status).not.toBe(200);
    expect((await api('POST', `/api/events/${made.main.id}/attendees`, { name: '後來加的人' })).status).toBe(201);
  });
});
