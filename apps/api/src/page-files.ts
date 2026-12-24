// 後台、控台、賓客頁由離使用者最近的主機直接給，不進程式：程式在東京跑（wrangler.jsonc 的 placement），網頁跟著繞過去每次要多等 0.2 秒。
// 這裡產生靜態檔服務要的兩個檔（public/_headers、_redirects，不進版控）。安全標頭裡有登入服務的網址，每個環境不同，
// 所以本機啟動與每次部署時才產生（scripts/dev-env.mjs、scripts/ops/deploy.mjs）。
// 部署腳本用 Node 直接讀這個檔：不要 import 別的檔，也不要用要編譯才有的寫法（enum）。

/** 所有回應都要帶的安全標頭：進程式的由 app.ts 加，不進程式的寫在 _headers，同一份。 */
export function securityHeaders(supabaseUrl: string): Record<string, string> {
  let supabase = '';
  try {
    supabase = new URL(supabaseUrl).origin;
  } catch {
    // 設定漏了也不能讓所有頁面壞掉；只是登入會連不上
  }
  return {
    'content-security-policy': [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      `img-src 'self' data: blob: ${supabase}`,
      // blob：存在舞台電腦上的救場影片
      "media-src 'self' blob:",
      // 'self' 已涵蓋同源的 WebSocket（房間連線），不開放連到其他主機
      `connect-src 'self' ${supabase}`,
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "object-src 'none'",
    ].join('; '),
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'permissions-policy': 'camera=(self), microphone=(), geolocation=()',
  };
}

export const HSTS = 'max-age=31536000';

/** 三個前端自己會認的網址 → 它的網頁。沒列到的（打錯的網址）進程式處理。新增網址時要一起加 */
const PAGES: [string, string][] = [
  ['/app/platform', '/app/'], ['/app/cards/*', '/app/'],
  ['/live/console/*', '/live/'], ['/live/stage/*', '/live/'], ['/live/station/*', '/live/'],
  // 對應比真的檔案優先：/a/ 底下真的有的檔案要先寫，不然會被當成活動代碼。用到順序，不要排到後面
  ['/a/license.md', '/a/license.md'], ['/a/:code', '/a/'],
];

/** 產生 _headers 與 _redirects。找不到的檔案一律進程式，不會帶到這裡的「留一年」。 */
export function pageFiles(supabaseUrl: string): { _headers: string; _redirects: string } {
  // 後台、控台、賓客的頁面都不給搜尋引擎收錄
  const safe = Object.entries({ ...securityHeaders(supabaseUrl), 'strict-transport-security': HSTS });
  const page = [...safe, ['x-robots-tag', 'noindex']];
  // 檔名帶內容指紋：內容變了檔名就變，瀏覽器可以一直留著
  const forever = ['cache-control', 'public, max-age=31536000, immutable'];
  // 字型與官網圖片很少換，換了檔名也會變：留一個星期
  const week = [['cache-control', 'public, max-age=604800'], ['x-content-type-options', 'nosniff']];
  // 同一個標頭不能在兩條都符合的規則裡重複寫：會被接成一長串
  const rules: [string, string[][]][] = [
    ...['/app', '/live', '/a'].flatMap((r): [string, string[][]][] => [[r, page], [`${r}/*`, page], [`${r}/assets/*`, [forever]]]),
    ['/play/*', safe], ['/play/assets/*', [forever]],
    ['/fonts/*', week], ['/site/*', week],
  ];
  return {
    _headers: rules.map(([path, lines]) => `${path}\n${lines.map(([k, v]) => `  ${k}: ${v}\n`).join('')}`).join(''),
    _redirects: PAGES.map(([from, to]) => `${from} ${to} 200\n`).join(''),
  };
}
