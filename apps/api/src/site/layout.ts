import { html, raw } from 'hono/html';
import { themeVars } from '@fafa/core/theme';
import { SHOTS } from './shots.js';
import { SITE_CSS } from './style.js';

// 官網與法務頁（T20，AC-PLT-10）：伺服器直接輸出完整的 HTML，不靠 JavaScript 也讀得到全部內容。
// 只有首頁（play）多載一支自己的程式，把示範換成能操作的。
// 只用 hono/html 的樣板：帶進去的值都會跳脫。

/** 對外的聯絡方式還沒決定時是 null，畫面照實說「還沒公布」。 */
export const CONTACT: { label: string; href: string } | null = null;
/** 法務頁經過審閱之前都標「草稿」；整個官網也先不給搜尋引擎收錄。 */
export const LEGAL_DRAFT = true;

export type Html = ReturnType<typeof html>;

export const cssVars = (vars: Record<string, string>) => Object.entries(vars).map(([k, v]) => `${k}:${v}`).join(';');

/**
 * 一張產品畫面（檔案由 scripts/site-shots.mjs 產生）。sizes：在頁面上佔多寬，瀏覽器照它挑檔案（只有一種寬度的圖不必寫）。
 * 寬高寫在標籤上，圖還沒到時版面不會跳動；都在首屏以下，捲到附近才載。
 */
export function shot(name: keyof typeof SHOTS, input: { alt: string; sizes?: string }): Html {
  const files = SHOTS[name];
  const { file, width, height } = files[0];
  return html`<img src="/site/${file}"${files.length > 1 ? html` srcset="${files.map((f) => `/site/${f.file} ${f.width}w`).join(', ')}" sizes="${input.sizes ?? '100vw'}"` : ''} width="${width}" height="${height}" alt="${input.alt}" loading="lazy" decoding="async">`;
}

export function page(input: { title: string; description: string; path: string; body: Html; play?: boolean }): Html {
  const nav: [string, string][] = [['/#price', '價格'], ['/guide', '快速上手'], ['/app/', '登入']];
  return html`<!doctype html>
<html lang="zh-Hant-TW">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${input.title}</title>
<meta name="description" content="${input.description}">
${LEGAL_DRAFT ? raw('<meta name="robots" content="noindex">') : ''}
<link rel="icon" href="data:,">
<style>:root{${raw(cssVars(themeVars('roundtable', null)))}}${raw(SITE_CSS)}</style>
${input.play ? raw('<script type="module" src="/play/site.js"></script>') : ''}
</head>
<body>
<a class="skip" href="#main">跳到內容</a>
<header class="top"><div class="wrap">
<a class="mark" href="/">發發互動</a>
<nav aria-label="主選單">${nav.map(([href, label]) => html`<a href="${href}"${input.path === href ? raw(' aria-current="page"') : ''}>${label}</a>`)}</nav>
</div></header>
<main id="main">${input.body}</main>
<footer class="foot"><div class="wrap">
<p><strong>發發互動 FaFa Live</strong><br>企業活動的報到、抽獎、現場問答</p>
<nav aria-label="頁尾"><a href="/terms">服務條款</a><a href="/privacy">隱私權政策</a><a href="/data-processing">個資委託處理說明</a><a href="/guide">快速上手</a></nav>
<p>聯絡我們：${CONTACT ? html`<a href="${CONTACT.href}">${CONTACT.label}</a>` : '聯絡方式還沒公布，正式開放前會放在這裡。'}</p>
</div></footer>
</body>
</html>`;
}
