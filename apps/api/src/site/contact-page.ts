import { html, raw } from 'hono/html';
import { LIMITS, type Draft, type Field } from '../inquiry.js';
import { page, type Html } from './layout.js';
import type { Site } from './seo.js';

// 線上洽詢（/contact）：一般的網頁表單，不開 JavaScript 也能填、能送。有錯時照原樣放回填過的內容。

export interface ContactState { ticket?: string; draft?: Draft; errors?: Partial<Record<Field, string>>; /** 整張表單的狀況（太忙、太快、送不出去） */ notice?: string; sent?: boolean; today?: string }

export function contactPage(site?: Site, s: ContactState = {}): Html {
  const draft = s.draft ?? {};
  const errors = s.errors ?? {};
  const wrong = Object.keys(errors) as Field[];
  const said = (f: Field) => (errors[f] ? html`<span class="wrong" id="${f}-wrong">${errors[f]}</span>` : '');
  const mark = (f: Field) => (errors[f] ? raw(` aria-invalid="true" aria-describedby="${f}-wrong"`) : '');
  const input = (f: Field, label: string, attrs: string, more: Html | string = '') => html`<div class="f"><label for="f-${f}">${label}</label>${more}<input id="f-${f}" name="${f}" value="${draft[f] ?? ''}"${raw(` ${attrs}`)}${mark(f)}>${said(f)}</div>`;
  const need = html`<b class="need">必填</b>`;
  const form = html`<h1>說說你的活動</h1>
<p>留下聯絡方式，我們會盡快回覆。只想先看看，可以直接<a href="/app/">免費試用</a>。</p>
${s.notice ? html`<p class="alert" role="alert" data-testid="contact-notice">${s.notice}</p>` : ''}
${wrong.length ? html`<p class="alert" role="alert" data-testid="contact-wrong">還有 ${String(wrong.length)} 個地方要改，還沒送出：${wrong.map((f, i) => html`${i ? '、' : ''}<a href="#f-${f}">${NAMES[f]}</a>`)}。</p>` : ''}
<form class="ask" method="post" action="/contact" novalidate data-testid="contact-form">
<input type="hidden" name="ticket" value="${s.ticket ?? ''}">
${input('name', '怎麼稱呼你', `required maxlength="${LIMITS.name}" autocomplete="name"`, need)}
<fieldset><legend>怎麼聯絡你<b class="need">至少填一個</b></legend>
${input('email', 'Email', `type="email" maxlength="${LIMITS.email}" autocomplete="email" autocapitalize="off" spellcheck="false"`)}
${input('phone', '電話', `type="tel" maxlength="${LIMITS.phone}" autocomplete="tel"`)}
</fieldset>
${input('people', '大約幾個人', 'required inputmode="numeric" maxlength="7" autocomplete="off" class="short"', need)}
${input('company', '公司或單位', `maxlength="${LIMITS.company}" autocomplete="organization"`)}
${input('date', '活動日期', `type="date"${s.today ? ` min="${s.today}"` : ''} max="2100-12-31" class="short"`)}
<div class="f"><label for="f-message">想問的事</label><textarea id="f-message" name="message" rows="5" maxlength="${String(LIMITS.message)}"${mark('message')}>
${draft.message ?? ''}</textarea>${said('message')}</div>
<div class="trap" aria-hidden="true"><label for="f-more">這一格請留空</label><input id="f-more" name="more" tabindex="-1" autocomplete="off"></div>
<div class="f"><label class="agree"><input type="checkbox" id="f-agree" name="agree" value="yes" required${draft.agree === 'yes' ? raw(' checked') : ''}${mark('agree')}><span>我同意你們用這些資料回覆我的洽詢</span></label>${said('agree')}
<p class="hint">這些資料只用來回覆你，不拿來行銷。談完結案就清掉，最久留 1 年；目前存在日本東京的資料庫。要查詢、更正或刪除，用這張表單告訴我們。沒有填必填的項目，我們就沒辦法回覆。詳細請看<a href="/privacy">隱私權政策</a>。</p></div>
<button class="btn" type="submit" data-testid="contact-send">送出</button>
</form>`;
  const done = html`<h1>收到了</h1>
<p class="answer" role="status" data-testid="contact-done">我們會盡快聯絡你。</p>
<p>等回覆的時候，可以先建立一場試用活動，名單最多 20 人。</p>
<p class="go"><a class="btn" href="/app/">免費試用</a><a class="btn ghost" href="/">回首頁</a></p>`;
  return page({
    title: '線上洽詢｜發發互動', description: '超過 300 人、一年多場，或想先問清楚？留下聯絡方式，我們會盡快回覆。', path: '/contact',
    body: html`<div class="doc"><div class="wrap">${s.sent ? done : form}</div></div>`, site,
  });
}

const NAMES: Record<Field, string> = { name: '稱呼', email: 'Email', phone: '電話', people: '人數', company: '公司', date: '活動日期', message: '想問的事', agree: '同意' };
