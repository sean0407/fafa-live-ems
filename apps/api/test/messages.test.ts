import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { OFFLINE_ERRORS, TABLE_FILE_MESSAGES } from '@fafa/core';
import { NO_EVENT, RULE_ERRORS } from '../src/messages.js';

// AC-UXD-06：錯誤訊息都是繁體中文白話，說發生什麼事、現在該怎麼做，不出現程式的錯誤碼。不需要資料庫。

/** 有告訴使用者下一步（只說限制不算）。 */
const NEXT_STEP = /請|不用|可以先|改用/;
/** 看得懂的英文：產品名稱、檔案格式、單位。其他英文字多半是漏出來的錯誤碼。 */
const KNOWN = /Email|QR|PIN|Excel|CSV|PNG|JPEG|WebP|MB|KB|xlsx?|csv|N\/A|0C5A47/g;

function check(name: string, text: string): string[] {
  const out: string[] = [];
  if (!NEXT_STEP.test(text)) out.push(`${name}：沒說該怎麼做｜${text}`);
  if (/[A-Za-z_]{2,}/.test(text.replace(KNOWN, ''))) out.push(`${name}：有程式的字｜${text}`);
  if (!/[。）]$/.test(text)) out.push(`${name}：沒有句號｜${text}`);
  return out;
}

describe('錯誤訊息（AC-UXD-06）', () => {
  it('伺服器的規則錯誤：每一則都說該怎麼做，沒有錯誤碼', () => {
    expect(Object.entries(RULE_ERRORS).flatMap(([k, [text]]) => check(k, text))).toEqual([]);
    expect(check('NO_EVENT', NO_EVENT)).toEqual([]);
  });

  it('人數滿了：已經開通的不能自己換級距，所以是請他聯絡我們，不叫他開通更大的', () => {
    const [text] = RULE_ERRORS.roster_limit!;
    expect(text).toContain('已經開通、要提高上限，請聯絡我們');
    expect(text).not.toMatch(/開通更大|升級/);
  });

  it('離線時控台用的那一份也一樣', () => {
    expect(Object.entries(OFFLINE_ERRORS).flatMap(([k, text]) => check(k, text))).toEqual([]);
  });

  it('讀檔失敗的訊息也一樣', () => {
    expect(Object.entries(TABLE_FILE_MESSAGES).flatMap(([k, text]) => check(k, text))).toEqual([]);
  });

  it('直接寫在 API 裡的訊息也一樣', () => {
    const src = readFileSync(new URL('../src/app.ts', import.meta.url), 'utf8');
    // 反引號的（帶數字的 PIN、次數限制）把 ${…} 換成數字再檢查
    const inline = [...src.matchAll(/\b(?:err\(|error: )(['`])((?:(?!\1).)+)\1/g)].map((m) => m[2]!)
      // 「第 N 題：＋題目檢查的說明」整句由 core 的 quiz.ts 給
      .filter((t) => !t.endsWith('：${r.error}'))
      .map((t) => t.replace(/\$\{[^}]*\}/g, '5'));
    expect(inline.length).toBeGreaterThan(30);
    expect([...new Set(inline)].flatMap((text) => check('app.ts', text))).toEqual([]);
  });

  it('瀏覽器的英文錯誤不會直接顯示：後台、控台、報到站、手機打 API 都有自己的斷線訊息', () => {
    for (const [file, call] of [
      ['apps/web/src/supabase.ts', 'netFetch'], ['apps/live/src/token.ts', 'netFetch'],
      ['apps/live/src/station-api.ts', 'NETWORK'], ['apps/attendee/src/main.tsx', '網路不穩'],
    ] as const) {
      const src = readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8');
      expect(src, file).toContain(call);
    }
  });
});
