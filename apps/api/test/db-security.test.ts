import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { signPersonalCode } from '@fafa/core';
import { asApp, local } from './local-db';

// 資料庫層的安全規則。需要本機 Supabase（npm run db:start）。

async function makeOrg(name: string) {
  const userId = randomUUID();
  const orgId = await asApp({ userId }, async (c) => (await c.query('select app.create_org($1) as id', [name])).rows[0].id as string);
  return { userId, orgId };
}

async function makeEvent(orgId: string, userId: string) {
  return asApp({ orgId, userId }, async (c) => {
    const code = `t${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    const ev = (await c.query("insert into events (org_id, code, name, event_date) values ($1, $2, '測試', '2027-01-22') returning id", [orgId, code])).rows[0].id as string;
    await c.query(`select app.add_attendee($1, '{"name": "測試員工", "table_label": "第 1 桌"}', 'manual')`, [ev]);
    return { eventId: ev, code };
  });
}

describe('資料庫安全', () => {
  it('migration 不含任何密碼（本機密碼只放在 seed）', () => {
    const dir = new URL('../../../supabase/migrations/', import.meta.url);
    for (const f of readdirSync(dir)) {
      expect(readFileSync(new URL(f, dir), 'utf8'), f).not.toMatch(/password\s+'/i);
    }
  });

  it('不能把自己直接加進別人的組織', async () => {
    const a = await makeOrg('甲公司');
    const intruder = randomUUID();
    await expect(
      asApp({ userId: intruder }, (c) =>
        c.query("insert into org_members (org_id, user_id, role) values ($1, $2, 'owner')", [a.orgId, intruder]),
      ),
    ).rejects.toThrow(/permission denied|row-level security/);
  });

  it('拿不到別的組織的活動金鑰', async () => {
    const a = await makeOrg('甲公司');
    const b = await makeOrg('乙公司');
    const ev = await makeEvent(a.orgId, a.userId);
    const fromB = await asApp({ orgId: b.orgId, userId: b.userId }, async (c) =>
      (await c.query('select app.event_secret_in_org($1) as s', [ev.eventId])).rows[0].s,
    );
    expect(fromB).toBeNull();
    // 乙公司的人把「目前組織」設成甲公司也拿不到（資料庫自己會查成員資格）
    const forged = await asApp({ orgId: a.orgId, userId: b.userId }, async (c) =>
      (await c.query('select app.event_secret_in_org($1) as s', [ev.eventId])).rows[0].s,
    );
    expect(forged).toBeNull();
    const fromA = await asApp({ orgId: a.orgId, userId: a.userId }, async (c) =>
      (await c.query('select app.event_secret_in_org($1) as s', [ev.eventId])).rows[0].s,
    );
    expect(fromA).not.toBeNull();
    // 舊的、不看組織的函式不能存在
    const old = await asApp({}, async (c) => (await c.query("select to_regprocedure('app.event_secret(uuid)') as f")).rows[0].f);
    expect(old).toBeNull();
  });

  it('參加者的個人碼在資料庫內驗證，簽章錯就什麼都查不到', async () => {
    const a = await makeOrg('甲公司');
    const ev = await makeEvent(a.orgId, a.userId);
    const secret = await asApp({ orgId: a.orgId, userId: a.userId }, async (c) =>
      new Uint8Array((await c.query('select app.event_secret_in_org($1) as s', [ev.eventId])).rows[0].s),
    );
    const code = await signPersonalCode(secret, 1, 1);
    // 簽章本身可能含 -，只切第一個
    const sig = code.slice(code.indexOf('-') + 1);
    const ok = await asApp({}, async (c) => (await c.query('select * from app.attendee_session($1, $2, $3)', [ev.code, 1, sig])).rows);
    expect(ok).toHaveLength(1);
    expect(ok[0].attendee_name).toBe('測試員工');
    const bad = await asApp({}, async (c) =>
      (await c.query('select * from app.attendee_session($1, $2, $3)', [ev.code, 1, `${sig.slice(0, 11)}${sig[11] === 'A' ? 'B' : 'A'}`])).rows,
    );
    expect(bad).toHaveLength(0);
    // 不經簽章就用短編號查人的函式不能存在
    const old = await asApp({}, async (c) => (await c.query("select to_regprocedure('app.attendee_by_short_id(uuid, integer)') as f")).rows[0].f);
    expect(old).toBeNull();
  });

  it('公開金鑰不能經由資料 API 讀寫任何資料表', async () => {
    const headers = { apikey: local.publishableKey, 'content-type': 'application/json' };
    for (const table of ['data_registry', 'orgs', 'events', 'attendees', 'event_secrets']) {
      const read = await fetch(`${local.apiUrl}/rest/v1/${table}?select=*`, { headers });
      const rows = read.ok ? ((await read.json()) as unknown[]) : [];
      expect(rows, `${table} 讀得到資料`).toEqual([]);
    }
    const write = await fetch(`${local.apiUrl}/rest/v1/data_registry`, {
      method: 'POST', headers, body: JSON.stringify({ table_name: 'x', has_personal_data: false, retention: 'x' }),
    });
    expect(write.ok, 'data_registry 寫得進去').toBe(false);
  });

  it('登入驗證碼 10 分鐘內有效，跟畫面上寫的一致', () => {
    const cfg = readFileSync(new URL('../../../supabase/config.jsonc', import.meta.url), 'utf8');
    const m = /"otp_expiry":\s*(\d+)/.exec(cfg);
    expect(Number(m?.[1])).toBe(600);
  });
});
