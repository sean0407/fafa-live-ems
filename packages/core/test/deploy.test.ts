import { describe, expect, it } from 'vitest';
import { deployBlockReason } from '../src/index.js';

const at = (iso: string) => new Date(iso);

describe('部署保護', () => {
  it('沒有活動時可以部署', () => {
    expect(deployBlockReason([], at('2027-01-22T10:00:00+08:00'))).toBeNull();
  });

  it('有活動正在進行時擋下', () => {
    expect(deployBlockReason([{ status: 'live', eventDate: '2027-01-22', startsAt: null }], at('2027-01-23T03:00:00+08:00'))).not.toBeNull();
  });

  it('開始前 3 小時內擋下，3 小時又 1 分鐘前可以（開始時間不在活動日當天時也會看）', () => {
    const e = [{ status: 'checkin_open', eventDate: '2027-01-22', startsAt: at('2027-01-24T18:00:00+08:00') }];
    expect(deployBlockReason(e, at('2027-01-24T15:00:00+08:00'))).not.toBeNull();
    expect(deployBlockReason(e, at('2027-01-24T14:59:00+08:00'))).toBeNull();
  });

  it('沒填開始時間時，活動日整天（台北時間）都擋', () => {
    const e = [{ status: 'draft', eventDate: '2027-01-22', startsAt: null }];
    expect(deployBlockReason(e, at('2027-01-22T00:30:00+08:00'))).not.toBeNull();
    expect(deployBlockReason(e, at('2027-01-22T23:59:00+08:00'))).not.toBeNull();
    expect(deployBlockReason(e, at('2027-01-23T06:00:00+08:00'))).toBeNull();
    expect(deployBlockReason(e, at('2027-01-21T20:59:00+08:00'))).toBeNull();
  });

  it('已結束的活動不擋', () => {
    const e = [{ status: 'ended', eventDate: '2027-01-22', startsAt: null }];
    expect(deployBlockReason(e, at('2027-01-22T22:00:00+08:00'))).toBeNull();
  });

  it('有填開始時間，但活動日當天仍然整天不部署（兩個條件都要看）', () => {
    const e = [{ status: 'draft', eventDate: '2027-01-22', startsAt: at('2027-03-01T18:00:00+08:00') }];
    expect(deployBlockReason(e, at('2027-01-22T12:00:00+08:00'))).not.toBeNull();
  });

  it('跨午夜的活動，隔天清晨 6 點前仍然不部署', () => {
    const e = [{ status: 'checkin_open', eventDate: '2027-01-22', startsAt: null }];
    expect(deployBlockReason(e, at('2027-01-23T01:00:00+08:00'))).not.toBeNull();
    expect(deployBlockReason(e, at('2027-01-23T06:00:00+08:00'))).toBeNull();
  });
});
