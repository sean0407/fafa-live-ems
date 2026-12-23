import { beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetPlace, rememberedPlace, rememberPlace } from '../src/after-login';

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
  it('存的東西壞掉就當作沒有', () => {
    localStorage.setItem('fafa.after-login', '{"hash":"javascript:1","at":1}');
    expect(rememberedPlace(2)).toBeNull();
    localStorage.setItem('fafa.after-login', '不是 JSON');
    expect(rememberedPlace(2)).toBeNull();
  });
});
