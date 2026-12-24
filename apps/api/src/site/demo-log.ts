import { html } from 'hono/html';

/** 抽獎紀錄的範例（首頁與「抽獎怎麼辦才公平」共用）。載得到程式時會換成能操作的（apps/site/src/hero.tsx 的 Log）。 */
export const drawLog = html`<ol class="log">
<li><time>19:40</time><b>抽出頭獎 1 名</b><small>286 人參加</small></li>
<li><time>19:41</time><b>揭曉：林志強</b><small>業務部</small></li>
<li><time>19:43</time><b>作廢：林志強</b><small>原因：不在場。原本那一筆還在</small></li>
<li><time>19:44</time><b>重抽頭獎 1 名</b><small>標明是補抽</small></li>
</ol>
<p class="hint">名字是虛構的。</p>`;
