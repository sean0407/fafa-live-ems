import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { auditActionLabel, AUDIT_ACTIONS } from '../../../packages/core/src/audit.js';

// 操作紀錄每一種動作都要有中文名稱：從寫入 audit_log 的程式把代碼找出來比對，新增動作忘了補名稱就會擋下。
const root = new URL('../../../', import.meta.url);
const files = (dir: string, ext: string) => readdirSync(new URL(dir, root)).filter((f) => f.endsWith(ext)).map((f) => ({ f, text: readFileSync(new URL(dir + f, root), 'utf8') }));
const CODE = /'([a-z_]+\.[a-z_]+)'/g;
const CODES_IN = /'[a-z_]+\.[a-z_]+'/;

/** 寫在「新增紀錄」那一句裡的代碼；代碼由參數帶進來的 audit_write 另外看它收哪些 */
function written(): Set<string> {
  const codes = new Set<string>();
  const add = (text: string) => { for (const c of text.matchAll(CODE)) codes.add(c[1]!); };
  for (const { f, text } of [...files('supabase/migrations/', '.sql'), ...files('apps/api/src/', '.ts'), ...files('scripts/', '.mjs')]) {
    for (const m of text.matchAll(/insert into (?:public\.)?audit_log\b[^;]*;?/gi)) {
      add(m[0]);
      if (!CODES_IN.test(m[0]) && !/p_action|a\.action/.test(m[0])) throw new Error(`${f}：看不出這一筆操作紀錄的代碼：${m[0].slice(0, 200)}`);
    }
    for (const m of text.matchAll(/p_action not in \(([^)]*)\)/g)) add(m[1]!);
  }
  return codes;
}

describe('操作紀錄的動作名稱', () => {
  const codes = written();
  it('寫得進操作紀錄的代碼都有中文名稱', () => {
    expect(codes.size).toBeGreaterThan(60);
    expect([...codes].filter((c) => !/[\u4e00-\u9fff]/.test(auditActionLabel(c))).sort()).toEqual([]);
  });
  it('沒有兩種動作用同一個名稱', () => {
    const names = Object.values(AUDIT_ACTIONS);
    expect(names.filter((n, i) => names.indexOf(n) !== i)).toEqual([]);
  });
});
