import { describe, expect, it } from 'vitest';
import { authMessage, authProblem, NETWORK_MESSAGE } from '../src/auth-problem';

describe('登入的錯誤分類（審查回歸）', () => {
  it('沒連上、太頻繁、服務故障都不會說成驗證碼不對', () => {
    const wrong = '驗證碼不對或已過期，請重新輸入，或重寄一次。';
    expect(authProblem({})).toBe('offline');
    expect(authProblem({ status: 0 })).toBe('offline');
    expect(authMessage({ status: 0 }, wrong)).toBe(NETWORK_MESSAGE);
    expect(authMessage({ status: 429 }, wrong)).toContain('太頻繁');
    for (const status of [500, 502, 503, 504]) expect(authMessage({ status }, wrong)).toContain('登入服務暫時沒有回應');
    for (const status of [400, 401, 403, 422]) expect(authMessage({ status }, wrong)).toBe(wrong);
  });
});
