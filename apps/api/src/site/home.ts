import { html } from 'hono/html';
import { ADDONS, AUTO_REVEAL_MAX, AUTO_REVEAL_MIN, EARLY_BIRD_END, EARLY_BIRD_RATE, GROUP_MIN, ntd, SELF_ORDER_MAX, TIERS, type TierKey } from '@fafa/core';
import { STAGE_IMAGE_LIMIT, THEME_LABELS, type Theme } from '@fafa/core/color';
import { page, shot, type Html } from './layout.js';

// 官網首頁。產品畫面都是實際畫面（scripts/site-shots.mjs 拍的），姓名、獎項、題目是虛構的。
// 寫到的功能與數字要和產品一致：價格與人數只從 core 的價格表來，開放的級距讀資料庫。

const LOOK_SHOT = { ticket: 'stage-draw', newspaper: 'stage-draw-newspaper', broadcast: 'stage-draw-broadcast' } as const;
const LOOK_NOTE: Record<Theme, string> = { roundtable: '從上往下看的宴會廳，賓客報到就入座', newspaper: '像報紙頭版，適合典禮感', broadcast: '像球賽轉播，深色場地最清楚', ticket: '像一張放大的摸彩券' };

const faq: [string, string][] = [
  ['賓客要裝 App 或加好友嗎？', '都不用。掃個人 QR 或現場的活動 QR，用手機瀏覽器就能參加。'],
  ['沒有智慧型手機的同事怎麼辦？', '報到站的工作人員可以用姓名或員工編號找人報到，抽獎一樣有份。只有手機作答的問答需要手機。'],
  ['眷屬或廠商沒有員工編號，怎麼自己報到？', '在名單的「驗證碼」欄替他們各填一組，6 到 20 個英文字母或數字。報到時輸入姓名和驗證碼就可以；忘記了就請報到站的工作人員用姓名找人。'],
  ['支援哪些手機和電腦？', 'iPhone 要 iOS 15 以上，Android 要 Chrome 100 以上。控台、舞台和後台請用電腦的 Chrome 或 Edge；報到站可以用手機或平板。'],
  ['得獎的人不在場可以重抽嗎？', '可以。揭曉後把那一筆作廢，再補抽一位。原本的紀錄會留著，並標明作廢原因。'],
  ['可以指定某個人得獎嗎？', '抽獎沒有這個功能。要指定請用「指定頒獎」，紀錄會標明不是抽出來的。'],
  ['會幫我們算中獎的稅嗎？', '不會。活動後可以匯出完整的中獎清冊，交給公司的會計處理。系統不收身分證字號。'],
  ['活動延期或取消怎麼辦？', '開通前可以取消，全額退款。開通後不退款，但在活動日前、開放報到前可以免費改期一次，最晚到原本活動日的一年後。'],
  ['活動結束後還看得到資料嗎？', '開通的活動可以用到活動日後第 7 天，之後只能查看與匯出。名單在活動日後 90 天自動刪除。'],
];

export function homePage(input: { open: ReadonlySet<TierKey>; now: number }): Html {
  const early = input.now < EARLY_BIRD_END;
  const anyOpen = TIERS.some((t) => input.open.has(t.key));
  const body = html`
<div class="hero"><div class="wrap">
<div class="pitch">
<h1><span>尾牙報到、抽獎、</span><span>問答，一次辦好</span></h1>
<p class="lead"><span>賓客用手機掃 QR 就能參加，不用裝 App。</span><span>會場網路斷了，也能把活動辦完。</span></p>
<div class="go"><a class="btn" href="/app/">免費試用</a><a href="#price">看價格</a></div>
</div>
<figure>
<div class="screen">${shot('stage-draw', { first: true, sizes: '(min-width:1160px) 1120px, calc(100vw - 40px)', alt: '大螢幕揭曉畫面：頭獎旅遊券，得獎者林志強，業務部，蓋上「得獎」的章' })}</div>
<figcaption>大螢幕揭曉的實際畫面。這一頁的圖都是系統的畫面，用虛構的姓名、獎項和活動拍的。</figcaption>
</figure>
</div></div>

<section class="band" aria-labelledby="guest"><div class="wrap">
<div class="intro"><h2 id="guest">賓客這一晚會看到什麼</h2><p>從進場到散場都是手機上的同一個頁面，不用重新登入。</p></div>
<ol class="night">
<li><div class="phone">${shot('phone-checkin', { alt: '手機畫面：已報到，林志強，你好，桌次 12，歡迎，請看大螢幕' })}</div>
<div class="say"><h3><span>進場：</span><span>掃 QR 報到</span></h3><p>掃完就知道坐哪一桌。大螢幕的歡迎牆同時更新到場人數。</p></div></li>
<li><div class="phone">${shot('phone-prize', { alt: '手機畫面：恭喜中獎，頭獎旅遊券，下面是兌獎 QR 和一行領獎說明「九點半前到舞台左側服務台領獎」' })}</div>
<div class="say"><h3><span>抽獎：</span><span>揭曉後</span><span>手機才通知</span></h3><p>大螢幕先揭曉，得獎的人手機上才出現兌獎 QR。去哪裡領、幾點前領，由你們寫一行放在下面。</p></div></li>
<li><div class="phone">${shot('phone-answer', { alt: '手機畫面：第 3 題，還剩 14 秒，A 十年、B 十五年、C 二十年、D 五年四個大按鈕' })}</div>
<div class="say"><h3><span>問答：</span><span>看大螢幕，</span><span>按手機</span></h3><p>題目在大螢幕上，手機只有答案鈕。答對而且越快，分數越高。</p></div></li>
</ol>
</div></section>

<section class="band paper" aria-labelledby="fair"><div class="wrap">
<div class="pair">
<div class="intro"><h2 id="fair">按下開始，結果就定了</h2><p>得獎者在動畫開始前由系統亂數決定。揭曉之前，畫面上不會顯示是誰，操作的人也看不到。取消、作廢、重抽都會再記一筆，原本的紀錄不會被改掉。</p>
<h3><span>等主持人喊，</span><span>或讓它自己揭曉</span></h3><p>事先設定的獎項，每一個都可以選自己按「揭曉」，或開始後 ${AUTO_REVEAL_MIN} 到 ${AUTO_REVEAL_MAX} 秒自動揭曉。主持人還沒準備好，按一下，這一輪就改成自己按。</p></div>
<div class="panel">${shot('console-draw', { alt: '控台的抽獎區：頭獎旅遊券第 1 輪，結果已經決定，還沒公布，這台電腦現在也看不到是誰；5 秒後自動揭曉，旁邊有「先不要自動揭曉」「揭曉」「整輪取消」三個按鈕' })}</div>
</div>
<figure>
<ol class="log">
<li><time>19:40</time><b>抽出頭獎 1 名</b><small>已報到、還沒中過獎的 286 人參加抽獎</small></li>
<li><time>19:41</time><b>揭曉：林志強</b><small>業務部</small></li>
<li><time>19:43</time><b>作廢：林志強</b><small>原因：不在場</small></li>
<li><time>19:44</time><b>重抽頭獎 1 名</b><small>標明是補抽，原本那一筆仍然保留</small></li>
</ol>
<figcaption>抽獎紀錄示意，內容是虛構的。活動後可以匯出整份稽核紀錄。</figcaption>
</figure>
</div></section>

<section class="band dark" aria-labelledby="quiz"><div class="wrap">
<div class="pair wide">
<div class="intro"><h2 id="quiz"><span>讓後面幾桌</span><span>也想搶答</span></h2><p>題庫可以用 Excel 匯入。每題公布答案後馬上看到排名，最後依序揭曉第三、第二、第一名。</p></div>
<div class="screen">${shot('stage-answer', { sizes: '(min-width:1160px) 690px, (min-width:760px) 60vw, calc(100vw - 40px)', alt: '大螢幕公布答案：第 3 題，公司成立至今幾年？正解是 B 十五年，180 人答對，佔 75%' })}</div>
</div>
<div class="two">
<div class="say"><div class="screen">${shot('stage-tables', { alt: '大螢幕的各桌平均分排行：第 1 桌 8421.3 分，第 2 桌 8053.9 分，第 3 桌 7686.5 分，主桌和第 5 桌在後面' })}</div>
<h3>不只比個人，也比哪一桌</h3><p>排行可以換成各桌或各部門的平均分，有 ${GROUP_MIN} 個人以上作答就列入。用平均算，人多的桌不會比較占便宜。</p></div>
<div class="say"><div class="screen">${shot('stage-award', { alt: '大螢幕公布問答冠軍獎：王小明、林怡君、陳冠宇三位，標明是問答頒獎，由總經理頒發' })}</div>
<h3>問答前幾名，直接頒獎</h3><p>結束後選要頒給前幾名，大螢幕馬上公布，得獎的人手機也會收到通知。中獎清冊會標明是競賽，不是抽出來的。</p></div>
</div>
</div></section>

<section class="band" aria-labelledby="offline"><div class="wrap">
<div class="intro"><h2 id="offline"><span>會場網路斷了，</span><span>照樣辦完</span></h2><p>活動前先把資料存到控台電腦和報到站。斷線時由現場的人決定要不要切換成離線，恢復連線後再把紀錄補傳回來。</p></div>
<div class="split">
<div><h3>沒有網路也能做</h3><ul><li>報到站掃碼、搜尋、現場新增</li><li>控台抽獎、作廢、重抽、領獎核銷</li><li>大螢幕揭曉，畫面和音效都在</li><li>以桌為單位的問答，由控台計分</li></ul></div>
<div><h3>要等網路恢復</h3><ul><li>賓客手機上的中獎通知</li><li>在報到站領獎（改到控台核銷）</li><li>用手機作答的個人問答</li><li>指定頒獎</li><li>接在另一台電腦上的大螢幕</li></ul></div>
</div>
</div></section>

<section class="band paper" aria-labelledby="look"><div class="wrap">
<div class="intro"><h2 id="look"><span>風格自己換，</span><span>換成你們公司的樣子</span></h2><p>每場活動自己選風格，再放上 logo、主色和背景圖，不另外收費。大螢幕、手機和報到站會一起換。</p></div>
<div class="looks">${(['ticket', 'newspaper', 'broadcast'] as const).map((t) => html`<figure>
<div class="screen">${shot(LOOK_SHOT[t], { sizes: '(min-width:1160px) 360px, (min-width:760px) 31vw, calc(100vw - 40px)', alt: `同一個揭曉畫面換成「${THEME_LABELS[t]}」風格` })}</div>
<figcaption><strong>${THEME_LABELS[t]}</strong>：${LOOK_NOTE[t]}</figcaption>
</figure>`)}</div>
</div></section>

<section class="band dark" aria-labelledby="own"><div class="wrap">
<div class="intro"><h2 id="own"><span>沒在抽獎的時候，</span><span>放你們的圖</span></h2><p>節目表、菜單、贊助商的圖先上傳好，每場最多 ${STAGE_IMAGE_LIMIT} 張。當天在控台按一下就換上大螢幕，整張都看得到，不會被裁掉。</p></div>
<div class="pair wide flip">
<div class="screen">${shot('stage-program', { alt: '大螢幕顯示主辦上傳的節目表：18:00 報到、自由入座，18:30 開場，一直到 20:30 大獎揭曉' })}</div>
<div class="panel">${shot('console-scenes', { alt: '控台的舞台場景區：待機、歡迎牆、抽獎、問答等按鈕，下面多一顆「節目表」，選中後小預覽顯示目前舞台是節目表' })}</div>
</div>
</div></section>

<section class="band" aria-labelledby="prepare"><div class="wrap">
<div class="intro"><h2 id="prepare">主辦要準備的事</h2></div>
<ol class="steps">
<li><h3>匯入名單</h3><p>下載範本填好再上傳。格式不對、重複的人，匯入前會逐列告訴你。</p></li>
<li><h3>設定獎項和題目</h3><p>每個獎項可以限定誰能抽，例如年資或部門。</p></li>
<li><h3>印座位卡</h3><p>每張有個人 QR。不想印也可以，現場掃活動 QR 再輸入員工編號和姓名。沒有員工編號的人，可以改用你們發的驗證碼。</p></li>
<li><h3>彩排一次</h3><p>彩排用的是另一份資料，跑完一鍵清掉，不會影響正式活動。</p></li>
</ol>
<p><a href="/guide">看完整的快速上手</a></p>
</div></section>

<section class="band paper" aria-labelledby="price"><div class="wrap">
<div class="intro"><h2 id="price">價格</h2><p>依名單人數計價，含稅，報到、抽獎、問答都包含。</p></div>
<div><table class="prices" data-testid="price-table">
<caption>每場活動的費用</caption>
<thead><tr><th scope="col">名單人數</th><th scope="col">每場</th><th scope="col">購買</th></tr></thead>
<tbody>${TIERS.map((t) => html`<tr data-tier="${t.key}" data-open="${String(input.open.has(t.key))}"><th scope="row">${t.label}</th><td><span class="num">${ntd(t.price)}</span></td><td>${input.open.has(t.key) ? '線上下單' : '請洽詢'}</td></tr>`)}</tbody>
</table></div>
<div class="terms">
${early ? html`<p><strong>2027 年 3 月 31 日前下單，場次費 ${String(EARLY_BIRD_RATE * 10)} 折。</strong>加購不打折。</p>` : ''}
<p>超過 ${SELF_ORDER_MAX.toLocaleString('en-US')} 人，或一年辦很多場，請與我們聯絡。${anyOpen ? '' : '目前還沒有開放線上下單的級距。'}</p>
<p>付款方式是匯款，確認入帳後開通。</p>
</div>
<div><table class="prices"><caption>需要人手時可以加購</caption>
<thead><tr><th scope="col">服務</th><th scope="col">每場</th></tr></thead>
<tbody>${ADDONS.map((a) => html`<tr><th scope="row">${a.label}</th><td><span class="num">${ntd(a.price)}</span></td></tr>`)}</tbody></table></div>
</div></section>

<section class="band" aria-labelledby="data"><div class="wrap">
<div class="intro"><h2 id="data">員工名單不會一直留著</h2></div>
<div class="split">
<div><h3>什麼時候刪</h3><ul><li>名單、報到、作答：活動日後 90 天自動刪除</li><li>中獎清冊：留到隔年 3 月 31 日，方便報稅</li><li>想提早刪，組織的擁有者隨時可以刪</li></ul></div>
<div><h3>誰看得到</h3><ul><li>你們組織的成員，和你發連結的報到站工作人員</li><li>我們的客服要你開啟支援模式才看得到，24 小時後自動關閉，每次查看都有紀錄</li><li>你委託我們代客設定或顧場時，負責的人員也看得到</li></ul></div>
</div>
<p><a href="/privacy">看隱私權政策</a></p>
</div></section>

<section class="band paper" aria-labelledby="faq"><div class="wrap">
<div class="intro"><h2 id="faq">常見問題</h2></div>
<div class="faq">${faq.map(([q, a]) => html`<details><summary>${q}</summary><p>${a}</p></details>`)}</div>
</div></section>

<section class="band end" aria-labelledby="try"><div class="wrap">
<div class="lift"><div class="ticket">
<div class="stub" aria-hidden="true"><span class="big">試用</span></div>
<div class="face"><h2 id="try"><span>先用 20 個人</span><span>試一次</span></h2>
<p>不用付費，三個功能都能用，大螢幕會標示「試用」。沒有開通的試用活動，30 天後自動刪除。</p>
<a class="btn dark" href="/app/">免費試用</a></div>
</div></div>
</div></section>`;
  return page({ title: '發發互動｜尾牙報到、抽獎、問答，一次辦好', description: '企業尾牙、春酒用的報到、抽獎、現場問答系統。賓客掃 QR 就能參加，不用裝 App；沒有網路也能辦完。20 人內免費試用。', path: '/', body });
}
