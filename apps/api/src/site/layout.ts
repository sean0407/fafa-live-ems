import { html, raw } from 'hono/html';
import { DEFAULT_SITE_STYLE, type SiteStyle } from '@fafa/core/site-style';
import { GUIDE_LINKS, LEGAL_DRAFT, type Site } from './seo.js';
import { SHARE, SHOTS } from './shots.js';
import { SITE_CSS, STYLES } from './style.js';

// 官網與法務頁（T20，AC-PLT-10）：伺服器直接輸出完整的 HTML，不靠 JavaScript 也讀得到全部內容。
// 首頁與指南（play）多載一支自己的程式，把示範換成能操作的。
// 只用 hono/html 的樣板：帶進去的值都會跳脫。

/** 對外的聯絡方式還沒決定時是 null，畫面照實說「還沒公布」。 */
export const CONTACT: { label: string; href: string } | null = null;
export { LEGAL_DRAFT };

export type Html = ReturnType<typeof html>;

/**
 * 一張產品畫面（檔案由 scripts/site-shots.mjs 產生）。sizes：在頁面上佔多寬，瀏覽器照它挑檔案（只有一種寬度的圖不必寫）。
 * 寬高寫在標籤上，圖還沒到時版面不會跳動；都在首屏以下，捲到附近才載。
 */
export function shot(name: keyof typeof SHOTS, input: { alt: string; sizes?: string }): Html {
  const files = SHOTS[name];
  const { file, width, height } = files[0];
  return html`<img src="/site/${file}"${files.length > 1 ? html` srcset="${files.map((f) => `/site/${f.file} ${f.width}w`).join(', ')}" sizes="${input.sizes ?? '100vw'}"` : ''} width="${width}" height="${height}" alt="${input.alt}" loading="lazy" decoding="async">`;
}

/** 網址打錯、或那一頁已經換掉。 */
export function notFoundPage(style?: SiteStyle): Html {
  return page({
    style,
    title: '找不到這一頁｜發發互動', description: '網址可能打錯了，或是那一頁已經換掉。', path: '',
    body: html`<div class="doc"><div class="wrap"><h1>這個座位沒有人</h1><p>找不到這一頁：網址可能打錯了，或是已經換掉。</p><p><a class="btn" href="/">回首頁</a></p><p>賓客要報到，請重新掃現場的 QR，或主辦單位給你的 QR。</p></div></div>`,
  });
}

export function page(input: { title: string; description: string; path: string; body: Html; play?: boolean; /** 沒有 site 的頁面（找不到這一頁）才要給 */ style?: SiteStyle | undefined; site?: Site | undefined; /** 結構化資料（JSON-LD，已經跳脫過） */ data?: string | undefined }): Html {
  const key = input.site?.style ?? input.style ?? DEFAULT_SITE_STYLE;
  const style = STYLES[key];
  const nav: [string, string][] = [[input.path === '/' ? '#price' : '/#price', '價格'], ['/guide', '快速上手'], ['/app/', '登入']];
  return html`<!doctype html>
<html lang="zh-Hant-TW" data-style="${key}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${input.title}</title>
<meta name="description" content="${input.description}">
${input.site?.index ? '' : raw('<meta name="robots" content="noindex">')}
${input.site ? html`<link rel="canonical" href="${input.site.origin}${input.path}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="發發互動">
<meta property="og:locale" content="zh_TW">
<meta property="og:url" content="${input.site.origin}${input.path}">
<meta property="og:title" content="${input.title}">
<meta property="og:description" content="${input.description}">
<meta property="og:image" content="${input.site.origin}/site/${SHARE.file}">
<meta property="og:image:width" content="${SHARE.width}">
<meta property="og:image:height" content="${SHARE.height}">
<meta property="og:image:alt" content="${SHARE.alt}">
<meta name="twitter:card" content="summary_large_image">` : ''}
<meta name="theme-color" content="${style.bar}">
<link rel="preload" href="${style.font}" as="font" type="font/woff2" crossorigin>
<link rel="icon" href="/site/icon.svg" type="image/svg+xml">
<style>${raw(style.vars + SITE_CSS + style.css)}</style>
${input.play && input.path === '/' ? raw('<script src="/play/early.js"></script>') : ''}
${input.play ? raw('<script type="module" src="/play/site.js"></script>') : ''}
${input.data ? raw(`<script type="application/ld+json">${input.data}</script>`) : ''}
</head>
<body${input.path === '/' ? raw(' class="hero-top"') : ''}>
<a class="skip" href="#main">跳到內容</a>
<header class="top"><div class="wrap">
<a class="mark" href="/">發發互動</a>
<nav aria-label="主選單">${nav.map(([href, label]) => html`<a href="${href}"${input.path === href ? raw(' aria-current="page"') : ''}>${label}</a>`)}</nav>
</div></header>
<main id="main">${input.body}</main>
<footer class="foot"><div class="wrap">
<p><strong>發發互動 FaFa Live</strong><br>企業尾牙、春酒的報到系統、大螢幕抽獎、現場問答</p>
<nav aria-label="頁尾"><a href="/terms">服務條款</a><a href="/privacy">隱私權政策</a><a href="/data-processing">個資委託處理說明</a><a href="/guide">快速上手</a></nav>
<nav class="guides" aria-label="尾牙指南">${GUIDE_LINKS.map(([href, label]) => html`<a href="${href}">${label}</a>`)}</nav>
<p>聯絡我們：${CONTACT ? html`<a href="${CONTACT.href}">${CONTACT.label}</a>` : '聯絡方式還沒公布，正式開放前會放在這裡。'}</p>
</div></footer>
</body>
</html>`;
}
