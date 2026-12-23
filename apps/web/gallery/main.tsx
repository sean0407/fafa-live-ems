// 後台、控台、報到站共用元件的總覽（只給測試與開發看，不會打包進正式的檔案）：同一頁看得到每個元件的每種狀態。
// e2e/t31-components.spec.ts 會開這一頁，量對比、尺寸與回饋，並存截圖。滑過、按下、鍵盤焦點三種狀態由測試強制打開（data-force）。
// 網址參數：theme（四種風格）、mode（admin 後台／tool 控台與報到站）。新的共用元件要加進來。
import '@fafa/ui/base.css';
import '@fafa/ui/fonts.css';
import '../src/admin.css';
import type { CSSProperties, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { whilePressed } from '@fafa/ui/pending';
import { THEMES, THEME_LABELS } from '@fafa/core';
import { applyTheme } from '@fafa/core/theme-apply';
import { Help } from '../src/Help';

const q = new URLSearchParams(location.search);
applyTheme(document.documentElement, q.get('theme'), null, q.get('mode') === 'tool' ? 'tool' : 'admin');

const STATES = [['', '一般'], ['hover', '滑過'], ['active', '按下'], ['focus-visible', '鍵盤焦點'], ['disabled', '停用'], ['busy', '處理中']] as const;
const force = (s: string) => ({ ...(s && s !== 'disabled' && s !== 'busy' ? { 'data-force': s } : {}), ...(s === 'disabled' || s === 'busy' ? { disabled: true } : {}), ...(s === 'busy' ? { 'aria-busy': true } : {}) });

const Block = ({ name, children }: { name: string; children: ReactNode }) => <section className="card stack" data-block={name}><h2 style={{ margin: 0, fontSize: 20 }}>{name}</h2>{children}</section>;
const States = ({ kind, children }: { kind: string; children: (props: object, label: string) => ReactNode }) => (
  <div className="gal-row" data-kind={kind}>{STATES.map(([s, label]) => <div key={s} data-state-name={s || 'normal'}>{children(force(s), label)}</div>)}</div>
);
const seat = (x: number) => ({ position: 'static', width: 116, translate: 'none', '--x': x, '--y': 0 }) as CSSProperties;

function Gallery() {
  return (
    <main className="adm-body stack" style={{ maxWidth: 1240 }}>
      <style>{'.gal-row{display:grid;grid-template-columns:repeat(auto-fill,minmax(132px,1fr));gap:14px;align-items:center}.gal-row button{max-width:100%}'}</style>
      <h1 style={{ margin: 0 }}>元件總覽</h1>
      <Block name="按鈕">
        <States kind="primary">{(p, l) => <button className="primary" {...p}>{l}</button>}</States>
        <States kind="button">{(p, l) => <button {...p}>{l}</button>}</States>
        <States kind="danger">{(p, l) => <button className="danger" {...p}>{l}</button>}</States>
        <div className="adm" style={{ minHeight: 0, display: 'block' }}><States kind="quiet">{(p, l) => <button className="quiet" {...p}>{l}</button>}</States>
          <States kind="seg">{(p, l) => <div className="seg"><button aria-pressed="false" {...p}>{l}</button></div>}</States></div>
        <div className="row"><a className="btn primary" href="#x">連結按鈕</a><a className="tap" href="#x">文字連結</a>
          <button className="next-btn" data-force="active">下一步</button>
          <button data-testid="real-wait" onClick={(e) => { const b = e.currentTarget; b.disabled = true; void whilePressed(new Promise((r) => setTimeout(r, 1500))).then(() => { b.disabled = false; }); }}>真的送出</button></div>
      </Block>
      <Block name="輸入">
        <div className="fields">
          <label>活動名稱<input defaultValue="2027 春酒晚會" /></label>
          <label>還沒填<input placeholder="例如 2027 春酒" /></label>
          <label>鍵盤焦點<input defaultValue="正在輸入" data-force="focus-visible" /></label>
          <label>停用<input defaultValue="不能改" disabled /></label>
          <label>填錯了<input defaultValue="abc" aria-invalid="true" aria-describedby="e1" /><span className="error" id="e1">人數要填數字。</span></label>
          <label>選單<select defaultValue="1"><option value="1">業務部</option></select></label>
          <label>多行文字<textarea rows={2} defaultValue="九點半前到舞台左側領獎" /></label>
          <label>日期<input type="date" defaultValue="2027-01-22" /></label>
        </div>
        {[false, true].map((off) => (
          <div key={String(off)} className="adm" data-choices={off ? 'off' : 'on'} style={{ minHeight: 0, display: 'block' }}>
            <fieldset className="picks" data-inline disabled={off}><legend>報到方式{off && '（停用）'}</legend>{['固定的 QR', '會換的 QR', '只由工作人員'].map((t, i) => <label key={t} className="pick"><input type="radio" name={`pick-${off}`} defaultChecked={i === 0} /><span>{t}</span></label>)}</fieldset>
            <fieldset className="theme-picker" disabled={off}><legend>主題{off && '（停用）'}</legend><div className="theme-options">{THEMES.map((t, i) => <label key={t} className="theme-option"><input type="radio" name={`theme-${off}`} defaultChecked={i === 0} /><span className="theme-thumb" style={{ aspectRatio: '16 / 9', background: 'var(--field)' }} /><span className="theme-name">{THEME_LABELS[t]}</span></label>)}</div></fieldset>
          </div>
        ))}
        <div className="row"><label className="check"><input type="checkbox" defaultChecked />已勾選</label><label className="check"><input type="checkbox" />沒勾選</label><label className="check"><input type="radio" name="r" defaultChecked />單選</label><label className="check"><input type="checkbox" disabled />停用</label></div>
      </Block>
      <div className="adm" style={{ minHeight: 0, display: 'block' }}>
        <Block name="分頁與選單">
          <div className="seg"><button aria-pressed="true">獎項</button><button aria-pressed="false">問答</button></div>
          <div className="tabs"><button aria-current="page">活動</button><button>成員</button><button>操作紀錄</button></div>
          <div className="adm-rail" style={{ position: 'static', flexDirection: 'row', height: 'auto', justifyContent: 'flex-start' }}><button aria-current="page">總覽</button><button>名單</button><button data-force="focus-visible">節目</button></div>
          <div className="row top-bar"><strong>頂列</strong><button>一般</button><button data-force="focus-visible">焦點</button></div>
        </Block>
        <Block name="座位">
          <div className="row">
            {([['done', '名單', '320 位'], ['todo', '獎項', '還沒設定'], ['extra', '問答', '選填']] as const).map(([s, a, b]) => <button key={s} className="hub-seat" data-state={s} style={seat(0)}><b>{a}</b><span>{b}</span></button>)}
            <button className="hub-seat" data-state="done" data-force="focus-visible" style={seat(0)}><b>焦點</b><span>鍵盤</span></button>
          </div>
        </Block>
      </div>
      <Block name="提醒">
        <p className="notice" role="status" style={{ margin: 0 }}>已儲存。</p>
        <div className="warn">活動已經開始，改獎項會影響還沒抽的。 <button>知道了</button></div>
        <p className="error" role="alert" style={{ margin: 0 }}>連不上伺服器。請確認網路後再按一次。</p>
        <p className="muted" role="status" style={{ margin: 0 }}>讀取中…</p>
        <div className="row"><strong>說明</strong><Help label="說明的說明">滑鼠移上去、點一下或用鍵盤都看得到。</Help><span className="tag">試用</span></div>
      </Block>
      <Block name="列表與表格">
        <ul className="ev-list"><li className="ev-card"><span className="ev-date"><b>22</b>1 月</span><span className="ev-text"><strong>歐陽國際整合行銷活動策劃股份有限公司二〇二七年度春酒晚會暨年度表揚大會</strong><span className="muted">320 位</span></span><button>管理</button></li></ul>
        <div className="table-wrap" tabIndex={0} role="region" aria-label="名單"><table><thead><tr><th>姓名</th><th>部門</th><th>桌次</th></tr></thead><tbody><tr><td>林志強</td><td>業務部</td><td>12</td></tr></tbody></table></div>
        <dl className="stats"><div><dt>已報到</dt><dd>213</dd></div><div><dt>名單</dt><dd>320</dd></div></dl>
        <label>進度<progress value={0.4} max={1} /></label>
      </Block>
      <Block name="空白與拖檔案">
        <p className="muted" style={{ margin: 0 }}>還沒有獎項。按「新增獎項」加第一個。</p>
        <label className="drop"><strong>把名單檔拖到這裡</strong><span>或點一下選檔案</span><input type="file" className="sr-only" /></label>
      </Block>
    </main>
  );
}
createRoot(document.getElementById('root')!).render(<Gallery />);
