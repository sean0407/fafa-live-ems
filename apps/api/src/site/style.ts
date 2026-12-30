import type { SiteStyle } from '@fafa/core/site-style';

// 官網的樣式。SITE_CSS 是三種風格共用的版面；顏色、圓角、字型寫成變數，由 STYLES 裡各風格自己給，再加上它自己的首屏與段落。
// 互動換上去前後的版面用同一份樣式。
export const SITE_CSS = `
@font-face{font-family:"FaFa Site";src:url("/fonts/fafa-site-900-5.woff2") format("woff2");font-weight:900;font-display:swap}
@font-face{font-family:"FaFa Site Serif";src:url("/fonts/fafa-site-serif-900-1.woff2") format("woff2");font-weight:900;font-display:swap}
@font-face{font-family:"FaFa Num";src:url("/fonts/fafa-condensed-600.woff2") format("woff2");font-display:swap}
:root{--hei:"PingFang TC","Noto Sans TC","Noto Sans CJK TC","Microsoft JhengHei",system-ui,sans-serif;--black:var(--face),"PingFang TC","Noto Sans TC","Noto Sans CJK TC","Microsoft JhengHei",sans-serif;--digits:ui-rounded,"SF Pro Rounded","Arial Rounded MT Bold","PingFang TC","Noto Sans TC","Noto Sans CJK TC","Microsoft JhengHei",sans-serif}
*,*::before,*::after{box-sizing:border-box}
html{scroll-behavior:smooth;-webkit-text-size-adjust:100%}
body{margin:0;font:400 17px/1.7 var(--hei);overflow-wrap:anywhere}
.wrap{width:min(1120px,100% - 40px);margin-inline:auto}
h1,h2,h3,.mark{font-family:var(--black);font-weight:900;line-height:1.2;margin:0}
h2{font-size:clamp(30px,4.8vw,52px);text-wrap:balance;scroll-margin-top:24px}
h1 span,h2 span,h3 span{display:inline-block}
h3{font-size:20px}
.wrap p{margin:0}
a{color:inherit;text-underline-offset:.2em}
a:focus-visible,summary:focus-visible,.play :is(button,input):focus-visible,.play :is(.themes,.colors) label:has(:focus-visible){outline:3px solid var(--text);outline-offset:3px}
.skip,main .sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.skip:focus{left:12px;top:12px;z-index:9;width:auto;height:auto;clip-path:none;background:var(--card);color:var(--text);padding:12px 16px}
.top{position:relative;z-index:3;background:var(--g);color:var(--i)}
.hero-top .top{position:absolute;inset:0 0 auto;background:none}
.top .wrap{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:0 24px;padding-block:8px}
.mark{font-size:22px;text-decoration:none;min-height:44px;display:flex;align-items:center}
.top nav{display:flex;gap:4px;margin-inline:-10px}
.top nav a{min-height:44px;padding:0 10px;display:flex;align-items:center;font-size:16px;font-weight:600;text-decoration:none}
.top nav a:hover,.top nav a[aria-current]{text-decoration:underline}
.btn{appearance:none;display:inline-flex;align-items:center;justify-content:center;min-height:52px;padding:0 28px;border:2px solid var(--brand);border-radius:var(--pill);font:700 18px/1.2 var(--hei);text-decoration:none;text-align:center;background:var(--brand);color:var(--on-brand);cursor:pointer;transition:transform .12s ease-out,background-color .15s}
.btn.ghost{background:var(--card);color:var(--accent)}
.btn:is(:disabled,[aria-disabled=true]){border-color:var(--border);background:var(--card);color:var(--muted);cursor:default}
.btn:not(:disabled,[aria-disabled=true]):active{transform:scale(.97)}
@media (hover:hover){.btn:not(:disabled,[aria-disabled=true]):hover{background:var(--text);border-color:var(--text);color:var(--on-text)}}

.shout{font-family:var(--black);font-weight:900;line-height:1;margin:0}
.shout span{display:block;white-space:nowrap}
h1{font-size:clamp(24px,2.3vw,34px);line-height:1.3}
.lead{font-size:clamp(17px,1.5vw,20px);font-weight:600}
.pitch{display:grid;gap:14px;justify-items:start;align-content:start}
.pitch h1{text-wrap:balance}
.go{display:flex;flex-wrap:wrap;gap:12px;align-items:flex-start;margin-top:6px}
.try{display:grid;gap:10px;justify-items:start}
.won{display:flex;flex-wrap:wrap;align-items:baseline;gap:0 12px;min-height:44px;margin:0;font-weight:700}
.won b{font:900 34px/1.25 var(--black)}

.band{position:relative;padding-block:clamp(64px,9vw,128px)}
.band .wrap{display:grid;grid-template-columns:minmax(0,1fr);gap:clamp(24px,3vw,44px)}
.intro{display:grid;gap:16px;align-content:start}
.intro p{max-width:26em}
.play{display:grid;grid-template-columns:minmax(0,1fr);gap:20px;min-width:0}
.play fieldset{border:0;margin:0;padding:0;min-width:0}
.play legend{padding:0;font-weight:700}
.hint{font-size:15px;color:var(--muted)}
.looks-band .hint,main>[data-scene] .hint{color:inherit}
.after{margin:24px 0 0}
.play-row{display:flex;flex-wrap:wrap;gap:12px}
.screen{overflow:hidden;border:clamp(5px,.8vw,10px) solid var(--bezel);border-radius:clamp(10px,1.6vw,20px);background:var(--bezel)}
.screen img,.three img{display:block;width:100%;height:auto}
.three{list-style:none;margin:0;padding:0;display:grid;gap:28px}
.three li{display:grid;grid-template-columns:minmax(0,46%) minmax(0,1fr);gap:16px;align-items:center}
.three img{border:6px solid var(--bezel);border-radius:26px}
.looks{display:grid;gap:20px}

.log{margin:0;padding:0;list-style:none;display:grid;gap:8px}
.log li{display:grid;grid-template-columns:86px minmax(0,1fr);gap:0 12px;padding:12px 18px;border-radius:var(--r);background:var(--card);color:var(--text)}
.log time{font:700 16px/1.7 var(--digits);font-variant-numeric:tabular-nums;color:var(--muted)}
.log small{grid-column:2;font-size:15px;color:var(--muted)}
.log .empty{display:block;color:var(--muted)}

.works{list-style:none;margin:0;padding:0;display:grid;gap:10px}
.works li{display:flex;flex-wrap:wrap;justify-content:space-between;gap:0 14px;padding:14px 22px;border-radius:var(--r);background:var(--brand);color:var(--on-brand);transition:background-color .25s,color .25s,box-shadow .25s}
.works li[data-ok=false]{background:none;color:inherit;box-shadow:inset 0 0 0 2px currentColor}
.plug{justify-self:start;display:inline-flex;align-items:center;gap:14px;min-height:64px;padding:8px 28px 8px 10px;border:0;border-radius:var(--pill);background:var(--card);color:var(--text);font:700 19px/1.2 var(--hei);cursor:pointer}
.plug i{width:84px;height:48px;border-radius:var(--pill);background:var(--muted);position:relative;transition:background-color .2s}
.plug i::after{content:"";position:absolute;inset:5px auto 5px 5px;width:38px;border-radius:var(--knob);background:#fff;transition:transform .2s cubic-bezier(.2,.8,.3,1)}
.plug[aria-checked=true] i{background:var(--brand)}
.plug[aria-checked=true] i::after{transform:translateX(36px)}
.plug b{white-space:nowrap}
.plug span{min-width:3em;white-space:nowrap;text-align:left;font-weight:400}

.from strong{font:900 clamp(40px,7vw,64px)/1.1 var(--digits)}
.price-box{display:grid;gap:24px}
.price-in{display:grid;gap:20px;align-content:center}
.people{display:flex;flex-wrap:wrap;align-items:center;gap:8px 16px;font-weight:700}
.people-n{white-space:nowrap}
.people input{width:4.2em;min-height:56px;padding:0 14px;border:2px solid var(--field);border-radius:var(--r);background:var(--card);color:var(--text);font:800 26px/1 var(--digits);text-align:right}
.play input[type=range]{width:100%;height:44px;margin:0;accent-color:var(--brand)}
.addon{display:flex;align-items:center;gap:12px;min-height:48px;cursor:pointer}
.addon input{flex:none;width:24px;height:24px;margin:0;accent-color:var(--brand)}
.addon b{margin-left:auto;white-space:nowrap;font-family:var(--digits)}
.price-out{container-type:inline-size;display:grid;gap:10px;align-content:center;padding:clamp(26px,4vw,44px);border-radius:calc(var(--r)*2);background:var(--brand);color:var(--on-brand)}
.total{font:900 40px/1.05 var(--digits);font-size:clamp(32px,15.5cqi,80px);white-space:nowrap;font-variant-numeric:tabular-nums}
.total.ask{font:900 28px/1.3 var(--hei);white-space:normal}
.total.ask span{display:inline-block}
.price-out .btn,.price-out .btn:not(:disabled,[aria-disabled=true]):hover{justify-self:start;margin-top:6px;background:#fff;color:#2a0510;box-shadow:none}
.price-out .btn:hover{text-decoration:underline;text-underline-offset:.25em}
.go [data-phase]{min-width:8.6em}
.price-out dl{margin:0;display:grid}
.price-out dl div{display:flex;flex-wrap:wrap;justify-content:space-between;gap:0 16px;padding:8px 0;border-top:1px solid color-mix(in srgb,currentColor 40%,transparent)}
.price-out dd{margin:0;font-family:var(--digits);font-variant-numeric:tabular-nums}
.terms{display:grid;gap:8px;max-width:46em}
.fold summary{display:inline-flex;align-items:center;min-height:48px;cursor:pointer;font-weight:700;text-decoration:underline;text-underline-offset:.2em}
.prices{width:100%;border-collapse:collapse;margin-bottom:24px}
.prices caption{text-align:left;padding-block:12px;color:var(--muted)}
.prices th,.prices td{text-align:left;padding:14px 10px 14px 0;border-bottom:1px solid var(--border);vertical-align:baseline}
.prices thead th{border-bottom:2px solid var(--text);font-size:16px;padding-block:8px;white-space:nowrap}
.prices td{white-space:nowrap}
.scope{width:100%;max-width:760px;border-collapse:collapse;margin-bottom:16px;table-layout:fixed}
.scope caption{text-align:left;padding-block:12px;color:var(--muted)}
.scope :is(th,td){padding:12px 4px;border-bottom:1px solid var(--border);text-align:center}
.scope :is(th,td):first-child{width:37%;padding-left:0;text-align:left}
.scope tbody th{font-weight:400}
.scope thead :is(th,td){word-break:keep-all;border-bottom:2px solid var(--text);vertical-align:bottom}
.scope .no{color:var(--muted)}
.scope .fee :is(th,td){font-weight:700}
.scope .fee td{font-family:var(--digits);font-variant-numeric:tabular-nums}
.prices td:nth-child(2){font-weight:700;font-family:var(--digits)}

.when{display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px;font-weight:700}
.when input,.ask input[type=date]{-webkit-appearance:none;appearance:none;box-sizing:border-box;min-width:0;height:52px}
.when input::-webkit-date-and-time-value,.ask input::-webkit-date-and-time-value{text-align:start}
.when input{min-height:52px;padding:0 16px;border:2px solid var(--field);border-radius:var(--r);background:var(--card);color:var(--text);font:600 18px/1 var(--hei);max-width:100%}
.keep{list-style:none;margin:0;padding:0;display:grid;gap:0}
.keep li{position:relative;display:grid;gap:2px;align-content:start;padding:0 0 28px 44px}
.keep li::before{content:"";position:absolute;left:0;top:3px;width:24px;height:24px;border-radius:50%;background:var(--brand)}
.keep li:not(:last-child)::after{content:"";position:absolute;left:10px;top:32px;bottom:3px;border-left:4px dotted var(--border)}
.keep time{font:800 22px/1.3 var(--digits);font-variant-numeric:tabular-nums}
.keep span{color:var(--muted)}

.steps{list-style:none;margin:0;padding:0;display:grid;gap:12px}
.steps li{display:grid;gap:2px;padding:20px 26px;border-radius:calc(var(--r)*1.6);background:var(--card);color:var(--text)}
.steps b{font-size:20px}
.steps span{color:var(--muted)}
.faq details{border-bottom:2px dotted var(--border)}
.faq summary{cursor:pointer;min-height:56px;padding:14px 0;font:700 18px/1.55 var(--hei);display:flex;align-items:center;justify-content:space-between;gap:20px;list-style:none}
.faq summary::-webkit-details-marker{display:none}
.faq summary::after{content:"";flex:none;width:18px;height:18px;margin-right:4px;background:linear-gradient(currentColor,currentColor) 50%/100% 3px no-repeat,linear-gradient(currentColor,currentColor) 50%/3px 100% no-repeat;transition:rotate .2s}
.faq [open]>summary::after{rotate:45deg}
.faq details p{padding:0 0 20px;max-width:42em}

.end{position:relative;overflow:hidden;padding-block:clamp(72px,10vw,140px)}
.end h2{font-size:clamp(44px,9.4vw,150px);line-height:1.02}
.end .wrap{display:grid;gap:28px}
.last{display:grid;gap:18px;justify-items:start}
.last p{max-width:22em}

@media (min-width:1000px){.steps{grid-template-columns:repeat(4,minmax(0,1fr))!important}}
@media (min-width:900px){.asks .wrap{grid-template-columns:minmax(0,1fr) minmax(0,1.6fr);align-items:start}}

/* 場景：固定在最底下的畫布。有程式時由 data-at（看到哪一段）決定整頁的底色與字色；沒有程式時每一段自己有底色 */
.scene{position:fixed;inset:0 0 auto;width:100%;height:100vh;height:100lvh;z-index:0;pointer-events:none}
main{position:relative;z-index:1}
body{background:var(--g);color:var(--text)}
/* 指南、快速上手、法務這些長文的頁：用紙色當底，不用首頁的場景色 */
body:not(.hero-top){background:var(--paper)}
main>[data-scene]{color:var(--i)}
.band:not([data-scene]){background:var(--sheet,var(--card));color:var(--on-sheet,var(--text));z-index:1}
.fold[open]{background:var(--card);color:var(--text);padding:4px clamp(14px,2.4vw,28px) 20px;border-radius:var(--r)}

.foot{position:relative;z-index:1;padding-block:44px;background:var(--foot);color:var(--on-foot)}
.foot .wrap{display:grid;gap:22px}
.foot .guides{grid-column:1/-1}
.foot nav{display:flex;flex-wrap:wrap;gap:0 24px}
.foot :is(nav,p) a{min-height:44px;display:inline-flex;align-items:center}

.doc .wrap{max-width:760px;padding-block:clamp(36px,6vw,72px) 96px}
.doc h1{font-size:clamp(34px,5.6vw,54px);margin-bottom:20px}
.doc h2{font-size:25px;margin:48px 0 12px}
.doc .wrap p,.doc li{margin-bottom:10px}
.doc ul,.doc ol{padding-left:1.4em;margin:0 0 12px}
.doc table{width:100%;border-collapse:collapse;margin:8px 0 16px}
.doc th,.doc td{text-align:left;vertical-align:top;padding:12px 12px 12px 0;border-bottom:1px solid var(--border)}
.doc .answer{font-size:19px;font-weight:600;margin-bottom:0}
.doc .by{color:var(--muted);font-size:15px;margin-bottom:20px}
.grid tbody th{font-weight:700}
.doc .log{padding:0;margin:0}
.doc .log li{margin:0;box-shadow:inset 0 0 0 1px var(--border)}
.doc .play{margin:16px 0 20px}
.doc .play .price-out p{margin:0}
.calc{display:grid;gap:20px}
.calc .total{white-space:nowrap}
.calc .total small{font:700 24px/1 var(--hei)}
.calc-in{display:grid;gap:14px;align-content:center}
.calc .people{justify-content:space-between}
.grid :is(td:nth-child(3):nth-last-child(2),td:nth-child(4)){white-space:nowrap}
.calc .unit{display:inline-block;min-width:2.1em}
.doc .try{display:grid;gap:14px;justify-items:start;margin-top:56px;padding:clamp(24px,4vw,36px);border-radius:32px;background:var(--bg)}
.doc .try p{margin:0}
.also{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:0 24px}
.doc .also{padding:0}
.also li{margin:0}
.also a{min-height:44px;display:inline-flex;align-items:center;font-weight:600}
.ask{display:grid;gap:22px;margin-top:28px}
.ask fieldset{border:0;margin:0;padding:0;min-width:0;display:grid;gap:14px}
.ask legend{padding:0;margin-bottom:10px;font-weight:700}
.ask .f{display:grid;gap:6px;min-width:0;justify-items:start}
.ask .f>label:not(.agree){font-weight:700}
.ask .f:has(>.need){grid-template-columns:auto minmax(0,1fr);column-gap:10px}
.ask .f:has(>.need)>:not(label,.need){grid-column:1/-1}
.need{font-size:15px;font-weight:400;color:var(--muted)}
.ask legend .need{margin-left:10px}
.ask .f>input,.ask textarea{width:100%;min-width:0;min-height:52px;padding:10px 16px;border:2px solid var(--field);border-radius:var(--r);background:var(--card);color:var(--text);font:400 18px/1.5 var(--hei);appearance:none}
.ask .f>.short{max-width:220px}
.ask textarea{display:block;resize:vertical}
.ask .f>[aria-invalid]{border-color:var(--accent);border-width:3px}
[data-style=wall] .ask :is(input,textarea){color-scheme:dark}
.ask :is(input,textarea):focus-visible{outline:3px solid var(--text);outline-offset:2px}
.wrong{font-weight:700;color:var(--accent)}
.ask .agree{display:flex;gap:12px;align-items:flex-start;min-height:44px;font-weight:700;cursor:pointer}
.agree input{flex:none;width:24px;height:24px;margin:3px 0 0;accent-color:var(--brand)}
.ask .btn{justify-self:start}
.trap{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
.doc .alert{border:2px solid var(--brand);border-radius:var(--r);padding:14px 20px;margin-top:20px;font-weight:700}
.doc .draft{border:2px solid var(--brand);border-radius:24px;padding:14px 22px;margin-bottom:28px;font-weight:700}

@media (min-width:760px){
.calc{grid-template-columns:minmax(0,1.2fr) minmax(0,1fr);gap:36px}
.grid tbody th{min-width:6.5em}
.three{grid-template-columns:repeat(3,minmax(0,1fr));gap:clamp(24px,4vw,64px)}
.three li{grid-template-columns:1fr;align-content:start}
.looks{grid-template-columns:repeat(3,minmax(0,1fr))}
.works{grid-template-columns:repeat(2,minmax(0,1fr))}
.price-box{grid-template-columns:repeat(2,minmax(0,1fr));gap:clamp(28px,5vw,72px)}
.keep{grid-auto-flow:column;grid-auto-columns:minmax(0,1fr)}
.keep li{padding:44px 20px 0 0}
.keep li:not(:last-child)::after{left:34px;right:10px;top:13px;bottom:auto;border-left:0;border-top:4px dotted var(--border)}
.steps{grid-template-columns:repeat(2,minmax(0,1fr))}
.steps li{padding:26px 24px;align-content:start;gap:8px}
.foot .wrap{grid-template-columns:1fr auto;align-items:start}
.foot .wrap>p:last-child{grid-column:1/-1}
}
@media (max-width:480px){.scope{font-size:15px}.plug{gap:10px;padding-right:18px}.prices{font-size:15px}.prices :is(th,td){padding-right:6px}.prices :is(th,td):last-child{padding-right:0}.prices [data-tier] th{white-space:nowrap}.log li{grid-template-columns:78px minmax(0,1fr);padding-inline:14px}.doc table,.doc tbody,.doc tr,.doc td,.doc th{display:block}.doc thead{display:none}.doc td{border-bottom:0;padding:0 0 4px}.doc tr{padding:12px 0;border-bottom:1px solid var(--border)}.doc tbody th{border:0;padding:0 0 4px}.doc td[data-l]::before{content:attr(data-l) "：";color:var(--muted)}}
@media (max-width:359px){.go{gap:8px}.go .btn{padding-inline:15px;font-size:17px}.go [data-phase]{min-width:7em}.prices{font-size:14px}.prices :is(th,td){padding-right:4px}.scope{font-size:14px}.scope :is(th,td){padding-inline:2px}}
@media (prefers-reduced-motion:no-preference){.won b{animation:pop .3s cubic-bezier(.2,.8,.3,1)}.log li:not(.empty){animation:in .25s ease-out}}
@media (prefers-reduced-motion:reduce){html{scroll-behavior:auto}.play *,.btn,body,main,.top{transition:none!important}}
@keyframes pop{from{transform:scale(.8);opacity:0}}
@keyframes in{from{transform:translateY(8px);opacity:0}}
`;

const SANS = '"PingFang TC","Noto Sans TC","Noto Sans CJK TC","Microsoft JhengHei",sans-serif';
const SERIF = '"Songti TC","Noto Serif TC","Noto Serif CJK TC","PMingLiU",serif';

// A 整場宴會：後面是一間 3D 宴會廳，燈光跟著段落換；有內容的段落是蓋上去的白色桌布。
const HALL = `
@property --g{syntax:"<color>";inherits:true;initial-value:#f8afc0}
@property --i{syntax:"<color>";inherits:true;initial-value:#430e18}
html{transition:--g .8s,--i .8s}
html[data-at=draw],html:not([data-at]) [data-scene=draw]{--g:#22060d;--i:#fff1ee}
html[data-at=offline],html:not([data-at]) [data-scene=offline]{--g:#6d1424;--i:#fff1ee}
html[data-at=offline][data-cut],html[data-stage=""][data-drawn][data-at=hero]{--g:#22060d;--i:#fff1ee}
html[data-at=price],html:not([data-at]) [data-scene=price]{--g:#ffd9d2;--i:#430e18}
html:not([data-at]) [data-scene]{background:var(--g)}
h2{font-size:clamp(42px,6vw,96px);line-height:1.04;letter-spacing:-.035em}
.top .wrap,.hero .wrap,.band .wrap,.end .wrap,.foot .wrap{width:min(1360px,100% - max(5.2vw,32px))}
.shout{font-size:23.4vw;letter-spacing:-.045em;color:#cf1c26;transition:opacity .4s,translate .8s cubic-bezier(.2,.8,.2,1)}
.hero{min-height:100svh}
.hero .wrap{min-height:112svh;padding-top:76px;display:flex;flex-direction:column}
.pitch{flex:1;grid-template-rows:auto auto 1fr;margin-top:16px;padding-bottom:calc(12svh + 24px)}
.go{align-self:end}
/* 得獎時把字讓給場景：場景真的在才讓，不然只剩一片空白 */
html[data-stage=""][data-drawn][data-at=hero] .shout{opacity:0;translate:0 -6vh}
.btn{position:relative;isolation:isolate;overflow:clip;border:0;min-height:56px}
.btn::before{content:"";position:absolute;z-index:-1;left:50%;top:100%;width:120%;aspect-ratio:1;translate:-50% 0;border-radius:50%;background:#430e18;transition:translate .45s cubic-bezier(.2,.8,.2,1)}
.btn.alt,.btn.ghost{background:#fff;color:#430e18}
.btn.alt::before,.btn.ghost::before{background:#ffd3da}
@media (hover:hover){.btn:not([aria-disabled=true]):hover{background:var(--brand);color:#fff}.btn:is(.alt,.ghost):not([aria-disabled=true]):hover{background:#fff;color:#430e18}.btn:not([aria-disabled=true]):hover::before{translate:-50% -62%}}
.band:not([data-scene]){border-radius:clamp(28px,4vw,56px);margin-block:-1px}
.looks-band{--sheet:#ffe3e6}.prep{--sheet:#cf1c26;--on-sheet:#fff}.data{--sheet:#fff}.asks{--sheet:#fff5f4}
.prep .also{color:#fff}
.band[data-scene]{min-height:100svh;padding-block:56svh 72px}
.band[data-scene] .wrap{align-content:center}
.band[data-scene] .log li{background:#430e18;color:#fff}
.band[data-scene] :is(.log time,.log small,.log .empty){color:inherit}
.band[data-scene] .plug{background:#fff}
.band[data-scene] .works li[data-ok=false]{box-shadow:inset 0 0 0 2px #ffffff80}
.end{min-height:100svh;padding-block:96px 0;display:grid}
.end .wrap{align-content:start}
@media (max-width:899px){
html[data-stage=""][data-drawn][data-at=hero] .pitch>:is(h1,.lead){opacity:0}
.band[data-scene]{padding-bottom:0}
.band[data-scene] .wrap{width:100%;padding:28px 16px 64px;background:var(--g);border-radius:28px 28px 0 0}
}
.try{display:contents}.won{flex-basis:100%;order:9}
@media (min-width:600px){.shout{font-size:13.4vw}.shout span{display:inline}}
@media (min-width:900px){
.hero .wrap{padding-top:84px}
.pitch{grid-template-rows:auto;max-width:23em;gap:18px;margin-top:26px}.go{align-self:start}
.band[data-scene]{min-height:120svh;padding-block:96px}
.band[data-scene] .wrap{min-height:calc(120svh - 192px)}
.band[data-scene] .wrap>*{width:40%}
.band[data-scene] h2{font-size:min(5.4vw,76px)}
html[data-stage=""] .band[data-scene=draw]{background-image:linear-gradient(90deg,#23060df0 24%,#23060d00 44%)}
/* 兩段之間鏡頭還在移動時，桌子會跑到字後面：字的那一側墊上和底色一樣的顏色 */
html[data-stage=""] .band:is([data-scene=offline],[data-scene=price])::before{content:"";position:absolute;inset:0;z-index:-1;background:linear-gradient(var(--to),var(--g) 42%,#0000 var(--end));mask-image:linear-gradient(#0000,#000 8%,#000 92%,#0000)}
.net{--to:270deg;--end:58%}.cost{--to:90deg;--end:47%}
.net .wrap>*{margin-left:58%}
.net .works{grid-template-columns:minmax(0,1fr)}
.cost .price-box{grid-template-columns:minmax(0,1fr);gap:24px}
.end h2{font-size:min(7vw,108px)}.end h2 span{display:block}
}
:is(html:not([data-at]),html[data-stage=off]) :is(.hero,.hero .wrap,.band[data-scene],.end){min-height:0}
:is(html:not([data-at]),html[data-stage=off]) :is(.band[data-scene],.end){padding-block:72px}
:is(html:not([data-at]),html[data-stage=off]) .band[data-scene] .wrap{min-height:0}
:is(html:not([data-at]),html[data-stage=off]) .pitch{padding-bottom:64px}
@media (min-width:900px){:is(html:not([data-at]),html[data-stage=off]) .band[data-scene] .wrap>*{width:min(100%,760px);margin-left:0}}
`;

// B 摸彩箱：紅底黃字、滿地的摸彩券；每一段是一張不同顏色的券，中間用齒孔撕開。
const BOX = `
h2{font-size:clamp(min(44px,13vw),7.4vw,118px);line-height:1.04;letter-spacing:-.03em}
.top .wrap,.hero .wrap,.band .wrap,.end .wrap,.foot .wrap{width:min(1280px,100% - max(6vw,32px))}
.hero-top .top{background:var(--g)}
.hero{height:100svh;min-height:620px;max-height:1100px;overflow:clip;position:relative;background:var(--g)}
.hero .wrap{height:100%;display:grid;grid-template-columns:minmax(0,1fr);justify-items:center;align-content:space-between;padding-block:84px 26px}
.shout{font-size:min(30vw,42svh);line-height:.98;letter-spacing:-.03em;color:#ffc928}
.pitch{position:relative;z-index:3;justify-items:center;text-align:center;gap:8px;background:#fff8ea;color:#2b1400;padding:22px clamp(26px,3vw,44px) 26px;box-shadow:0 14px 30px #5a0a0059;--hole:radial-gradient(circle at 0 50%,#0000 5.5px,#000 6px) 0 0/51% 18px repeat-y,radial-gradient(circle at 100% 50%,#0000 5.5px,#000 6px) 100% 0/51% 18px repeat-y;-webkit-mask:var(--hole);mask:var(--hole)}
.go{justify-content:center}.try{justify-items:center}
.scene{position:absolute;inset:0;height:100%;z-index:2}
/* 得獎的人畫在券上：場景真的畫得出來才收起文字 */
.won{min-height:0;justify-content:center}
.won:empty,html[data-stage=""] .won{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
.btn{min-height:56px;border:0;box-shadow:0 5px 0 #7c1007;transition:translate .15s,box-shadow .15s}
.btn.alt{background:#ffc928;color:#2b1400;box-shadow:0 5px 0 #a87a00}
.btn.ghost{box-shadow:0 5px 0 #c9b48b}
.btn:active,.btn:not(:disabled,[aria-disabled=true]):active{transform:none;translate:0 5px;box-shadow:0 0 0 #0000}
@media (hover:hover){.btn:not([aria-disabled=true]):hover{background:var(--brand);color:#fff;translate:0 2px;box-shadow:0 3px 0 #7c1007}.btn.alt:not([aria-disabled=true]):hover{background:#ffc928;color:#2b1400;box-shadow:0 3px 0 #a87a00}.btn.ghost:not([aria-disabled=true]):hover{background:var(--card);color:var(--accent);box-shadow:0 3px 0 #c9b48b}}
.band,.end{margin-top:-1px;padding-top:calc(clamp(64px,9vw,128px) + 14px)}
.band::before,.end::before{content:"";position:absolute;z-index:1;inset:0 0 auto;height:14px;background:radial-gradient(circle at 13px 0,var(--above) 7.5px,#0000 8px) 0 0/26px 14px repeat-x}
.band{--sheet:#fff3dc;--on-sheet:#2b1400;--above:#c8200f}
.band[data-scene=draw]{--i:#2b1400;background:#ffc928;--above:#fff3dc}
.looks-band{--sheet:#f7a6bd;--on-sheet:#4a0820;--above:#ffc928}
.band[data-scene=offline]{--i:#fff;background:#17603f;--above:#f7a6bd;transition:background-color .3s}
.net[data-cut]{background:#12231b}
.band[data-scene=price]{--i:#2b1400;background:#fff3dc;--above:#17603f}
.net[data-cut]+.band{--above:#12231b}
.data{--sheet:#2344a8;--on-sheet:#fff;--above:#fff3dc;--muted:#dfe6ff}.data .keep{--muted:#dfe6ff;--brand:#ffc928;--border:#ffffff80}.data .when input{background:#fff}
.prep{--sheet:#ffc928;--above:#2344a8}
.asks{--sheet:#fff3dc;--above:#ffc928}
.end{--i:#fff;background:var(--g);--above:#fff3dc;min-height:100svh}
:is(html:not([data-at]),html[data-stage=off]) .end{min-height:0}
.end h2{color:#ffc928}.end .btn,.end .btn:not([aria-disabled=true]):hover{background:#ffc928;color:#2b1400;box-shadow:0 5px 0 #7c1007}.end .wrap{position:relative;z-index:3}
.log li,.steps li{position:relative;border-radius:3px}
.log li{border-left:0;padding-left:26px;background:#fff8ea;-webkit-mask:radial-gradient(circle at 0 50%,#0000 7px,#000 7.5px);mask:radial-gradient(circle at 0 50%,#0000 7px,#000 7.5px)}
.log b,.steps b{font-family:var(--black);font-size:21px;line-height:1.4}
.price-out{position:relative;-webkit-mask:var(--hole);mask:var(--hole);--hole:radial-gradient(circle at 0 50%,#0000 7px,#000 7.5px) 0 0/51% 24px repeat-y,radial-gradient(circle at 100% 50%,#0000 7px,#000 7.5px) 100% 0/51% 24px repeat-y}
.works li{background:#fff8ea;color:#2b1400}
.steps b{font-size:24px}
@media (min-width:900px){
.band[data-scene=draw] .wrap,.net .wrap{grid-template-columns:minmax(0,1.15fr) minmax(0,1fr);gap:clamp(36px,6vw,96px);align-items:start}
.net .works{grid-template-columns:minmax(0,1fr)}
.net h2,.band[data-scene=draw] h2{font-size:min(6vw,84px)}
}
@media (max-width:759px){.shout{font-size:31.5vw}.pitch{padding-inline:20px}.pitch h1{font-size:min(5.5vw,24px)}.pitch .lead{font-size:min(4.4vw,17px)}.hero{max-height:900px}}
`;

// C LED 牆：整頁是一面燈牆，標題、得獎人、人數都由燈珠排出來；文字放在牆下面的黑色面板。
const WALL = `
h2{font-size:clamp(40px,5.6vw,88px);line-height:1.06;letter-spacing:-.03em}
.top .wrap,.hero .wrap,.band .wrap,.end .wrap,.foot .wrap{width:min(1360px,100% - max(4.8vw,32px))}
.top{background:#0e0308}
.hero-top .top{background:#0e0308}
.hero{position:relative;min-height:100svh;display:flex;align-items:flex-end}
.hero .wrap{width:100%}
.shout{position:absolute;inset:0 0 34% 0;display:grid;place-content:center;font-size:24vw;letter-spacing:-.04em;color:#ff4a3d;text-align:center}
html[data-stage=""] .shout{visibility:hidden}
.pitch{background:#0e0308;padding:22px max(2.4vw,16px) 26px;gap:8px}
.go{width:100%}
.btn{border:0;min-height:56px}
.btn.alt{background:#ffb000;color:#2a0510}
.btn.ghost{background:none;color:#fff;box-shadow:inset 0 0 0 2px #fff}
.btn:is(:disabled,[aria-disabled=true]){background:#2a0d18;color:#d8b9c2;box-shadow:none}
@media (hover:hover){.btn:not([aria-disabled=true]):hover{background:#fff;color:#2a0510}}
.won{min-height:0}.won b{color:#ffb000}
.try{display:contents}.won{flex-basis:100%;order:9}
.band[data-scene]{min-height:112svh;padding-block:46svh 0;display:flex;align-items:flex-end}
.band[data-scene] .wrap{width:100%;background:#0e0308;padding:clamp(32px,4.4vw,64px) max(2.4vw,16px)}
.looks-band,.asks{--sheet:#1d0812}
.data{--sheet:#ffb000;--on-sheet:#2a0510;--text:#2a0510;--muted:#4d2410;--border:#2a051059;--field:#2a0510;--card:#fff;--brand:#2a0510}
.prep{--sheet:#0e0308}
.steps li{background:#1d0812}
.end{min-height:100svh;padding-block:0;display:flex;align-items:flex-end}
.end .wrap{width:100%;background:#0e0308;padding:clamp(28px,4vw,56px) max(2.4vw,16px)}
.end h2{font-size:clamp(40px,5.6vw,88px)}
.foot{border-top:1px solid #ffffff2e}
.keep li::before{border-radius:0}
.price-out{background:#ff4a3d;color:#1a0208}
@media (min-width:900px){
.band[data-scene]{padding-top:52svh}
.shout{inset:64px 0 150px;font-size:17vw}.shout span{display:inline}
.pitch{grid-template-columns:minmax(0,1fr) auto;align-items:center;column-gap:40px}.pitch h1,.lead{grid-column:1}.go{grid-area:1/2/3/3;width:auto;margin:0;justify-content:flex-end}
.go .won{flex-basis:auto;order:-1;align-self:center;min-height:0}
.band[data-scene=draw] .wrap,.net .wrap{grid-template-columns:repeat(2,minmax(0,1fr));gap:clamp(36px,6vw,96px);align-items:start}
.net .works{grid-template-columns:minmax(0,1fr)}
.end .wrap{grid-template-columns:minmax(0,1fr) auto;align-items:end}
}
:is(html:not([data-at]),html[data-stage=off]) :is(.band[data-scene],.end){min-height:0;padding-block:0}
`;

interface StyleSheet { /** 瀏覽器網址列的顏色 */ bar: string; /** 標題字型，先載 */ font: string; vars: string; css: string }
const root = (vars: Record<string, string>) => `:root{${Object.entries(vars).map(([k, v]) => `--${k}:${v}`).join(';')}}`;
const FONT = '/fonts/fafa-site-900-5.woff2';

/** g、i：場景段落的底色與字色；其他是內容段落裡的東西 */
export const STYLES: Record<SiteStyle, StyleSheet> = {
  hall: {
    bar: '#f8afc0', font: FONT, css: HALL,
    vars: root({ face: `"FaFa Site",${SANS}`, g: '#f8afc0', paper: '#ffe9ec', i: '#430e18', text: '#430e18', 'on-text': '#fff', muted: '#7a3341', bg: '#ffe9ec', card: '#fff', border: '#f4b3c0', field: '#b5566a', brand: '#cf1c26', 'on-brand': '#fff', accent: '#cf1c26', bezel: '#3b0d17', foot: '#430e18', 'on-foot': '#fff', r: '20px', pill: '99px', knob: '50%' }),
  },
  box: {
    bar: '#c8200f', font: '/fonts/fafa-site-serif-900-1.woff2', css: BOX,
    vars: root({ face: `"FaFa Site Serif",${SERIF}`, g: '#c8200f', paper: '#f6e4c1', i: '#fff', text: '#2b1400', 'on-text': '#fff', muted: '#6b4a2c', bg: '#f6e4c1', card: '#fffaf0', border: '#d9b98a', field: '#8a6236', brand: '#c8200f', 'on-brand': '#fff', accent: '#b81c0c', bezel: '#2b1400', foot: '#2b1400', 'on-foot': '#fff3dc', r: '6px', pill: '6px', knob: '4px' }),
  },
  wall: {
    bar: '#0e0308', font: FONT, css: WALL,
    vars: root({ face: `"FaFa Site",${SANS}`, g: '#0e0308', paper: '#0e0308', i: '#fff', text: '#fff', 'on-text': '#2a0510', muted: '#d8b9c2', bg: '#36131f', card: '#1d0812', border: '#5b2c3a', field: '#c58d9b', brand: '#ff4a3d', 'on-brand': '#1a0208', accent: '#ffb000', bezel: '#000', foot: '#0e0308', 'on-foot': '#fff', r: '0px', pill: '0px', knob: '0' }),
  },
};
