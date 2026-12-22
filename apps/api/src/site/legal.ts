import { html } from 'hono/html';
import { LEGAL_DRAFT, page, type Html } from './layout.js';

// 法務頁草稿（AC-PLT-10）。內容照系統實際的做法寫；用詞與條款要等法務審閱（LEGAL_DRAFT）。
// 保存天數、支援模式時間要和程式一致，改了程式要一起改這裡（測試會比對天數）。

/** 刪除後，備份最多再保留幾天（資料庫服務商的備份週期）。 */
export const BACKUP_DAYS = 7;

const draft = () => (LEGAL_DRAFT ? html`<p class="draft" data-testid="legal-draft">草稿，待法務確認。這份內容還沒有生效，正式開放前會更新。</p>` : '');
const operator = '營運方（登記名稱、統一編號與地址待補）';

export function privacyPage(): Html {
  const body = html`<article class="doc"><div class="wrap">
<h1>隱私權政策</h1>
${draft()}
<p>這份政策說明發發互動怎麼處理兩種人的資料：辦活動的主辦方，以及參加活動的賓客。提供服務的是${operator}。</p>

<h2>誰決定怎麼用這些資料</h2>
<p>賓客名單由主辦方蒐集並上傳，用途也由主辦方決定；我們受主辦方委託處理。賓客想查詢、更正或刪除資料，請先找主辦方。主辦方自己的帳號與訂單資料，由我們負責。</p>

<h2>我們處理哪些資料</h2>
<table><thead><tr><th>對象</th><th>資料</th><th>用途</th></tr></thead><tbody>
<tr><th scope="row">主辦方</th><td>Email、組織名稱、訂單、匯款帳號末五碼、操作紀錄</td><td>登入、開通、對帳、查核操作</td></tr>
<tr><th scope="row">賓客</th><td>姓名、員工編號、部門、桌次、葷素，以及主辦方選擇匯入的到職日、身分類別、標籤與備註</td><td>報到、帶位、判斷抽獎資格</td></tr>
<tr><th scope="row">活動中產生</th><td>報到時間、中獎與領獎紀錄、問答作答與成績</td><td>進行活動、核銷獎項、匯出清冊</td></tr>
</tbody></table>
<p>我們不收身分證字號與居留證號。匯入名單時，系統會擋下看起來像這些號碼的欄位。</p>

<h2>資料放在哪裡</h2>
<ul>
<li>資料庫在 Supabase 位於日本東京的機房。</li>
<li>網站與活動中的即時連線由 Cloudflare 提供，資料可能經過它在全球各地的節點。</li>
<li>這代表資料會傳到台灣以外的地方。</li>
</ul>

<h2>資料留多久</h2>
<table><thead><tr><th>資料</th><th>保留時間</th></tr></thead><tbody>
<tr><th scope="row">名單、報到、作答</th><td>活動日後 90 天自動刪除</td></tr>
<tr><th scope="row">中獎清冊的姓名、員工編號、部門</th><td>活動隔年的 3 月 31 日</td></tr>
<tr><th scope="row">沒有開通的試用活動</th><td>建立後 30 天，整場刪除</td></tr>
<tr><th scope="row">訂單、操作紀錄</th><td>不含賓客姓名，為了對帳與查核會繼續保留</td></tr>
</tbody></table>
<p>主辦方組織的擁有者可以提早刪除。刪除後，資料庫的備份最多還會保留 ${String(BACKUP_DAYS)} 天，之後才會完全消失。</p>

<h2>現場裝置上的資料</h2>
<p>為了在沒有網路時繼續活動，控台電腦和報到站的瀏覽器會存一份活動資料。報到站存的是姓名、員工編號、部門、桌次與葷素。<strong>這些資料沒有加密；報到站的 PIN 只擋住畫面，不是加密。</strong>我們建議主辦方使用公司的裝置，活動結束後清除。</p>

<h2>我們的人員什麼時候看得到名單</h2>
<ul>
<li><strong>客服：</strong>平常看不到。組織的擁有者開啟支援模式後，24 小時內可以查看，每次查看都會留下紀錄，主辦方也查得到。</li>
<li><strong>代客設定、顧場等服務：</strong>主辦方委託我們代為操作時，負責的人員會接觸名單。主辦方可以隨時把他們移出組織。</li>
</ul>

<h2>瀏覽器裡存了什麼</h2>
<p>我們用瀏覽器的儲存空間記住登入狀態、你的報到身分與畫面設定，讓重新整理後不用重來。沒有廣告或跨網站追蹤。</p>

<h2>你的權利</h2>
<p>依個人資料保護法，你可以請求查詢、閱覽、取得複本、補充、更正、停止處理與刪除。賓客請向主辦方提出；主辦方的帳號資料請向我們提出。</p>
</div></article>`;
  return page({ title: '隱私權政策｜發發互動', description: '發發互動怎麼蒐集、保存與刪除主辦方和賓客的資料。', path: '/privacy', body });
}

export function termsPage(): Html {
  const body = html`<article class="doc"><div class="wrap">
<h1>服務條款</h1>
${draft()}
<p>這份條款是主辦方與${operator}之間，關於使用發發互動的約定。</p>

<h2>服務內容</h2>
<p>發發互動提供活動報到、抽獎與現場問答。各級距的人數與費用以下單時的訂單為準；加購的人力服務另外列在訂單上。</p>

<h2>試用</h2>
<ul><li>每場試用活動的名單最多 20 人，大螢幕會標示「試用」。</li><li>建立後 30 天沒有開通，整場活動會刪除，無法復原。</li></ul>

<h2>付款與開通</h2>
<ul><li>價格含稅，以每場活動計算。</li><li>匯款並回報末五碼後，我們確認入帳即開通。</li><li>開通後可以使用到活動日後第 7 天，之後只能查看與匯出。</li><li>改期、取消與退款：<strong>規則待補，正式開放前公布。</strong></li></ul>

<h2>主辦方要負責的事</h2>
<ul><li>確認自己有權蒐集並使用名單上的個人資料，並告知賓客。</li><li>不要上傳身分證字號、居留證號等不需要的資料。</li><li>保管好登入信箱、報到站連結與 PIN。</li><li>獎品的提供，以及中獎所得的申報與扣繳。</li><li>不利用本服務進行違法的活動。</li></ul>

<h2>抽獎</h2>
<ul><li>得獎者由系統亂數決定，在動畫開始前就已經產生。</li><li>系統沒有暗中指定得獎者的功能。「指定頒獎」是另外的功能，紀錄會標明不是抽出。</li><li>作廢與重抽都會保留原本的紀錄。</li></ul>

<h2>網路與離線</h2>
<p>會場網路、電腦與投影設備由主辦方準備。離線備援需要在活動前完成設定；沒有事先準備好時，斷線期間可能無法繼續。</p>

<h2>服務中斷與責任</h2>
<p>責任範圍、賠償上限與爭議處理：<strong>待法務確認。</strong></p>
</div></article>`;
  return page({ title: '服務條款｜發發互動', description: '使用發發互動的約定：試用、付款、開通期限與雙方責任。', path: '/terms', body });
}

export function dataProcessingPage(): Html {
  const body = html`<article class="doc"><div class="wrap">
<h1>個資委託處理說明</h1>
${draft()}
<p>主辦方上傳賓客名單時，就是委託${operator}處理這些個人資料。這一頁說明我們受託的範圍。</p>

<h2>委託範圍</h2>
<ul><li><strong>目的：</strong>辦理主辦方指定的那一場活動，包括報到、抽獎、問答與中獎清冊。</li><li><strong>資料：</strong>姓名、員工編號、部門、桌次、葷素與主辦方選擇匯入的欄位，以及活動中產生的紀錄。</li><li><strong>期間：</strong>從上傳到活動日後 90 天；中獎清冊到活動隔年 3 月 31 日。</li></ul>

<h2>我們承諾</h2>
<ul><li>只為了辦這場活動使用資料，不拿來行銷，也不提供給其他客戶。</li><li>不同組織的資料分開，彼此看不到。</li><li>客服只有在擁有者開啟支援模式後才能查看，並留下紀錄。</li><li>期限到了自動刪除，主辦方可以下載不含個資的刪除紀錄。</li><li>發生個資外洩時通知主辦方。<strong>通知時限待法務確認。</strong></li></ul>

<h2>再委託的服務商</h2>
<table><thead><tr><th>服務商</th><th>用途</th><th>位置</th></tr></thead><tbody>
<tr><th scope="row">Supabase</th><td>資料庫、登入、圖片</td><td>日本東京</td></tr>
<tr><th scope="row">Cloudflare</th><td>網站與即時連線</td><td>全球節點</td></tr>
</tbody></table>

<h2>主辦方的權利</h2>
<p>隨時可以匯出、更正或刪除名單。需要簽署書面的委託契約時，請與我們聯絡。</p>
</div></article>`;
  return page({ title: '個資委託處理說明｜發發互動', description: '主辦方委託發發互動處理賓客名單的範圍、期限與承諾。', path: '/data-processing', body });
}
