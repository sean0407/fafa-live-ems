// 官網的樣式：和產品同一個「圓桌」主題（顏色由 core 的 themeVars 算，寫在頁面的 :root）。
// 首屏與結尾是同一張從上往下看的圓桌；中間每一段都是可以操作的示範。互動換上去前後的版面用同一份樣式。
export const SITE_CSS = `
@font-face{font-family:"FaFa Site";src:url("/fonts/fafa-site-900-4.woff2") format("woff2");font-weight:900;font-display:swap}
:root{--hei:"PingFang TC","Noto Sans TC","Noto Sans CJK TC","Microsoft JhengHei",system-ui,sans-serif;--black:"FaFa Site","PingFang TC","Noto Sans TC","Noto Sans CJK TC","Microsoft JhengHei",sans-serif;--digits:ui-rounded,"SF Pro Rounded","Arial Rounded MT Bold","PingFang TC","Noto Sans TC","Noto Sans CJK TC","Microsoft JhengHei",sans-serif}
*,*::before,*::after{box-sizing:border-box}
html{scroll-behavior:smooth;-webkit-text-size-adjust:100%}
body{margin:0;background:#fff;color:var(--text);font:400 17px/1.7 var(--hei);overflow-wrap:anywhere}
.wrap{width:min(1120px,100% - 40px);margin-inline:auto}
h1,h2,h3,.mark{font-family:var(--black);font-weight:900;line-height:1.2;margin:0}
h2{font-size:clamp(30px,4.8vw,52px);text-wrap:balance;scroll-margin-top:24px}
h1 span,h2 span,h3 span{display:inline-block}
h3{font-size:20px}
.wrap p{margin:0}
a{color:inherit;text-underline-offset:.2em}
a:focus-visible,summary:focus-visible,.play :is(button,input):focus-visible,.play :is(.themes,.colors) label:has(:focus-visible){outline:3px solid var(--text);outline-offset:3px}
.skip,main .sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.skip:focus{left:12px;top:12px;z-index:9;width:auto;height:auto;clip-path:none;background:#fff;color:var(--text);padding:12px 16px}
.top{background:var(--ground);color:var(--on-ground)}
.top .wrap{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:0 24px;padding-block:8px}
.mark{font-size:22px;text-decoration:none;min-height:44px;display:flex;align-items:center}
.top nav{display:flex;gap:4px;margin-inline:-10px}
.top nav a{min-height:44px;padding:0 10px;display:flex;align-items:center;font-size:16px;font-weight:600;text-decoration:none}
.top nav a:hover,.top nav a[aria-current]{text-decoration:underline}
.btn{appearance:none;display:inline-flex;align-items:center;justify-content:center;min-height:52px;padding:0 28px;border:2px solid var(--brand);border-radius:99px;font:700 18px/1.2 var(--hei);text-decoration:none;text-align:center;background:var(--brand);color:var(--on-brand);cursor:pointer;transition:transform .12s ease-out,background-color .15s}
.btn.ghost{background:#fff;color:var(--brand)}
.btn:is(:disabled,[aria-disabled=true]){border-color:var(--border);background:#fff;color:var(--muted);cursor:default}
.btn:not(:disabled,[aria-disabled=true]):active,.plate:active{transform:scale(.97)}
@media (hover:hover){.btn:not(:disabled,[aria-disabled=true]):hover{background:var(--text);border-color:var(--text);color:#fff}}

.hero{background:var(--ground);color:var(--on-ground);overflow:hidden}
.hero .wrap{display:grid;gap:28px;padding-top:clamp(20px,4vw,40px)}
.hero h1{font-size:clamp(44px,13.4vw,64px);line-height:1.08}
.hero h1 span{display:block;white-space:nowrap}
.lead{font-size:clamp(18px,2vw,21px);font-weight:600}
.pitch{display:grid;gap:18px;justify-items:start}
.go{display:flex;flex-wrap:wrap;gap:12px 22px;align-items:center}
.more{min-height:44px;display:inline-flex;align-items:center;font-weight:600}
.round{position:relative;aspect-ratio:1;width:min(100%,600px);justify-self:center;margin-bottom:-13%}
.round svg{display:block;width:100%;height:100%;overflow:visible}
.seat{fill:#fff;transition:fill .2s}
.seat.lit{fill:var(--text)}
.cloth{fill:var(--brand)}
.plate{position:absolute;inset:23%;border:0;border-radius:50%;background:#fff;color:var(--text);display:grid;align-content:center;justify-items:center;gap:6px;text-align:center;text-decoration:none;font:700 clamp(15px,1.7vw,19px)/1.3 var(--hei);cursor:pointer;transition:transform .12s ease-out}
.plate b{font:900 clamp(38px,11vw,72px)/1.05 var(--hei);white-space:nowrap}
.plate i{font-style:normal;color:var(--brand);text-decoration:underline;text-underline-offset:.2em}
.plate:not([data-phase=done]) b{color:var(--brand)}
.plate:focus-visible{outline:4px solid var(--text);outline-offset:4px}

.band{padding-block:clamp(60px,8.5vw,116px)}
.band .wrap{display:grid;grid-template-columns:minmax(0,1fr);gap:clamp(24px,3vw,40px)}
.pale{background:var(--bg)}
.ground{background:var(--ground);color:var(--on-ground)}
.intro{display:grid;gap:16px;align-content:start}
.play{display:grid;grid-template-columns:minmax(0,1fr);gap:20px;min-width:0}
.play fieldset{border:0;margin:0;padding:0;min-width:0}
.play legend{padding:0;font-weight:700}
.hint{font-size:15px;color:var(--muted)}
.ground .hint{color:var(--on-ground)}
.after{margin:24px 0 0}
.play-row{display:flex;flex-wrap:wrap;gap:12px}
.screen{overflow:hidden;border:clamp(5px,.8vw,10px) solid var(--text);border-radius:clamp(14px,2vw,24px);background:var(--text)}
.screen img,.three img{display:block;width:100%;height:auto}
.three{list-style:none;margin:0;padding:0;display:grid;gap:28px}
.three li{display:grid;grid-template-columns:minmax(0,46%) minmax(0,1fr);gap:16px;align-items:center}
.three img{border:6px solid var(--text);border-radius:26px}
.looks{display:grid;gap:20px}

.log{margin:0;padding:0;list-style:none;display:grid;gap:8px}
.log li{display:grid;grid-template-columns:86px minmax(0,1fr);gap:0 12px;padding:12px 18px;border-radius:18px;background:#fff}
.log time{font:700 16px/1.7 var(--digits);font-variant-numeric:tabular-nums;color:var(--muted)}
.log small{grid-column:2;font-size:15px;color:var(--muted)}
.log .empty{display:block;color:var(--muted)}

.works{list-style:none;margin:0;padding:0;display:grid;gap:10px}
.works li{display:flex;flex-wrap:wrap;justify-content:space-between;gap:0 14px;padding:14px 22px;border-radius:26px;background:var(--brand);color:var(--on-brand);transition:background-color .25s,color .25s,box-shadow .25s}
.works li[data-ok=false]{background:none;color:inherit;box-shadow:inset 0 0 0 2px currentColor}
.net{transition:background-color .3s,color .3s}
.net[data-cut]{background:var(--text);color:#fff}
.net[data-cut] .plug:focus-visible{outline-color:#fff}
.plug{justify-self:start;display:inline-flex;align-items:center;gap:14px;min-height:64px;padding:8px 28px 8px 10px;border:0;border-radius:99px;background:var(--bg);color:var(--text);font:700 19px/1.2 var(--hei);cursor:pointer}
.plug i{width:84px;height:48px;border-radius:99px;background:var(--muted);position:relative;transition:background-color .2s}
.plug i::after{content:"";position:absolute;inset:5px auto 5px 5px;width:38px;border-radius:50%;background:#fff;transition:transform .2s cubic-bezier(.2,.8,.3,1)}
.plug[aria-checked=true] i{background:var(--brand)}
.plug[aria-checked=true] i::after{transform:translateX(36px)}
.plug b{white-space:nowrap}
.plug span{min-width:3em;white-space:nowrap;text-align:left;font-weight:400}

.from strong{font:900 clamp(40px,7vw,64px)/1.1 var(--digits);color:var(--brand)}
.price-box{display:grid;gap:24px}
.price-in{display:grid;gap:20px;align-content:center}
.people{display:flex;flex-wrap:wrap;align-items:center;gap:8px 16px;font-weight:700}
.people-n{white-space:nowrap}
.people input{width:4.2em;min-height:56px;padding:0 14px;border:2px solid var(--field);border-radius:18px;background:#fff;color:var(--text);font:800 26px/1 var(--digits);text-align:right}
.play input[type=range]{width:100%;height:44px;margin:0;accent-color:var(--brand)}
.addon{display:flex;align-items:center;gap:12px;min-height:48px;cursor:pointer}
.addon input{flex:none;width:24px;height:24px;margin:0;accent-color:var(--brand)}
.addon b{margin-left:auto;white-space:nowrap;font-family:var(--digits)}
.price-out{display:grid;gap:10px;align-content:center;padding:clamp(26px,4vw,44px);border-radius:44px;background:var(--brand);color:var(--on-brand)}
.total{font:900 clamp(44px,8vw,80px)/1.05 var(--digits);font-variant-numeric:tabular-nums}
.total.ask{font:900 28px/1.3 var(--hei)}
.total.ask span{display:inline-block}
.price-out dl{margin:0;display:grid}
.price-out dl div{display:flex;flex-wrap:wrap;justify-content:space-between;gap:0 16px;padding:8px 0;border-top:1px solid #ffffff66}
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
.when input{min-height:52px;padding:0 16px;border:2px solid var(--field);border-radius:18px;background:#fff;color:var(--text);font:600 18px/1 var(--hei);max-width:100%}
.keep{list-style:none;margin:0;padding:0;display:grid;gap:0}
.keep li{position:relative;display:grid;gap:2px;align-content:start;padding:0 0 28px 44px}
.keep li::before{content:"";position:absolute;left:0;top:3px;width:24px;height:24px;border-radius:50%;background:var(--brand)}
.keep li:not(:last-child)::after{content:"";position:absolute;left:10px;top:32px;bottom:3px;border-left:4px dotted var(--border)}
.keep time{font:800 22px/1.3 var(--digits);font-variant-numeric:tabular-nums}
.keep span{color:var(--muted)}

.steps{list-style:none;margin:0;padding:0;display:grid;gap:12px}
.steps li{display:grid;gap:2px;padding:20px 26px;border-radius:32px;background:#fff}
.steps b{font-size:20px}
.steps span{color:var(--muted)}
.faq details{border-bottom:2px dotted var(--border)}
.faq summary{cursor:pointer;min-height:56px;padding:14px 0;font:700 18px/1.55 var(--hei)}
.faq details p{padding:0 0 20px;max-width:42em}

.end{background:var(--ground);color:var(--on-ground);overflow:hidden;padding-top:clamp(56px,8vw,100px)}
.disc{width:min(100%,680px);margin:0 auto -9%;aspect-ratio:1;border-radius:50%;position:relative;display:grid;place-items:center}
.disc::before,.disc::after{content:"";position:absolute;inset:var(--spill,0);border-radius:50%}
.disc::before{background:radial-gradient(closest-side,var(--brand) 0 81%,#0000 81.4%)}
.disc::after{border:clamp(24px,7.4vw,52px) dotted #fff}
.disc>div{position:relative;z-index:1;width:62%;aspect-ratio:1;border-radius:50%;background:#fff;color:var(--text);display:grid;align-content:center;justify-items:center;gap:clamp(8px,1.6vw,16px);text-align:center;padding:4%}
.disc h2{font-size:clamp(21px,5.6vw,42px)}
.disc p{font-size:clamp(14px,1.7vw,16px);line-height:1.55}

.foot{position:relative;padding-block:44px;background:var(--text);color:#fff}
.foot .wrap{display:grid;gap:22px}
.foot .guides{grid-column:1/-1}
.foot nav{display:flex;flex-wrap:wrap;gap:0 24px}
.foot nav a{min-height:44px;display:inline-flex;align-items:center}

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
.doc .draft{border:2px solid var(--brand);border-radius:24px;padding:14px 22px;margin-bottom:28px;font-weight:700}

@media (min-width:760px){
.calc{grid-template-columns:minmax(0,1.2fr) minmax(0,1fr);gap:36px}
.grid tbody th{min-width:6.5em}
.three{grid-template-columns:repeat(3,minmax(0,1fr));gap:clamp(24px,4vw,64px)}
.three li{grid-template-columns:1fr;align-content:start}
.band .pair{grid-template-columns:repeat(2,minmax(0,1fr));gap:clamp(36px,6vw,88px);align-items:start}
.looks{grid-template-columns:repeat(3,minmax(0,1fr))}
.works{grid-template-columns:repeat(2,minmax(0,1fr))}
.price-box{grid-template-columns:repeat(2,minmax(0,1fr));gap:clamp(28px,5vw,72px)}
.keep{grid-auto-flow:column;grid-auto-columns:minmax(0,1fr)}
.keep li{padding:44px 20px 0 0}
.keep li:not(:last-child)::after{left:34px;right:10px;top:13px;bottom:auto;border-left:0;border-top:4px dotted var(--border)}
.steps{grid-template-columns:repeat(4,minmax(0,1fr))}
.steps li{padding:26px 24px;align-content:start;gap:8px}
.foot .wrap{grid-template-columns:1fr auto;align-items:start}
.foot .wrap>p:last-child{grid-column:1/-1}
}
@media (min-width:900px){
.hero .wrap{grid-template-columns:minmax(0,1fr) minmax(0,46%);align-items:center}
.hero h1{font-size:clamp(56px,6.2vw,84px)}
.pitch{padding-bottom:60px}
.round{margin-bottom:-12%}
}
@media (max-width:480px){.scope{font-size:15px}.disc{--spill:-36px;margin-block:36px calc(36px - 9%)}.disc>div{width:calc(66% + 47px)}.plug{gap:10px;padding-right:18px}.prices{font-size:15px}.prices :is(th,td){padding-right:6px}.prices :is(th,td):last-child{padding-right:0}.prices [data-tier] th{white-space:nowrap}.log li{grid-template-columns:78px minmax(0,1fr);padding-inline:14px}.doc table,.doc tbody,.doc tr,.doc td,.doc th{display:block}.doc thead{display:none}.doc td{border-bottom:0;padding:0 0 4px}.doc tr{padding:12px 0;border-bottom:1px solid var(--border)}.doc tbody th{border:0;padding:0 0 4px}.doc td[data-l]::before{content:attr(data-l) "：";color:var(--muted)}}
@media (prefers-reduced-motion:no-preference){.round svg[data-phase=spin]{animation:turn 1.7s cubic-bezier(.3,.1,.1,1)}.plate[data-phase=done] b{animation:pop .3s cubic-bezier(.2,.8,.3,1)}.log li{animation:in .25s ease-out}}
@media (prefers-reduced-motion:reduce){html{scroll-behavior:auto}.play *,.net{transition:none!important}}
@keyframes turn{to{transform:rotate(360deg)}}
@keyframes pop{from{transform:scale(.8);opacity:0}}
@keyframes in{from{transform:translateY(8px);opacity:0}}
`;
