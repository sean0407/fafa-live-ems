import { html } from 'hono/html';
import { ADDON_SCOPE, ADDONS, AUTO_REVEAL_MAX, AUTO_REVEAL_MIN, EARLY_BIRD_END, EARLY_BIRD_RATE, GROUP_MIN, isListed, LISTED_MAX, ntd, PRICES_TENTATIVE, TIERS, type TierKey } from '@fafa/core';
import { DEFAULT_SITE_STYLE, SHOUTS } from '@fafa/core/site-style';
import { STAGE_IMAGE_LIMIT } from '@fafa/core/color';
import { OWN_LIMIT, TRACKS } from '@fafa/core/music';
import { OFFLINE_SCOPE } from '@fafa/core/offline-scope';
import { drawLog } from './demo-log.js';
import { page, shot, type Html } from './layout.js';
import { GUIDE_LINKS, homeData, type Site } from './seo.js';

// 官網首頁。三種風格（core 的 site-style）共用這一份內容，樣子在 style.ts，動畫在 apps/site/src/scenes。
// data-scene 的段落後面會露出那個風格的場景（宴會廳、摸彩箱、燈牆），場景跟著看到的段落和按下去的動作變。
// 看得懂的事用能操作的示範表達，文字只留標題和一句話；細節收在常見問題。
// data-play 的區塊載入 /play/site.js（apps/site）之後會換成能操作的；這裡輸出的是載不到程式時看到的文字與圖片，內容要各自完整。
// 圖片是實際畫面（scripts/site-shots.mjs 拍的），姓名、獎項、題目是虛構的。價格與人數只從 core 的價格表來，開放的級距讀資料庫。

const faq: [string, string][] = [
  ['賓客要裝 App 或加好友嗎？', '都不用。掃個人 QR 或現場的活動 QR，用手機瀏覽器就能參加。'],
  ['沒有智慧型手機的同事怎麼辦？', '報到站的工作人員可以用姓名或員工編號找人報到，抽獎一樣有份。只有手機作答的問答需要手機。'],
  ['沒有員工編號的人怎麼報到？', '眷屬、廠商這類的人，在名單的「驗證碼」欄替他們各填一組，6 到 20 個英文字母或數字。報到時輸入姓名和驗證碼就可以；忘記了就請報到站的工作人員用姓名找人。'],
  ['支援哪些手機和電腦？', 'iPhone 要 iOS 15 以上，Android 要 Chrome 100 以上。控台、舞台和後台請用電腦的 Chrome 或 Edge；報到站可以用手機或平板。'],
  ['一定要有人按「揭曉」嗎？', `不一定。每個獎項可以選自己按，或開始後 ${AUTO_REVEAL_MIN} 到 ${AUTO_REVEAL_MAX} 秒自動揭曉。主持人還沒準備好，按一下，這一輪就改成自己按。`],
  ['可以指定某個人得獎嗎？', '抽獎沒有這個功能。要指定請用「指定頒獎」，紀錄會標明不是抽出來的。活動後可以匯出整份稽核紀錄。'],
  ['問答可以比桌次、直接頒獎嗎？', `可以。排行能換成各桌或各部門的平均分，有 ${GROUP_MIN} 個人以上作答就列入，人多的桌不會比較占便宜。結束後選要頒給前幾名，大螢幕馬上公布，得獎的人手機也會收到通知；中獎清冊會標明是競賽，不是抽出來的。`],
  ['節目順序臨時要改怎麼辦？', '後台先排好整場流程，當天在控台一路按「下一步」。要換順序就拖拉，也可以跳過、臨時加碼抽獎；下一個畫面先在預覽看過，按了才上大螢幕。'],
  ['有背景音樂和音效嗎？', `內建 ${TRACKS.length} 首音樂，入場、抽獎、揭曉、頒獎都有，換畫面時會跟著換；倒數和揭曉也有音效。想放自己的歌，每場可以加 ${OWN_LIMIT} 首，歌曲的授權請自己確認。`],
  ['大螢幕可以放節目表嗎？', `可以，贊助商的圖也行，每場最多 ${STAGE_IMAGE_LIMIT} 張。先上傳好，當天在控台按一下就換上去，整張都看得到，不會被裁掉。`],
  ['網路斷了要做什麼？', '活動前先把資料存到控台電腦和報到站。斷線時由現場的人決定要不要切換成離線，恢復連線後再把紀錄補傳回來。'],
  ['會幫我們算中獎的稅嗎？', '不會。活動後可以匯出完整的中獎清冊，交給公司的會計處理。系統不收身分證字號。'],
  ['活動延期或取消怎麼辦？', '開通前可以取消，全額退款。開通後不退款，但在活動日前、開放報到前可以免費改期一次，最晚到原本活動日的一年後。'],
  ['你們的人看得到我們的名單嗎？', '客服要你開啟支援模式才看得到，24 小時後自動關閉，每次查看都有紀錄。你加購人員服務時，負責的人員也看得到。'],
];

/** 對照表的一格：有、沒有，或怎麼做 */
const cell = (v: boolean | string) => v === true ? html`<td><span aria-hidden="true">✓</span><span class="sr">有</span></td>`
  : v === false ? html`<td class="no"><span aria-hidden="true">－</span><span class="sr">沒有</span></td>` : html`<td>${v}</td>`;

export function homePage(input: { open: ReadonlySet<TierKey>; now: number; site?: Site }): Html {
  const style = input.site?.style ?? DEFAULT_SITE_STYLE;
  const early = input.now < EARLY_BIRD_END;
  const tentative = PRICES_TENTATIVE ? '，暫定價格' : '';
  const anyOpen = TIERS.some((t) => isListed(t) && input.open.has(t.key));
  const body = html`
<div class="hero" data-scene="hero"><div class="wrap">
<p class="shout" aria-hidden="true">${SHOUTS[style].map((x) => html`<span>${x}</span>`)}</p>
<div class="pitch">
<h1>尾牙報到、抽獎、問答，一次辦好</h1>
<p class="lead">賓客用手機掃 QR 就能玩，不用裝 App。</p>
<div class="go"><a class="btn" href="/app/">免費試用</a><div class="try" data-play="hero"><a class="btn alt" href="#show">看看大螢幕怎麼揭曉</a></div></div>
</div>
</div></div>

<section class="band" aria-labelledby="show"><div class="wrap">
<h2 id="show"><span>大螢幕和手機，</span><span>按按看</span></h2>
<div class="play" data-play="show">
<div class="screen">${shot('stage-draw', { sizes: '(min-width:1160px) 1120px, calc(100vw - 40px)', alt: '大螢幕揭曉畫面：頭獎旅遊券，得獎者林志強，業務部' })}</div>
<ol class="three">
<li>${shot('phone-checkin', { alt: '手機畫面：已報到，林志強，你好，桌次 12，歡迎，請看大螢幕' })}<p><b>報到</b>　掃 QR 就知道坐哪一桌。</p></li>
<li>${shot('phone-prize', { alt: '手機畫面：恭喜中獎，頭獎旅遊券，下面是兌獎 QR 和一行領獎說明' })}<p><b>抽獎</b>　大螢幕先揭曉，手機才通知。</p></li>
<li>${shot('phone-answer', { alt: '手機畫面：第 3 題，還剩 14 秒，A 十年、B 十五年、C 二十年、D 五年四個大按鈕' })}<p><b>問答</b>　答對而且越快，分數越高。</p></li>
</ol>
<p class="hint">內容是虛構的。</p>
</div>
</div></section>

<section class="band" data-scene="draw" aria-labelledby="fair"><div class="wrap">
<div class="intro"><h2 id="fair"><span>按下開始，</span><span>結果就定了</span></h2><p>動畫開始前就用亂數選好，揭曉前操作的人也看不到。作廢、重抽都再記一筆，原本的改不掉。</p></div>
<div class="play" data-play="log">
${drawLog}
</div>
</div></section>

<section class="band looks-band" aria-labelledby="look"><div class="wrap">
<h2 id="look"><span>換成你們</span><span>公司的樣子</span></h2>
<div class="play" data-play="look">
<div class="looks">
<div class="screen">${shot('stage-draw-ticket', { alt: '同一個揭曉畫面換成「摸彩券」風格' })}</div>
<div class="screen">${shot('stage-draw-newspaper', { alt: '同一個揭曉畫面換成「號外」風格' })}</div>
<div class="screen">${shot('stage-draw-broadcast', { alt: '同一個揭曉畫面換成「轉播」風格' })}</div>
</div>
</div>
<p class="after">出場頁、${TRACKS.length} 首內建音樂、背景圖都不加價。</p>
</div></section>

<section class="band net" data-scene="offline" aria-labelledby="offline"><div class="wrap">
<div class="intro"><h2 id="offline"><span>會場網路斷了，</span><span>照樣辦完</span></h2><p>活動前先存好資料，斷線時按「切換離線」。</p></div>
<div class="play" data-play="offline">
<ul class="works">${OFFLINE_SCOPE.map(([what, works]) => html`<li data-ok="${String(works)}"><b>${what}</b><span>${works ? '照樣能用' : '等網路恢復'}</span></li>`)}</ul>
</div>
</div></section>

<section class="band cost" data-scene="price" aria-labelledby="price"><div class="wrap">
<h2 id="price">你們幾個人？</h2>
<div class="play" data-play="price" data-open="${[...input.open].join(' ')}">
<p class="from"><strong>${ntd(TIERS[0]!.price)}</strong> 起，每場，含稅${tentative}。報到、抽獎、問答都包含。</p>
</div>
<div class="terms">
${early ? html`<p><strong>2027 年 3 月 31 日前下單，場次費 ${String(EARLY_BIRD_RATE * 10)} 折。</strong>加購不打折。</p>` : ''}
<p>匯款入帳後開通。超過 ${String(LISTED_MAX)} 人或一年多場，<a href="/contact">客製洽談</a>。${anyOpen ? '' : '目前還沒有開放線上下單。'}</p>
</div>
<details class="fold"><summary>看全部價格與加購</summary>
<table class="prices" data-testid="price-table">
<caption>每場活動的費用，依名單人數，含稅${tentative}</caption>
<thead><tr><th scope="col">名單人數</th><th scope="col">每場</th><th scope="col">購買</th></tr></thead>
<tbody>${TIERS.filter(isListed).map((t) => html`<tr data-tier="${t.key}" data-open="${String(input.open.has(t.key))}"><th scope="row">${t.label}</th><td>${ntd(t.price)}</td><td>${input.open.has(t.key) ? '線上下單' : html`<a href="/contact?people=${String(t.max)}">請洽詢</a>`}</td></tr>`)}
<tr data-tier="custom"><th scope="row">超過 ${String(LISTED_MAX)} 人</th><td colspan="2"><a href="/contact">客製洽談</a></td></tr></tbody>
</table>
<table class="scope" data-testid="addon-scope">
<caption>加購：我們的人員幫你做什麼，含稅${tentative}</caption>
<thead><tr><td></td>${ADDONS.map((a) => html`<th scope="col">${a.short.slice(0, 2)}<wbr>${a.short.slice(2)}</th>`)}</tr></thead>
<tbody>${ADDON_SCOPE.map((r) => html`<tr><th scope="row">${r.task}</th>${ADDONS.map((a) => cell(r.by[a.key]))}</tr>`)}
<tr class="fee"><th scope="row">每場（NT$）</th>${ADDONS.map((a) => html`<td>${a.price.toLocaleString('en-US')}</td>`)}</tr></tbody>
</table>
<p>以活動進行 3 小時估算。不含會場的網路、電腦、投影與其他設備，也不含主持；到場的交通費另計。我們的人員要由你加入組織才能協助。下單前請先確認檔期。</p>
</details>
</div></section>

<section class="band data" aria-labelledby="data"><div class="wrap">
<h2 id="data">資料留到哪一天</h2>
<div class="play" data-play="keep">
<ol class="keep">
<li><b>活動日後 7 天內</b><span>都能操作，之後只能查看與匯出</span></li>
<li><b>活動日後 90 天</b><span>名單、報到、作答自動刪除</span></li>
<li><b>隔年 3 月 31 日</b><span>中獎清冊留到這天，方便報稅</span></li>
</ol>
</div>
<p>組織擁有者隨時能刪。名單只有組織成員和報到站人員看得到；你開啟支援模式或委託我們時，還有我們的人員。<a href="/privacy">隱私權政策</a></p>
</div></section>

<section class="band prep" aria-labelledby="prepare"><div class="wrap">
<h2 id="prepare">主辦要準備的事</h2>
<ol class="steps">
<li><b>匯入名單</b><span>用 Excel 範本，有錯會標出來</span></li>
<li><b>設定獎項和題目</b><span>可限定年資或部門</span></li>
<li><b>印座位卡</b><span>不印也行，現場掃 QR</span></li>
<li><b>彩排一次</b><span>不影響正式活動</span></li>
</ol>
<ul class="also"><li><a href="/guide">快速上手</a></li>${GUIDE_LINKS.map(([href, label]) => html`<li><a href="${href}">${label}</a></li>`)}</ul>
</div></section>

<section class="band asks" aria-labelledby="faq"><div class="wrap">
<h2 id="faq">常見問題</h2>
<div class="faq">${faq.map(([q, a]) => html`<details><summary>${q}</summary><p>${a}</p></details>`)}</div>
</div></section>

<section class="end" data-scene="end" aria-labelledby="try"><div class="wrap">
<h2 id="try"><span>先用 20 個人</span><span>試一次</span></h2>
<div class="last">
<p>大螢幕會標示「試用」，30 天後自動刪除。</p>
<a class="btn" href="/app/">免費試用</a>
</div>
</div></section>`;
  return page({
    title: '尾牙報到、抽獎、問答系統｜發發互動',
    description: `尾牙、春酒用的報到系統、大螢幕抽獎和現場問答遊戲。賓客掃 QR 就能參加，不用裝 App；網路斷了也能辦完。每場 ${ntd(TIERS[0]!.price)} 起${tentative}，20 人內免費試用。`,
    path: '/', body, play: true, site: input.site, data: input.site && homeData(input.site),
  });
}
