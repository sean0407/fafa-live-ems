import { describe, expect, it } from 'vitest';
import {
  normalizeForMatch,
  parsePersonalCode,
  signPersonalCode,
  signRoomToken,
  verifyPersonalCode,
  verifyRoomToken,
} from '../src/index.js';

const secret = new Uint8Array(32).fill(7);
const otherSecret = new Uint8Array(32).fill(8);

describe('個人碼', () => {
  it('簽出的碼驗得過，並回傳短編號', async () => {
    const code = await signPersonalCode(secret, 1234, 1);
    expect(code).toMatch(/^[0-9a-z]+-[A-Za-z0-9_-]{12}$/);
    expect(await verifyPersonalCode(secret, code, 1)).toBe(1234);
  });

  it('重新產生（版本加一）後舊碼失效', async () => {
    const old = await signPersonalCode(secret, 5, 1);
    expect(await verifyPersonalCode(secret, old, 2)).toBeNull();
  });

  it('別場活動的金鑰驗不過', async () => {
    const code = await signPersonalCode(secret, 5, 1);
    expect(await verifyPersonalCode(otherSecret, code, 1)).toBeNull();
  });

  it('改掉短編號就驗不過（不能冒用別人）', async () => {
    const code = await signPersonalCode(secret, 5, 1);
    const forged = '6' + code.slice(1);
    expect(await verifyPersonalCode(secret, forged, 1)).toBeNull();
  });

  it('格式不對的字串直接拒絕', () => {
    for (const bad of ['', 'abc', '5-short', '-AAAAAAAAAAAA', '0-AAAAAAAAAAAA', '5-AAAAAAAAAAAA-x']) {
      expect(parsePersonalCode(bad)).toBeNull();
    }
  });
});

describe('連線憑證', () => {
  it('驗得過、到期就失效', async () => {
    const token = await signRoomToken(secret, { e: 'ev1', r: 'console', x: 1000 });
    expect(await verifyRoomToken(secret, token, 999)).toEqual({ e: 'ev1', r: 'console', x: 1000 });
    expect(await verifyRoomToken(secret, token, 1000)).toBeNull();
  });

  it('竄改內容或用錯金鑰都驗不過', async () => {
    const token = await signRoomToken(secret, { e: 'ev1', r: 'stage', x: 1000 });
    expect(await verifyRoomToken(otherSecret, token, 1)).toBeNull();
    const [body, sig] = token.split('.');
    const tampered = btoa(JSON.stringify({ e: 'ev1', r: 'console', x: 1000 }))
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    expect(body).not.toBe(tampered);
    expect(await verifyRoomToken(secret, `${tampered}.${sig}`, 1)).toBeNull();
  });
});

describe('比對用的正規化', () => {
  it('忽略全形半形、大小寫與空白', () => {
    expect(normalizeForMatch('Ａ００１２')).toBe('a0012');
    expect(normalizeForMatch(' 王 小明 ')).toBe('王小明');
    expect(normalizeForMatch('E001')).toBe(normalizeForMatch('ｅ００１'));
  });

  it('開頭的 0 不會消失', () => {
    expect(normalizeForMatch('000123')).toBe('000123');
  });
});
