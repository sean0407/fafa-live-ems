// 官網的樣式：延續「摸彩券」主題（顏色由 core 的 themeVars 算，寫在頁面的 :root）。
// 票券是唯一的視覺主角：開場一大張，後面只在「賓客會看到什麼」用小張。
export const SITE_CSS = `
@font-face{font-family:"FaFa Slab";src:url("/fonts/fafa-slab-800.woff2") format("woff2");font-weight:800;font-display:swap;unicode-range:U+0020-007E}
@font-face{font-family:"FaFa Site";src:url("/fonts/fafa-site-900-2.woff2") format("woff2");font-weight:900;font-display:swap}
:root{--hei:"PingFang TC","Noto Sans TC","Noto Sans CJK TC","Microsoft JhengHei",system-ui,sans-serif;--black:"FaFa Site","PingFang TC","Noto Sans TC","Noto Sans CJK TC","Microsoft JhengHei",sans-serif;--slab:"FaFa Slab","Rockwell",Georgia,serif;--ming:"Songti TC","Noto Serif TC","Noto Serif CJK TC",serif}
*,*::before,*::after{box-sizing:border-box}
html{scroll-behavior:smooth;-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--text);font:400 17px/1.75 var(--hei);overflow-wrap:anywhere}
.wrap{width:min(1120px,100% - 40px);margin-inline:auto}
h1,h2,h3{font-family:var(--black);font-weight:900;line-height:1.25;margin:0;text-wrap:balance}
h2{font-size:clamp(28px,4.6vw,46px)}
h3{font-size:20px}
p{margin:0}
a{color:inherit;text-underline-offset:.2em}
a:focus-visible,summary:focus-visible{outline:3px solid var(--num);outline-offset:3px}
.skip{position:absolute;left:-999px}
.skip:focus{left:12px;top:12px;z-index:9;background:var(--card);color:var(--on-card);padding:12px 16px}
.top{background:var(--ground);color:var(--on-ground)}
.top .wrap{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:0 24px;padding-block:8px}
.mark{font:900 20px/1 var(--black);text-decoration:none;min-height:44px;display:flex;align-items:center}
.top nav{display:flex;gap:4px;margin-inline:-10px}
.top nav a{min-height:44px;padding:0 10px;display:flex;align-items:center;font-size:16px;text-decoration:none}
.top nav a:hover,.top nav a[aria-current]{text-decoration:underline}
.btn{display:inline-flex;align-items:center;justify-content:center;min-height:52px;padding:0 26px;border-radius:4px;font:700 18px/1.2 var(--hei);text-decoration:none;background:var(--card);color:var(--on-card)}
.btn:hover{background:#fff}
.btn.dark{background:var(--primary);color:var(--primary-text)}
.btn.dark:hover{background:var(--text)}

.hero{background:var(--ground);color:var(--on-ground);position:relative;overflow:hidden;isolation:isolate}
.hero::before,.end::before{content:"";position:absolute;inset:-20%;z-index:-1;opacity:.1;background:repeating-radial-gradient(circle at 15% 110%,currentColor 0 1px,transparent 1px 15px),repeating-radial-gradient(circle at 95% -20%,currentColor 0 1px,transparent 1px 19px)}
.hero .wrap{padding-block:clamp(32px,6vw,72px) clamp(56px,8vw,104px);display:grid;gap:clamp(36px,5vw,60px)}
.pitch{display:grid;gap:20px;justify-items:start}
.hero h1{font-size:min(10.6vw,44px);line-height:1.14;letter-spacing:.01em}
.hero h1 span{display:inline-block}
.hero .lead{font-size:clamp(18px,2vw,21px);max-width:32em}
.go{display:flex;flex-wrap:wrap;gap:12px 22px;align-items:center}
.go a:not(.btn){min-height:44px;display:inline-flex;align-items:center}
figure{margin:0}
figcaption{margin-top:18px;font-size:15px}

.ticket{--r:16px;--stub:29%;position:relative;color:var(--on-card);display:grid;grid-template-columns:var(--stub) 1fr;background:var(--card);-webkit-mask:radial-gradient(circle var(--r) at var(--stub) 0,#0000 98%,#000) top/100% 51% no-repeat,radial-gradient(circle var(--r) at var(--stub) 100%,#0000 98%,#000) bottom/100% 51% no-repeat;mask:radial-gradient(circle var(--r) at var(--stub) 0,#0000 98%,#000) top/100% 51% no-repeat,radial-gradient(circle var(--r) at var(--stub) 100%,#0000 98%,#000) bottom/100% 51% no-repeat}
.lift{filter:drop-shadow(0 14px 18px #0005)}
.stub{border-right:2px dashed var(--card-line);padding:clamp(14px,3vw,38px);display:flex;flex-direction:column;justify-content:space-between;gap:12px;min-width:0}
.face{padding:clamp(14px,3vw,38px) clamp(16px,3.6vw,46px);display:flex;flex-direction:column;justify-content:flex-end;min-width:0;position:relative}
.big{font:900 1em/1.05 var(--black);overflow-wrap:normal;white-space:nowrap}
.num{font-family:var(--slab);font-weight:800;color:var(--num)}
.hero .ticket{min-height:clamp(200px,36vw,430px);transform:rotate(-1.2deg);--r:clamp(10px,1.8vw,20px)}
.hero .stub .big{font-size:clamp(22px,5.6vw,70px)}
.hero .stub p{font-size:clamp(13px,1.7vw,20px);font-weight:700;line-height:1.35}
.hero .stub .num{display:block;font-size:clamp(17px,4.3vw,52px);line-height:1.2;white-space:nowrap}
.hero .face .big{font-size:clamp(46px,15vw,184px)}
.hero .face .row{border-top:1.5px solid;margin-top:clamp(10px,2vw,24px);padding-top:clamp(8px,1.4vw,16px);display:flex;justify-content:space-between;gap:12px;font:900 clamp(15px,2.6vw,32px)/1.2 var(--black)}
.stamp{position:absolute;right:clamp(12px,3vw,40px);top:clamp(12px,2.4vw,32px);width:clamp(56px,11.5vw,132px);aspect-ratio:1;border:clamp(2px,.5vw,6px) solid var(--num);border-radius:50%;color:var(--num);display:grid;place-items:center;font:900 clamp(15px,3.2vw,38px)/1 var(--black);transform:rotate(-13deg)}

section.band{padding-block:clamp(64px,9vw,120px)}
.band .wrap{display:grid;gap:clamp(28px,4vw,48px)}
.intro{display:grid;gap:14px;max-width:42em}
.paper{background:var(--surface)}
.dark{background:var(--ground);color:var(--on-ground)}

.night{list-style:none;margin:0;padding:0;display:grid;gap:clamp(36px,5vw,56px)}
.night li{display:grid;gap:16px}
.night .say{display:grid;gap:6px;align-content:center;max-width:30em}
.night .ticket{--r:9px;--stub:112px;grid-template-columns:var(--stub) 1fr;min-height:148px;background:#fffdf7}
.night .lift{max-width:520px;width:100%;filter:drop-shadow(0 1px 1px #0003) drop-shadow(0 8px 14px #1b1a1733)}
.night .stub{padding:16px 12px;justify-content:center;align-items:center;text-align:center;gap:4px}
.night .face{padding:18px 20px;justify-content:center;gap:2px}
.night .stub .num{font-size:44px;line-height:1}
.night .stub .big{font-size:26px}
.night .face .big{font-size:27px;line-height:1.3;white-space:normal}
.keys{display:grid;grid-template-columns:repeat(4,1fr);gap:6px}
.keys b{min-height:62px;display:grid;place-items:center;font:800 25px/1 var(--slab);border-radius:4px}

.log{margin:0;padding:0;list-style:none;border-top:2px solid var(--text)}
.log li{display:grid;grid-template-columns:96px 1fr;gap:2px 20px;padding:16px 0;border-bottom:1px solid var(--border)}
.log time{font:800 18px/1.6 var(--slab);color:var(--num)}
.log small{grid-column:2;font-size:16px;color:var(--muted)}

.ask{display:grid;gap:14px}
.ask .q{background:var(--card);color:var(--on-card);padding:clamp(20px,3.4vw,40px);font:900 clamp(24px,4vw,46px)/1.35 var(--black)}
.opts{list-style:none;margin:0;padding:0;display:grid;gap:10px}
.opts li{display:grid;grid-template-columns:66px 1fr auto;align-items:stretch;background:var(--card);color:var(--on-card);font:900 clamp(18px,2.2vw,24px)/1.3 var(--black)}
.opts li>b{display:grid;place-items:center;font:800 27px/1 var(--slab);min-height:64px}
.opts li>span{padding:14px 18px;align-self:center}
.opts li>i{font:700 16px/1 var(--hei);align-self:center;padding-right:18px;color:var(--num)}

.split{display:grid;gap:36px}
.split ul,.plain{margin:0;padding:0;list-style:none;display:grid}
.split h3{padding-bottom:12px;border-bottom:2px solid var(--text)}
.split li{padding:14px 0;border-bottom:1px solid var(--border)}

.looks{display:grid;gap:28px 18px}
.looks figure{container-type:inline-size}
.looks figcaption{margin-top:10px;font-size:17px}
.look{background:var(--ground);color:var(--on-ground);aspect-ratio:16/9;display:grid;position:relative;overflow:hidden}
.look b{font:900 21cqw/1.05 var(--f);white-space:nowrap}
.look small{font:900 6cqw/1.2 var(--f)}
.look[data-look=ticket]{place-items:center}
.look .ticket{width:88%;aspect-ratio:2.25;--r:2.4cqw;--stub:27%}
.look .stub,.look .face{padding:4cqw}
.look .face{justify-content:center}
.look .ticket b{font-size:17cqw}
.look[data-look=newspaper]{align-content:center;justify-items:center;padding:5cqw;gap:2cqw}
.look[data-look=newspaper] small{justify-self:stretch;text-align:center;background:var(--brand);color:var(--on-brand);padding:1cqw}
.look[data-look=newspaper]::after{content:"";justify-self:stretch;border-top:1.2cqw double var(--line);margin-top:1cqw}
.look[data-look=broadcast]{align-content:end;padding:0 0 7cqw 7cqw;gap:2cqw}
.look[data-look=broadcast] small{justify-self:start;background:var(--brand);color:var(--on-brand);padding:1cqw 5cqw 1cqw 3cqw;clip-path:polygon(0 0,100% 0,calc(100% - 3cqw) 100%,0 100%)}
.steps{margin:0;padding:0;list-style:none;display:grid;gap:0}
.steps li{display:grid;gap:4px;padding:20px 0;border-top:1px solid var(--border)}
.steps li:first-child{border-top:2px solid var(--text)}

.prices{width:100%;border-collapse:collapse;font-size:clamp(17px,2vw,20px)}
.prices caption{text-align:left;padding-bottom:12px;color:var(--muted);font-size:16px}
.prices th,.prices td{text-align:left;padding:16px 8px 16px 0;border-bottom:1px solid var(--border);vertical-align:baseline}
.prices thead th{border-bottom:2px solid var(--text);font-size:16px;padding-block:8px;white-space:nowrap}
.prices tbody th{font-weight:700}
.prices th span{white-space:nowrap}
.prices .num{font-size:1.25em;white-space:nowrap}
.prices td:last-child{padding-right:0;white-space:nowrap}
.terms{display:grid;gap:10px;max-width:44em}

.faq{border-top:2px solid var(--text)}
.faq details{border-bottom:1px solid var(--border)}
.faq summary{cursor:pointer;min-height:60px;padding:16px 0;font:700 19px/1.5 var(--hei)}
.faq details p{padding:0 0 22px;max-width:42em}

.end{background:var(--ground);color:var(--on-ground);position:relative;overflow:hidden;isolation:isolate}
.end .wrap{justify-items:start;gap:22px}

.foot{padding-block:44px;background:var(--text);color:var(--bg)}
.foot .wrap{display:grid;gap:22px}
.foot nav{display:flex;flex-wrap:wrap;gap:0 24px}
.foot nav a{min-height:44px;display:inline-flex;align-items:center}

.doc .wrap{max-width:760px;padding-block:clamp(36px,6vw,72px) 96px;display:block}
.doc h1{font-size:clamp(32px,5.6vw,52px);margin-bottom:20px}
.doc h2{font-size:25px;margin:48px 0 12px}
.doc p,.doc li{margin-bottom:10px}
.doc ul,.doc ol{padding-left:1.4em;margin:0 0 12px}
.doc table{width:100%;border-collapse:collapse;margin:8px 0 16px}
.doc th,.doc td{text-align:left;vertical-align:top;padding:12px 12px 12px 0;border-bottom:1px solid var(--border)}
.draft{border:2px solid var(--num);padding:14px 18px;margin-bottom:28px;font-weight:700}

@media (min-width:760px){
.hero h1{font-size:clamp(44px,5vw,72px)}
.night li{grid-template-columns:minmax(0,520px) minmax(0,1fr);gap:clamp(28px,5vw,72px);align-items:center}
.night li:nth-child(even){grid-template-columns:minmax(0,1fr) minmax(0,520px)}
.night li:nth-child(even) .say{order:-1;justify-self:end}
.opts{grid-template-columns:1fr 1fr}
.split{grid-template-columns:1fr 1fr;gap:clamp(36px,6vw,88px)}
.looks{grid-template-columns:repeat(2,1fr)}
.looks figure:first-child{grid-column:1/-1}
.looks figure:first-child .look{aspect-ratio:21/9}
.looks figure:first-child .ticket{width:auto;height:84%}
.steps li{grid-template-columns:220px 1fr;gap:28px;padding:24px 0}
.log li{grid-template-columns:130px 1fr}
.foot .wrap{grid-template-columns:1fr auto;align-items:start}
.foot .wrap>p:last-child{grid-column:1/-1}
}
@media (max-width:480px){.prices .num{font-size:1.05em}.prices{font-size:16px}.doc table,.doc tbody,.doc tr,.doc td,.doc th{display:block}.doc thead{display:none}.doc td{border-bottom:0;padding:0 0 4px}.doc tr{padding:12px 0;border-bottom:1px solid var(--border)}.doc tbody th{border:0;padding:0 0 4px}}
@media (prefers-reduced-motion:reduce){html{scroll-behavior:auto}}
`;
