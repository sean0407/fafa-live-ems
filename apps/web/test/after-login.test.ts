import { beforeEach, describe, expect, it, vi } from 'vitest';
import { askedMail, forgetPlace, rememberedPlace, rememberMail, rememberPlace, LOGIN_FAILED, readReturn, takeReturn } from '../src/after-login';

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
  it('從 Google 或登入信回來：分得出代碼、憑證與沒成功；原因放在 ? 或 # 後面都認得，不亂猜是誰的問題', () => {
    for (const [s, h] of [['?error=access_denied&error_description=x', ''], ['', '#error=access_denied&error_description=x'], ['', '#error=server_error&error_code=unexpected_failure']] as const) expect(readReturn(s, h)).toEqual({ problem: LOGIN_FAILED });
    expect(readReturn('', '#error=access_denied&error_code=otp_expired').problem).toContain('登入連結過期');
    expect(readReturn('', '#error=access_denied&error_code=user_banned').problem).toContain('停用');
    expect(readReturn('?code=abc&sb_flow_id=flow12345', '')).toEqual({ problem: '', code: 'abc', flowId: 'flow12345' });
    expect(readReturn('', '#access_token=a&refresh_token=r&provider_token=p')).toEqual({ problem: '', tokens: { access_token: 'a', refresh_token: 'r' } });
    for (const h of ['', `#event:${ID}:prizes`]) expect(readReturn('', h), h).toEqual({ problem: '' });
    // 缺一半或放錯位置：不拿來登入，但要當成沒成功（網址才會清掉）
    for (const [s, h] of [['', '#access_token=a'], ['', '#refresh_token=r'], ['', '#provider_token=p'], ['?access_token=a&refresh_token=r', ''], ['?access_token=a', '#refresh_token=r'], ['?code=', ''], ['', '#code=abc']] as const) expect(readReturn(s, h), s + h).toEqual({ problem: LOGIN_FAILED });
  });
  it('拿過就把網址清乾淨，換回原本要去的那一頁；一般的網址不動', () => {
    const replaceState = vi.fn();
    vi.stubGlobal('history', { replaceState });
    rememberPlace(`#event:${ID}:prizes`);
    for (const [search, hash] of [['?code=abc', ''], ['?error=access_denied', '#error=access_denied'], ['', '#access_token=a&refresh_token=r']]) {
      vi.stubGlobal('location', { search, hash, pathname: '/app/' });
      takeReturn();
      expect(replaceState).toHaveBeenLastCalledWith(null, '', `/app/#event:${ID}:prizes`);
    }
    forgetPlace();
    takeReturn();
    expect(replaceState).toHaveBeenLastCalledWith(null, '', '/app/');
    replaceState.mockClear();
    vi.stubGlobal('location', { search: '', hash: `#event:${ID}`, pathname: '/app/' });
    takeReturn();
    expect(replaceState).not.toHaveBeenCalled();
  });
  it('登入信是不是這個瀏覽器要的：大小寫與空白不算差別，一小時內有效', () => {
    expect(askedMail('host@example.test', 1000)).toBe(false);
    rememberMail(' Host@Example.test ', 1000);
    expect(askedMail('host@example.test', 2000)).toBe(true);
    expect(askedMail('other@example.test', 2000)).toBe(false);
    expect(askedMail('host@example.test', 1000 + 3600_000)).toBe(false);
  });
  it('存的東西壞掉就當作沒有', () => {
    localStorage.setItem('fafa.after-login', '{"hash":"javascript:1","at":1}');
    expect(rememberedPlace(2)).toBeNull();
    localStorage.setItem('fafa.after-login', '不是 JSON');
    expect(rememberedPlace(2)).toBeNull();
  });
});
