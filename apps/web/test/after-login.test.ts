import { beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetPlace, rememberedPlace, rememberPlace, returnProblem, takeReturnProblem } from '../src/after-login';

const ID = '03ee007e-1c82-459b-a7a7-c4e42a19db0d';

describe('登入後回到原本要去的那一頁', () => {
  beforeEach(() => {
    const m = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => m.set(k, v), removeItem: (k: string) => m.delete(k) });
  });
  it('一小時內有效，用過就忘；不是活動的網址不記', () => {
    rememberPlace(`#event:${ID}:prizes`, 1000);
    expect(rememberedPlace(2000)).toMatchObject({ id: ID });
    expect(rememberedPlace(1000 + 3600_000)).toBeNull();
    forgetPlace();
    expect(rememberedPlace(2000)).toBeNull();
    rememberPlace(`#event:${ID}`, 1000);
    // 後來從一般的網址登入：舊的不留
    rememberPlace('#access_token=abc', 1500);
    expect(rememberedPlace(2000)).toBeNull();
  });
  it('從 Google 或登入信回來沒登入成功：說中文原因、網址清乾淨、原本要去的那一頁還在', () => {
    expect(returnProblem('#error=access_denied&error_description=The+user+denied')).toBe('Google 登入取消了。要再試一次，或改用 Email 登入。');
    expect(returnProblem('#error=access_denied&error_code=otp_expired')).toBe('登入連結過期或用過了，請重寄一次。');
    expect(returnProblem('#error=server_error&error_code=unexpected_failure')).toContain('Google 登入沒有完成');
    for (const h of ['', `#event:${ID}:prizes`, '#access_token=abc&refresh_token=x']) expect(returnProblem(h), h).toBe('');

    const replaceState = vi.fn();
    vi.stubGlobal('history', { replaceState });
    vi.stubGlobal('location', { hash: '#error=access_denied', pathname: '/app/' });
    rememberPlace(`#event:${ID}:prizes`);
    expect(takeReturnProblem()).toContain('取消');
    expect(replaceState).toHaveBeenLastCalledWith(null, '', `/app/#event:${ID}:prizes`);
    forgetPlace();
    takeReturnProblem();
    expect(replaceState).toHaveBeenLastCalledWith(null, '', '/app/');
    // 登入成功的網址不能動：登入套件還要讀
    replaceState.mockClear();
    vi.stubGlobal('location', { hash: '#access_token=abc', pathname: '/app/' });
    expect(takeReturnProblem()).toBe('');
    expect(replaceState).not.toHaveBeenCalled();
  });
  it('存的東西壞掉就當作沒有', () => {
    localStorage.setItem('fafa.after-login', '{"hash":"javascript:1","at":1}');
    expect(rememberedPlace(2)).toBeNull();
    localStorage.setItem('fafa.after-login', '不是 JSON');
    expect(rememberedPlace(2)).toBeNull();
  });
});
