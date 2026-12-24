import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_SITE_STYLE } from '@fafa/core/site-style';
import { call } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';

// 官網的風格：只有平台管理員能換，換了大家看到的官網就跟著換，而且留紀錄。需要本機 Supabase。
// 風格是整個平台共用的：這個檔案換了之後會換回預設。

let staff: TestUser;
let owner: TestUser;
let orgId = '';
const admin = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const as = (user: TestUser, style: unknown) => call('POST', '/api/platform/site-style', { user, org: orgId, body: { style } });
const saved = async () => (await admin<{ style: string }>('select app.site_style() as style'))[0]!.style;
const reset = () => admin("update site_settings set style = $1, changed_by = null, changed_at = null", [DEFAULT_SITE_STYLE]);

beforeAll(async () => {
  owner = await createUser('style-owner');
  orgId = await asApp({ userId: owner.id }, async (c) => (await c.query('select app.create_org($1) as id', ['風格測試公司'])).rows[0].id as string);
  staff = await createUser('style-staff');
  await admin('insert into platform_admins (user_id, note) values ($1, $2)', [staff.id, '測試']);
  await reset();
});
afterAll(reset);

describe('官網風格', () => {
  it('不是平台管理員（組織的擁有者、沒有登入的人）都換不了', async () => {
    const res = await as(owner, 'wall');
    expect([res.status, res.json.code]).toEqual([403, 'not_platform_admin']);
    expect((await call('POST', '/api/platform/site-style', { body: { style: 'wall' } })).status).toBe(401);
    // 直接叫資料庫的函式、直接改表也一樣擋
    await expect(admin("select app.platform_site_style_set('wall')")).rejects.toThrow(/fafa:/);
    await expect(asApp({ userId: owner.id }, (c) => c.query("select app.platform_site_style_set('wall')"))).rejects.toThrow(/fafa:not_platform_admin/);
    await expect(asApp({ userId: owner.id }, (c) => c.query("update site_settings set style = 'wall'"))).rejects.toThrow(/permission denied/);
    expect(await saved()).toBe(DEFAULT_SITE_STYLE);
  });

  it('沒有這個風格就不收，原本的不變', async () => {
    for (const bad of ['roundtable', '', null, 3, ['box']]) {
      const res = await as(staff, bad);
      expect([res.status, res.json.code], JSON.stringify(bad)).toEqual([400, 'bad_site_style']);
    }
    await expect(admin("update site_settings set style = 'x'")).rejects.toThrow(/site_settings_style_check/);
    expect(await saved()).toBe(DEFAULT_SITE_STYLE);
  });

  it('換了之後官網、快速上手、找不到的頁都跟著換；平台後台看得到現在是哪一個；換成同一個不多記一筆', async () => {
    expect((await as(staff, 'box')).status).toBe(200);
    expect((await as(staff, 'box')).status).toBe(200);
    expect(await saved()).toBe('box');
    const log = await admin<{ target: string; detail: unknown }>("select target, detail from platform_audit where actor_user_id = $1 and action = 'site.style'", [staff.id]);
    expect(log).toEqual([{ target: 'box', detail: { from: DEFAULT_SITE_STYLE, to: 'box' } }]);
    const overview = await call('GET', '/api/platform/overview', { user: staff });
    expect(overview.json.site).toMatchObject({ style: 'box', changed_at: expect.any(String) });
    // 官網每台主機隔 10 秒才再問一次資料庫
    for (const path of ['/', '/guide', '/no-such-page']) {
      await expect.poll(async () => (await call('GET', path, { headers: { accept: 'text/html' } })).text, { timeout: 15_000, interval: 500 }).toContain('data-style="box"');
    }
  }, 60_000);

  it('網址帶 ?style= 只換這一次看到的外觀，不給搜尋引擎收錄；亂填的不理', async () => {
    const seen = await call('GET', '/?style=wall');
    expect(seen.text).toContain('data-style="wall"');
    expect(seen.headers.get('x-robots-tag')).toContain('noindex');
    expect((await call('GET', '/?style=%3Cscript%3E')).text).not.toContain('<script>"');
    expect((await call('GET', '/?style=nope')).text).toMatch(/data-style="(hall|box)"/);
    expect(await saved()).toBe('box');
  });
});
