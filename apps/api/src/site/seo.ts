import { isListed, TIERS } from '@fafa/core';
import type { SiteStyle } from '@fafa/core/site-style';
import { SHARE } from './shots.js';

// 給搜尋引擎與分享預覽看的設定。規則：
// - 只有正式網域（部署時設 SITE_ORIGIN）而且法務頁審過之後才給收錄；staging、*.workers.dev、本機一律不收錄。
// - 不收錄的頁面用 noindex，不在 robots.txt 擋：擋了抓取，搜尋引擎就讀不到 noindex。
// - 可以被搜尋與引用，不給 AI 訓練（2026-12-23 定案）。

/** 法務頁經過審閱之前都標「草稿」；整個官網也先不給搜尋引擎收錄。 */
export const LEGAL_DRAFT = true;

export interface Site { /** 正式的網址，標準網址與分享圖都用它 */ origin: string; index: boolean; /** 平台管理員選的風格；沒給就用預設的 */ style?: SiteStyle }

export function siteAt(url: string, own: string | undefined, draft: boolean = LEGAL_DRAFT): Site {
  const here = new URL(url).origin;
  if (!own || !/^https:\/\/[a-z0-9.-]+$/.test(own)) return { origin: here, index: false };
  return { origin: own, index: !draft && here === own };
}

/** 指南的網址與連結名稱（內容在 articles.ts）。 */
export const GUIDE_LINKS = [['/guides/fair-draw', '抽獎怎麼辦才公平'], ['/guides/check-in', '報到怎麼不排隊'], ['/guides/quiz', '問答遊戲怎麼玩'], ['/guides/run-sheet', '當天流程表']] as const;
export type ArticlePath = (typeof GUIDE_LINKS)[number][0];

/** 官網的頁面：網站地圖、結尾多打一個斜線時的轉址都看這裡。 */
export const SITE_PATHS = ['/', '/guide', ...GUIDE_LINKS.map(([path]) => path), '/contact', '/terms', '/privacy', '/data-processing'] as const;

/** 只拿去訓練模型的爬蟲。搜尋與引用用的（OAI-SearchBot、Claude-SearchBot、PerplexityBot…）沒有列，照一般規則可以抓。 */
export const TRAINING_BOTS = ['GPTBot', 'ClaudeBot', 'Google-Extended', 'Applebot-Extended', 'CCBot', 'meta-externalagent', 'Bytespider'];

export function robotsTxt(site: Site): string {
  return ['User-agent: *', 'Allow: /', '', '# 不提供給 AI 訓練', ...TRAINING_BOTS.map((b) => `User-agent: ${b}`), 'Disallow: /', ...(site.index ? ['', `Sitemap: ${site.origin}/sitemap.xml`] : []), ''].join('\n');
}

export function sitemapXml(site: Site): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${SITE_PATHS.map((p) => `<url><loc>${site.origin}${p}</loc></url>`).join('\n')}\n</urlset>\n`;
}

/** 首頁的結構化資料：只寫頁面上看得到的（名稱、用途、價格）。沒有評分與評論就不寫。 */
export function homeData(site: Site): string {
  const prices = TIERS.filter(isListed).map((t) => t.price);
  const data = {
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'WebSite', '@id': `${site.origin}/#site`, url: `${site.origin}/`, name: '發發互動', alternateName: 'FaFa Live', inLanguage: 'zh-Hant-TW' },
      {
        '@type': 'SoftwareApplication', '@id': `${site.origin}/#app`, url: `${site.origin}/`, name: '發發互動 FaFa Live', applicationCategory: 'BusinessApplication', operatingSystem: 'Web', inLanguage: 'zh-Hant-TW',
        description: '企業尾牙、春酒用的報到、大螢幕抽獎與現場問答系統。',
        image: `${site.origin}/site/${SHARE.file}`,
        offers: { '@type': 'AggregateOffer', priceCurrency: 'TWD', lowPrice: Math.min(...prices), highPrice: Math.max(...prices), offerCount: prices.length },
      },
    ],
  };
  return inScript(data);
}

/** 寫在 <script> 裡：把 < 換掉，內容就不可能提早結束那個標籤 */
const inScript = (data: unknown) => JSON.stringify(data).replace(/</g, '\\u003c');

/** 指南的結構化資料：標題、說明、作者、更新日期都和頁面上看得到的一樣。 */
export function articleData(site: Site, a: { path: string; h1: string; description: string; updated: string }): string {
  const who = { '@type': 'Organization', name: '發發互動', url: `${site.origin}/` };
  return inScript({
    '@context': 'https://schema.org', '@type': 'Article', mainEntityOfPage: `${site.origin}${a.path}`, headline: a.h1, description: a.description,
    image: `${site.origin}/site/${SHARE.file}`, dateModified: a.updated, inLanguage: 'zh-Hant-TW', author: who, publisher: who,
  });
}

/** 這一次的回應能不能給搜尋引擎收錄：用 ?style= 預覽的外觀不收 */
export const indexable = (site: { index: boolean }, asked: string | undefined) => site.index && asked === undefined;
