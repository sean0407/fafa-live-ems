import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { hyperdriveMatches, loadStaging, parseStaging, stagingWranglerConfig } from '../staging-config.mjs';

const good = { environment: 'staging', url: 'https://demo.example.test', accountId: 'acc', hyperdriveId: 'ab'.repeat(16), supabaseRef: 'abcref' };

describe('測試環境設定檔', () => {
  const before = process.env.FAFA_STAGING_CONFIG;
  let dir = '';
  afterEach(() => {
    if (before === undefined) delete process.env.FAFA_STAGING_CONFIG; else process.env.FAFA_STAGING_CONFIG = before;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = '';
  });

  it('欄位齊全才收；範例檔、少欄位、網址不是 https 都停', () => {
    expect(parseStaging(JSON.stringify(good))).toMatchObject(good);
    expect(() => parseStaging(readFileSync(new URL('../staging.example.json', import.meta.url), 'utf8'))).toThrow(/少了 url/);
    expect(() => parseStaging(JSON.stringify({ ...good, accountId: '' }))).toThrow(/少了 accountId/);
    expect(() => parseStaging(JSON.stringify({ ...good, url: 'http://demo.example.test' }))).toThrow(/https/);
    expect(() => parseStaging(JSON.stringify({ ...good, environment: 'production' }))).toThrow(/只能用在測試環境/);
    expect(() => parseStaging(JSON.stringify({ ...good, environment: undefined }))).toThrow(/只能用在測試環境/);
    expect(() => parseStaging(JSON.stringify({ ...good, hyperdriveId: '0'.repeat(32) }))).toThrow(/hyperdriveId/);
    expect(() => parseStaging('不是 JSON')).toThrow(/JSON/);
  });

  it('Hyperdrive 要真的連到設定檔寫的專案', () => {
    const host = 'aws-1-ap-northeast-1.pooler.supabase.com';
    expect(hyperdriveMatches({ host, user: 'fafa_app.abcref' }, 'abcref')).toBe(true);
    expect(hyperdriveMatches({ host, user: 'fafa_app.other' }, 'abcref')).toBe(false);
    expect(hyperdriveMatches({ host: 'db.example.test', user: 'fafa_app.abcref' }, 'abcref')).toBe(false);
    expect(hyperdriveMatches(undefined, 'abcref')).toBe(false);
  });

  it('真的 wrangler.jsonc 換得到代號；沒有佔位代號就停', () => {
    const out = stagingWranglerConfig(readFileSync(new URL('../../apps/api/wrangler.jsonc', import.meta.url), 'utf8'), good.hyperdriveId);
    expect(out).toContain(`"id": "${good.hyperdriveId}"`);
    expect(out).not.toContain('0'.repeat(32));
    expect(() => stagingWranglerConfig('{}', good.hyperdriveId)).toThrow(/佔位代號/);
  });

  it('金鑰從設定檔指的檔案讀；讀不到時只說名稱', () => {
    dir = mkdtempSync(join(tmpdir(), 'fafa-staging-'));
    writeFileSync(join(dir, 'token.txt'), 'abc\n');
    writeFileSync(join(dir, 'staging.json'), JSON.stringify({ ...good, secretFiles: { cloudflareToken: 'token.txt', roomSecret: 'none.txt' } }));
    process.env.FAFA_STAGING_CONFIG = join(dir, 'staging.json');
    const staging = loadStaging();
    expect(staging.secret('cloudflareToken')).toBe('abc');
    expect(() => staging.secret('roomSecret')).toThrow('讀不到金鑰檔：roomSecret。');
    expect(() => staging.secret('dbPassword')).toThrow(/少了 dbPassword/);
  });
});
