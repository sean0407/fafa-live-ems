// 本機目標（--target local）用 psql 跑 SQL：把會回傳資料列的查詢包成一個 JSON 陣列，再讀回來。

/** 會回傳資料列（select 或有 returning）就包成 jsonb 陣列；jsonb 的輸出在同一行（json_agg 在多列之間會換行）。 */
export function wrapQuery(query) {
  const q = query.replace(/;\s*$/, '');
  const returnsRows = /^\s*(select|with)\b/i.test(q) || /\breturning\b/i.test(q);
  return { sql: returnsRows ? `with t as (${q}) select coalesce(jsonb_agg(t), '[]'::jsonb) from t` : q, returnsRows };
}

/** psql -At 的輸出：最後一行是 JSON 陣列（前面可能有 insert 之類的狀態行）。 */
export function parseOutput(out) {
  const lines = out.trim().split('\n');
  return JSON.parse(lines[lines.length - 1]);
}
