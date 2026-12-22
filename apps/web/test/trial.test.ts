import { describe, expect, it } from 'vitest';
import { trialDeleteSoon } from '../src/trial';

const DAY = 24 * 3600_000;

describe('試用活動刪除前的提醒（AC-PLT-06）', () => {
  it('建立後 30 天刪除：第 22 天還不提醒，剩 7 天（第 23 天）開始提醒，到期後還在的也提醒', () => {
    const created = Date.parse('2027-01-01T10:00:00+08:00');
    const deleteAt = new Date(created + 30 * DAY).toISOString();
    expect(trialDeleteSoon(deleteAt, created)).toBe(false);
    expect(trialDeleteSoon(deleteAt, created + 22 * DAY)).toBe(false);
    expect(trialDeleteSoon(deleteAt, created + 23 * DAY - 1)).toBe(false);
    expect(trialDeleteSoon(deleteAt, created + 23 * DAY)).toBe(true);
    expect(trialDeleteSoon(deleteAt, created + 29 * DAY)).toBe(true);
    expect(trialDeleteSoon(deleteAt, created + 31 * DAY)).toBe(true);
  });
  it('已開通的活動沒有刪除時間：不提醒', () => {
    expect(trialDeleteSoon(null, Date.now())).toBe(false);
    expect(trialDeleteSoon(undefined, Date.now())).toBe(false);
  });
});
