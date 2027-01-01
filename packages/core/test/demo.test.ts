import { describe, expect, it } from 'vitest';
import { ADMIN_TABS, adminHash, adminPlace, checkQuestion, checkRosterRow, containsTwId, DEMO_PRIZES, DEMO_QUIZ, DEMO_ROSTER, reconcileHref } from '../src/index';

describe('示範資料', () => {
  it('放得進試用活動，而且每一筆都過得了正式的檢查', () => {
    expect(DEMO_ROSTER.length).toBeLessThanOrEqual(18);
    expect(new Set(DEMO_ROSTER.map((p) => p.name)).size).toBe(DEMO_ROSTER.length);
    for (const [i, p] of DEMO_ROSTER.entries()) {
      const r = checkRosterRow({ row_no: i + 1, employee_no: p.employeeNo, name: p.name, department: p.department, table_label: p.table, category: 'employee', lottery_eligible: true, hire_date: null, diet: null, tags: [], note: null, verify_code: null });
      expect('row' in r, p.name).toBe(true);
    }
    for (const q of DEMO_QUIZ.questions) { expect(checkQuestion(q), q.text).toMatchObject({ ok: true }); expect(containsTwId(q.text)).toBe(false); }
    // 名額加起來比人數少：每一輪都抽得到人
    expect(DEMO_PRIZES.reduce((n, p) => n + p.quantity, 0)).toBeLessThan(DEMO_ROSTER.length);
    for (const p of DEMO_PRIZES) expect(p.perDraw).toBeLessThanOrEqual(p.quantity);
  });
});

describe('後台網址', () => {
  const id = '0f8b6c2e-1d3a-4b5c-9e7f-a1b2c3d4e5f6';
  it('每一頁來回都一樣；看不懂的分頁當總覽，看不懂的網址當列表', () => {
    for (const tab of ADMIN_TABS) expect(adminPlace(adminHash({ id, tab }))).toEqual({ id, tab });
    expect(adminPlace(`#event:${id}:nothing`)).toEqual({ id, tab: 'home' });
    for (const h of ['', '#', '#event', '#event:abc', `#event:${id}x`, `#event:${id}:roster:x`, '#access_token=x']) expect(adminPlace(h), h).toBeNull();
  });
  it('控台的「開啟對帳」連結開到現場', () => {
    expect(adminPlace(new URL(reconcileHref(id), 'https://x.test').hash)).toEqual({ id, tab: 'results' });
  });
});
