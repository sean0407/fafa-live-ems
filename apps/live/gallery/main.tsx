// 舞台樣張（只給測試用，不會打包進正式的檔案）：不用後端，直接把舞台每一種畫面用假資料畫出來。
// e2e/t02-stage-gallery.spec.ts 會開這一頁，量每個畫面有沒有超出畫框、字有沒有被切到，並存截圖。
// 網址參數：theme（roundtable、newspaper、broadcast、ticket）、state（下面 STATES 的鍵）、primary（主辦主色）、
// bg=1（有背景圖）、logo=1（square 是正方形的）、marks=1（試用、彩排、離線都標）、sheet=a,b,c（一頁排很多個畫面）、total=18（名單人數，只影響立體場景）。
import { normalizeStageFont } from '@fafa/core/stage-custom';
import { LAYOUT_START, type LayoutView, type StageLayout, type ViewLayout } from '@fafa/core/stage-layout';
import { topName } from '@fafa/ui/stage-rules';
import '@fafa/ui/base.css';
import { scenePhoto } from '@fafa/core/theme';
import '@fafa/ui/fonts.css';
import '@fafa/ui/stage.css';
import '@fafa/ui/stage-scenes.css';
import '../src/live.css';
import { useEffect, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { DEFAULT_WINNER_DISPLAY, type WinnerDisplay } from '@fafa/core/winner';
import { toShow } from '@fafa/ui/stage-scene';
import { buildLook, normalizeShade, normalizeTheme, publicLook, type PublicLook } from '@fafa/core/color';
import type { DrawPrize, DrawView, DrawWinner, QuizView, StageIntro as IntroPage, TeamView } from '@fafa/protocol';
import { StagePicture, StageStandby, StageView, StageWelcome, type StageViewName } from '../src/Stage';
import { HOLD } from '../src/Rescue';
import { StageDraw } from '@fafa/ui/stage-draw';
import { StageIntro } from '@fafa/ui/stage-intro';
import { StageRules, StageWinners } from '../src/StageBoard';
import { autoDrawRules } from '@fafa/core/rules';
import { StageQuiz } from '@fafa/ui/stage-quiz';
import { StageTeam } from '../src/StageTeam';

const EVENT = '2027 春酒晚會';
const OWN = { title: '感謝每一位夥伴把今年最難的事都做完了今晚請放心吃喝玩樂抽大獎明年我們再一起出發喔', sub: '晚宴六點半準時開始請先入座囉喔喔', welcome: '歡迎回家辛苦了今晚好好放鬆一下吧', rules: '今晚怎麼抽請大家先看清楚這幾條喔', winners: '今晚的幸運兒都在這裡恭喜大家得獎', cheer: '恭喜 {人數} 位幸運夥伴請上台領獎' };
const LONG_EVENT = '長'.repeat(100);
const SURNAMES = '王林陳張李黃吳劉蔡楊許鄭謝郭洪曾邱廖賴周';
const GIVEN = ['小明', '志強', '美玲', '雅婷', '家豪', '淑芬', '俊傑', '怡君', '建宏', '佩珊', '柏翰', '詩涵', '宗翰', '欣怡', '冠宇', '雅筑', '承恩', '子晴', '宥廷', '品妍'];
const DEPTS = ['業務部', '研發一處', '財務部', '人資暨行政管理處', '客服中心'];
const person = (i: number): DrawWinner => ({ id: `w${i}`, n: `${SURNAMES[i % SURNAMES.length]}${GIVEN[(i * 7) % GIVEN.length]}`, d: DEPTS[i % DEPTS.length]! });
const people = (n: number) => Array.from({ length: n }, (_, i) => person(i));
const X_PRIZE = '普獎：超商禮券伍佰元（每位同仁限領一份，請於活動結束前至服務台兌換）';
const X_DEPT = '亞太區企業客戶暨策略夥伴發展事業群';
const X_PRIZE_60 = '董事長臨時加碼：超長獎項名稱－雙人來回機票與五星級飯店住宿券（含稅），另加贈全家福攝影禮券一張與年節禮盒一組，數量有限送完為止'.slice(0, 60);
const X_PROVIDER = '亞太區企業客戶暨策略夥伴發展事業群總經理室暨全球營運總部永續發展與企業社會責任推動委員會主任委員辦公室全體同仁敬贈謹此致意'.slice(0, 60);
const xPeople = (n: number): DrawWinner[] => Array.from({ length: n }, (_, i) => ({ id: `x${i}`, n: `歐陽菲菲菲菲・Alexandria Montgomery-Wellington ${i + 1}`, d: X_DEPT }));
const svg = (body: string, w = 320, h = 120) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${body}</svg>`)}`;
const LOGO = svg('<rect width="320" height="120" fill="#fff"/><circle cx="60" cy="60" r="36" fill="#1c2f7a"/><rect x="116" y="38" width="170" height="18" fill="#1c2f7a"/><rect x="116" y="66" width="110" height="14" fill="#c4381f"/>');
/** 正方形的 logo：白底板要跟著是正方形 */
const SQUARE = svg('<rect width="200" height="200" fill="#fff"/><circle cx="100" cy="100" r="80" fill="#1c2f7a"/>', 200, 200);
const PHOTO = svg('<rect width="400" height="300" fill="#dfe6ee"/><circle cx="200" cy="150" r="90" fill="#f4c534"/><rect x="60" y="230" width="280" height="30" fill="#35b98a"/>', 400, 300);
/** 明暗差到底的背景（白月、燈串、黑影、亮橘）：看字在最難的圖上還清不清楚 */
const BUSY = `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 900"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1b2a6b"/><stop offset=".55" stop-color="#ff8a3d"/><stop offset="1" stop-color="#ffd9a0"/></linearGradient></defs><rect width="1600" height="900" fill="url(#g)"/><circle cx="1180" cy="260" r="150" fill="#fff"/>${Array.from({ length: 26 }, (_, i) => `<circle cx="${30 + i * 62}" cy="${70 + (i % 5) * 26}" r="13" fill="#fff6c8"/>`).join('')}${Array.from({ length: 14 }, (_, i) => `<rect x="${i * 118}" y="${520 + ((i * 97) % 170)}" width="92" height="400" fill="${i % 3 ? '#05060c' : '#f7f7f7'}"/>`).join('')}</svg>`)}`;
const BG = svg('<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ff3b6b"/><stop offset=".5" stop-color="#ffd23f"/><stop offset="1" stop-color="#2bd4c5"/></linearGradient></defs><rect width="1920" height="1080" fill="url(#g)"/><g fill="#fff" opacity=".5"><circle cx="300" cy="260" r="180"/><circle cx="1500" cy="800" r="260"/></g>', 1920, 1080);

const prize = (over: Partial<DrawPrize> = {}): DrawPrize => ({ id: 'p1', name: '頭獎 旅遊券', animation: 'slot', image: null, quantity: 1, left: 1, kind: 'normal', provider: null, ...over });
const revealed = (winners: DrawWinner[], over: Partial<DrawPrize> = {}, more: Partial<{ round: number; redraw: boolean }> = {}): Extract<DrawView, { phase: 'revealed' }> =>
  ({ phase: 'revealed', prize: prize(over), count: winners.length, id: 'd1', seq: 1, round: 1, winners, ...more });
const OPTS = ['十年', '十五年', '二十年', '五年'];
const OPTS_40 = ['甲', '乙', '丙', '丁'].map((k) => `${k}：大約十年，從第一間辦公室開始算起的年資，創辦人常常提到那段日子，至今仍然難忘`.slice(0, 40));
const LONG_OPTS = ['大約 10 年，從第一間辦公室開始算起的年資，創辦人常常提到那段日子', '整整 15 年，今年剛好是十五週年的慶祝活動', '已經 20 年了，比大部分員工的年資都還要長', '還不到 5 年'];
const quiz = (over: Partial<QuizView>): QuizView => ({
  game: 'g1', name: '公司小學堂', total: 10, step: 3, phase: 'open', idx: 2, round: 1,
  q: { kind: 'single', text: '公司成立至今幾年？', options: OPTS, limit: 20, points: 'standard', image: null }, ...over,
});
const board = (n: number) => Array.from({ length: n }, (_, i) => ({ r: Math.min(i + 1, 10), n: person(i).n, s: 9800 - i * 420 }));
/** 問答的長名字：資料庫給前 20 個字；遮名最多 5 個字 */
const LONG_QUIZ = ['歐陽上官諸葛司馬慕容夏侯南宮皇甫東方百里', 'Alexandria Wellingto', '司徒瑪麗亞・巴蘇雅・諾幹・瓦歷斯・一二三', '林小明', '瓦歷斯・諾幹・淑芬'];
const longBoard = (n: number, ranks: number[]) => board(n).map((r, i) => ({ ...r, r: ranks[i] ?? 3, n: LONG_QUIZ[i % 5]!.slice(0, 20), s: 12_000 - i * 40 }));
const podium = (rows: ReturnType<typeof board>) => q(quiz({ phase: 'podium', board: rows, podium: { tiers: [3, 2, 1], shown: 3 } }));
const groups = (n: number) => Array.from({ length: n }, (_, i) => ({ r: i + 1, n: i === 3 ? '主桌' : `第 ${i + 1} 桌`, s: 8421.3 - i * 367.4, c: 12 - (i % 5) }));
const TEAMS = ['紅隊', '藍隊', '綠隊', '黃隊', '第 5 桌 研發一處與財務部聯隊', '第 6 桌', '第 7 桌', '第 8 桌', '第 9 桌', '第 10 桌', '第 11 桌', '第 12 桌', '第 13 桌', '第 14 桌'];
const team = (over: Partial<TeamView>, teams = 4): TeamView => ({
  game: 't1', name: '舉牌搶答', total: 8, step: 2, phase: 'question', idx: 1, teams: TEAMS.slice(0, teams), totals: TEAMS.slice(0, teams).map((_, i) => 300 - i * 20),
  q: { kind: 'single', text: '尾牙最大獎是什麼？', options: ['機車', '現金', '旅遊券', '神秘禮物'], limit: 0, points: 'double', image: null }, ...over,
});
const FAR = Date.now() + 14_000;

/** 全螢幕圖片的樣張：四個角都有色塊、外框貼著邊，被裁掉或變形一眼看得出來（中間是正圓）。 */
const picture = (w: number, h: number, text: string) => {
  const s = Math.min(w, h);
  const corner = (x: number, y: number, c: string) => `<rect x="${x}" y="${y}" width="${s * 0.12}" height="${s * 0.12}" fill="${c}"/>`;
  return svg(`<rect width="${w}" height="${h}" fill="#fdf6e3"/><rect x="6" y="6" width="${w - 12}" height="${h - 12}" fill="none" stroke="#b3261e" stroke-width="12"/>${corner(0, 0, '#c4301b')}${corner(w - s * 0.12, 0, '#1f6f43')}${corner(0, h - s * 0.12, '#123e9c')}${corner(w - s * 0.12, h - s * 0.12, '#7a4f00')}<circle cx="${w / 2}" cy="${h / 2}" r="${s * 0.3}" fill="#e8c468"/><text x="${w / 2}" y="${h / 2}" font-size="${s * 0.12}" text-anchor="middle" dominant-baseline="central" fill="#1b1a17">${text}</text>`, w, h);
};
const pic = (w: number, h: number, text: string): Shot => ({ view: 'image', node: () => <StagePicture src={picture(w, h, text)} /> });

const face = (w: number, h: number) => svg(`<rect width="${w}" height="${h}" fill="#cfd9e6"/><rect x="5" y="5" width="${w - 10}" height="${h - 10}" fill="none" stroke="#b3261e" stroke-width="10"/><circle cx="${w / 2}" cy="${h * 0.38}" r="${Math.min(w, h) * 0.2}" fill="#8a6d5a"/><ellipse cx="${w / 2}" cy="${h}" rx="${Math.min(w, h) * 0.42}" ry="${h * 0.36}" fill="#1c2f7a"/>`, w, h);
const intro = (over: Partial<Parameters<typeof StageIntro>[0]['intro']>, photo: string | null = null): Shot => {
  const i = { id: 'i', kind: 'guest' as const, name: '林美華', title: '總經理', line: '感謝大家這一年的努力', ...over, photo };
  return { view: 'intro', i, node: () => <StageIntro intro={i} photo={photo} /> };
};
const LONG_INTRO = { name: 'Alexandria Montgomery-Wellington 歐陽菲菲菲菲', title: '亞太區企業客戶暨策略夥伴發展事業群總經理暨全球永續發展與企業社會責任推動委員會主委', line: '從第一間辦公室開始一路陪著公司走過二十年，帶領團隊完成三次轉型，今晚要親自為大家揭曉年度最大獎並分享明年的三個新目標' };

interface Shot { view: StageViewName; /** 主辦自己排的位置 */ layout?: StageLayout; name?: string; /** 給立體場景用的抽獎狀態 */ d?: DrawView; /** 給立體場景用的出場頁 */ i?: IntroPage; play?: { spin: DrawView; reveal: DrawView }; display?: WinnerDisplay; node: (look: PublicLook) => ReactNode }
const free = <V extends LayoutView>(view: V, place: ViewLayout, node: (place: ViewLayout, look: PublicLook) => ReactNode): Shot => ({ view, layout: { [view]: place }, node: (look) => node(place, look) });
const freeIntro = (over: Parameters<typeof intro>[0], photo: string | null = null): Shot => {
  const was = intro(over, photo);
  return { ...was, layout: { intro: LAYOUT_START.intro }, node: (look) => <StageIntro intro={was.i!} photo={photo} place={LAYOUT_START.intro} logo={look.logo} /> };
};
const draw = (d: DrawView, display?: WinnerDisplay): Shot => ({ view: 'draw', d, display, node: (look) => <StageDraw draw={d} display={display} plain={look.theme === 'blank'} /> });
/** 又長又像的名字（前幾個字都一樣），混一些短的；伺服器給到 40 個字 */
const LONG_NAMES = [(i: number) => `歐陽菲菲菲菲・Alexandria Wellington 三世${i}`, (i: number) => `Christopher Bartholomew Montgomery ${i}`, (i: number) => `歐陽上官諸葛司馬${i}號`, (i: number) => person(i).n, (i: number) => `瓦歷斯・諾幹・${GIVEN[i % GIVEN.length]}`];
const LONG_DEPTS = ['研發部', '亞太區企業客戶暨策略夥伴發展事業群第二處', '業務一部', 'Global Strategic Partnership & Business Development', '財務部'];
const longPeople = (n: number): DrawWinner[] => Array.from({ length: n }, (_, i) => ({ id: `l${i}`, n: LONG_NAMES[i % 5]!(i + 1).slice(0, 40), d: LONG_DEPTS[(i * 3) % 5]!.slice(0, 30) }));
const withNo = (ws: DrawWinner[]) => ws.map((w, i) => ({ ...w, e: String(100 + i * 37).slice(-3) }));
const q = (v: QuizView): Shot => ({ view: 'quiz', node: (look) => <StageQuiz view={v} skew={0} theme={look.theme} /> });
const t = (v: TeamView): Shot => ({ view: 'quiz', node: (look) => <StageTeam view={v} theme={look.theme} /> });
/** 樣張網址加 ms=4000 可以轉久一點 */
const PLAY_MS = Number(new URLSearchParams(location.search).get('ms')) || 1500;
/** 先轉動再揭曉（量動畫順不順用）：轉 1.5 秒後換成揭曉。 */
function Play({ spin, reveal }: { spin: DrawView; reveal: DrawView }) {
  const [d, setD] = useState(spin);
  useEffect(() => { const t = setTimeout(() => setD(reveal), PLAY_MS); return () => clearTimeout(t); }, [reveal]);
  return <StageDraw draw={d} />;
}
const anim = (a: DrawPrize['animation'], n: number): { spin: DrawView; reveal: DrawView } => ({
  spin: { phase: 'spinning', prize: prize({ name: '普獎 精美保溫瓶', animation: a }), count: n, id: `p-${a}`, seq: 1, round: 1, sample: people(60).map((p) => p.n) },
  reveal: { ...revealed(people(n), { name: '普獎 精美保溫瓶', animation: a }), id: `p-${a}` },
});
const play = (a: DrawPrize['animation'], n: number): Shot => ({ view: 'draw', play: anim(a, n), node: () => <Play {...anim(a, n)} /> });
const FEED = { n: 128, total: 300, recent: people(9).map((p) => p.n.replace(/^(.).(.*)$/, '$1○$2')) };

export const STATES: Record<string, Shot> = {
  'standby': { view: 'standby', node: (look) => <StageStandby name={EVENT} logo={look.logo} state="before" /> },
  // 主辦自己排的位置（AC-CUS-06、07、08）：剛切過去的樣子、排到角落又放大、會疊到所以要自己縮的
  'free-standby': free('standby', LAYOUT_START.standby, (place, look) => <StageStandby name={EVENT} logo={look.logo} state="before" place={place} />),
  'free-standby-edge': free('standby', { title: { x: 98, y: 98, s: 160, a: 'r' }, sub: { x: 1, y: 40, s: 200, a: 'l' }, logo: { x: 2, y: 2, s: 150, a: 'l' } }, (place, look) => <StageStandby name={EVENT} logo={look.logo} state="before" texts={OWN} place={place} />),
  'free-welcome-qr': free('welcome', LAYOUT_START.welcome, (place, look) => <StageWelcome qr={{ url: 'https://example.test/a/ABCD2345', checkin: 'open' }} feed={FEED} online place={place} logo={look.logo} />),
  'free-welcome': free('welcome', LAYOUT_START.welcome, (place, look) => <StageWelcome qr={{ url: null, checkin: 'open' }} feed={FEED} online place={place} logo={look.logo} title={OWN.welcome} />),
  'free-welcome-tight-qr': free('welcome', { ...LAYOUT_START.welcome, title: { x: 38, y: 36, s: 200, a: 'l' } }, (place, look) => <StageWelcome qr={{ url: 'https://example.test/a/ABCD2345', checkin: 'open' }} feed={FEED} online place={place} logo={look.logo} title={OWN.welcome} />),
  'free-intro-photo': freeIntro({}, face(600, 800)),
  'free-intro-wide': freeIntro({ kind: 'show', name: '勁舞社', title: '開場熱舞', line: '' }, face(1600, 900)),
  'free-intro-text': freeIntro({}),
  'free-intro-long': freeIntro(LONG_INTRO, face(600, 800)),
  // 主辦自己改的標題，每一處都寫到上限（AC-CUS-01）
  'own-standby': { view: 'standby', node: (look) => <StageStandby name={EVENT} logo={look.logo} state="before" texts={OWN} /> },
  'own-welcome': { view: 'welcome', node: () => <StageWelcome qr={{ url: null, checkin: 'open' }} feed={FEED} online title={OWN.welcome} /> },
  'own-welcome-qr': { view: 'welcome', node: () => <StageWelcome qr={{ url: 'https://example.test/a/ABCD2345', checkin: 'open' }} feed={FEED} online title={OWN.welcome} /> },
  'own-rules': { view: 'rules', node: () => <StageRules lines={autoDrawRules([{ name: '頭獎', here: true, once: true }, { name: '二獎', here: true, once: true }])} title={OWN.rules} /> },
  'own-winners': { view: 'winners', node: () => <StageWinners board={{ rules: [], winners: [] }} display={{ show: 'name_dept', mask: false }} title={OWN.winners} /> },
  'own-cheer': { view: 'draw', node: () => <StageDraw draw={revealed(people(10))} cheer={OWN.cheer} /> },
  'own-cheer-redraw': { view: 'draw', node: () => <StageDraw draw={revealed(people(10), {}, { redraw: true })} cheer={OWN.cheer} /> },
  'own-cheer-1': { view: 'draw', node: () => <StageDraw draw={revealed(people(1))} cheer={OWN.cheer} /> },
  'hold': { view: 'standby', name: HOLD.title, node: (look) => <StageStandby name={HOLD.title} logo={look.logo} state="hold" /> },
  'standby-long': { view: 'standby', name: LONG_EVENT, node: (look) => <StageStandby name={LONG_EVENT} logo={look.logo} state="wait" /> },
  'welcome-qr': { view: 'welcome', node: () => <StageWelcome qr={{ url: 'https://example.test/a/ABCD2345', checkin: 'open' }} feed={FEED} online /> },
  'welcome-noqr': { view: 'welcome', node: () => <StageWelcome qr={{ url: null, checkin: 'open' }} feed={{ n: 0, total: 300, recent: [] }} online /> },
  'draw-ready': draw({ phase: 'ready', prize: prize(), count: 1, eligible: 286 }),
  'draw-ready-bonus': draw({ phase: 'ready', prize: prize({ kind: 'bonus', name: '董事長加碼紅包 現金三萬六千元整（含稅）與特休一天', provider: '董事長暨全體經營團隊', image: PHOTO }), count: 12, eligible: 240 }),
  'draw-spin-1': draw({ phase: 'spinning', prize: prize(), count: 1, id: 'd1', seq: 1, round: 1, sample: people(12).map((p) => p.n) }),
  'draw-spin-10': draw({ phase: 'spinning', prize: prize({ name: '三獎 氣炸鍋' }), count: 10, id: 'd1', seq: 1, round: 2, sample: people(12).map((p) => p.n) }),
  'draw-one': draw(revealed([{ id: 'w', n: '林志強', d: '業務部' }])),
  'draw-one-four': draw(revealed([{ id: 'w', n: '歐陽志強', d: '人資暨行政管理處' }], { kind: 'bonus', provider: '董事長', image: PHOTO, name: '董事長加碼紅包' })),
  'draw-one-long': draw(revealed([{ id: 'w', n: 'Alexander Wang-Chen', d: '海外事業群' }], { name: '年度特別貢獻獎暨最佳團隊合作精神獎', kind: 'assigned', provider: '總經理' })),
  'draw-one-void': draw(revealed([{ id: 'w', n: '林志強', d: '業務部', v: true }])),
  'draw-3': draw(revealed(people(3), { name: '二獎 雙人來回機票', image: PHOTO })),
  'draw-5': draw(revealed(people(5).map((p, i) => (i === 1 ? { ...p, v: true } : p)), { name: '三獎 氣炸鍋' }, { redraw: true })),
  'draw-10': draw(revealed(people(10), { name: '四獎 禮券兩千元' }, { round: 2 })),
  'draw-20': draw(revealed(people(20).map((p, i) => (i === 3 ? { ...p, v: true } : p)), { name: '五獎 超商禮券', image: PHOTO })),
  'draw-50': draw(revealed(people(120).map((p, i) => (i === 7 ? { ...p, n: '歐陽志強', v: true } : p)), { name: '普獎 精美保溫瓶與環保餐具組', kind: 'bonus' })),
  // 塞到上限：姓名、部門、獎項都很長（和 e2e/t08 的大量抽獎用同一種資料）
  'x-ready': draw({ phase: 'ready', prize: prize({ name: X_PRIZE, kind: 'bonus', provider: X_DEPT, image: PHOTO }), count: 120, eligible: 12345 }),
  // 獎項名稱 50 個字（l 字級的上限）、60 個字（xl 的上限），提供者 60 個字：整句都要放得完
  'x-ready-50': draw({ phase: 'ready', prize: prize({ name: '獎'.repeat(50), kind: 'bonus', provider: X_PROVIDER, image: PHOTO }), count: 120, eligible: 12345 }),
  'x-ready-60': draw({ phase: 'ready', prize: prize({ name: X_PRIZE_60, kind: 'bonus', provider: X_PROVIDER, image: PHOTO }), count: 2, eligible: 300 }),
  'x-ready-60-plain': draw({ phase: 'ready', prize: prize({ name: X_PRIZE_60, kind: 'bonus', provider: X_PROVIDER }), count: 2, eligible: 300 }),
  'x-spin-10': draw({ phase: 'spinning', prize: prize({ name: X_PRIZE, image: PHOTO }), count: 120, id: 'd1', seq: 1, round: 12, sample: xPeople(12).map((p) => p.n) }),
  'x-one': draw(revealed(xPeople(1), { name: X_PRIZE, kind: 'assigned', provider: X_DEPT, image: PHOTO })),
  'x-5': draw(revealed(xPeople(5).map((p, i) => (i === 1 ? { ...p, v: true } : p)), { name: X_PRIZE, image: PHOTO }, { redraw: true })),
  'x-10': draw(revealed(xPeople(10).map((p, i) => (i === 1 ? { ...p, v: true } : p)), { name: X_PRIZE, kind: 'bonus' }, { round: 12 })),
  'x-20': draw(revealed(xPeople(20).map((p, i) => (i === 1 ? { ...p, v: true } : p)), { name: X_PRIZE, image: PHOTO, kind: 'bonus' }, { round: 12, redraw: true })),
  'x-50': draw(revealed(xPeople(120).map((p, i) => (i === 1 ? { ...p, v: true } : p)), { name: X_PRIZE, image: PHOTO, kind: 'bonus' }, { round: 12, redraw: true })),
  // 得獎者顯示格式（T11b）：末三碼、遮名、只有姓名；最長的名字加上部門與末三碼
  'long-10': draw(revealed(longPeople(10), { name: X_PRIZE, kind: 'bonus' })),
  'long-20': draw(revealed(longPeople(20).map((p, i) => (i === 7 ? { ...p, v: true } : p)), { name: X_PRIZE, kind: 'bonus' })),
  'long-20-no': draw(revealed(withNo(longPeople(20)), { name: X_PRIZE, kind: 'bonus' }), { show: 'name_dept_no', mask: false }),
  'long-25': draw(revealed(longPeople(25), { name: '年度特別大獎：雙人來回機票與五星級飯店住宿券' })),
  'long-50': draw(revealed(longPeople(50).map((p, i) => (i === 7 ? { ...p, v: true } : p)), { name: X_PRIZE, kind: 'bonus' })),
  'show-no-10': draw(revealed(withNo(people(10)), { name: '四獎 禮券兩千元' }), { show: 'name_dept_no', mask: false }),
  'show-mask-10': draw(revealed(withNo(people(10)), { name: '四獎 禮券兩千元' }), { show: 'name_no', mask: true }),
  'show-name-3': draw(revealed(people(3), { name: '二獎 雙人來回機票' }), { show: 'name', mask: false }),
  'show-mask-one': draw(revealed(withNo([{ id: 'w', n: 'Alexander Wang-Chen', d: '海外事業群' }]), { name: '頭獎' }), { show: 'name_dept_no', mask: true }),
  'show-x-20': draw(revealed(withNo(xPeople(20)), { name: X_PRIZE, image: PHOTO }), { show: 'name_dept_no', mask: false }),
  'show-x-one': draw(revealed(withNo(xPeople(1)), { name: X_PRIZE, image: PHOTO }), { show: 'name_dept_no', mask: false }),
  // 出場頁（AC-ENT-01～05）：直式、橫式、沒有照片、只填名稱、塞到上限、罕見字
  'intro-portrait': intro({}, face(600, 800)),
  'intro-landscape': intro({ kind: 'show', name: '勁舞社', title: '開場熱舞', line: '' }, face(1600, 900)),
  'intro-text': intro({}),
  'intro-name': intro({ kind: 'host', name: '王小明', title: '', line: '' }),
  'intro-long-photo': intro(LONG_INTRO, face(1600, 900)),
  'intro-long': intro(LONG_INTRO),
  'intro-full': intro({ name: '長'.repeat(40), title: '職'.repeat(40), line: '介'.repeat(60) }, face(600, 800)),
  'intro-rare': intro({ name: '𠮷田堃喆', title: '𡘙事長', line: '游錫堃、王建煊、陶喆與𠮷野家' }, face(600, 800)),
  // 抽獎規則與得獎者總覽（T11c）
  'rules-auto': { view: 'rules', node: () => <StageRules lines={autoDrawRules([{ name: '頭獎', here: true, once: true }, { name: '二獎', here: true, once: true }])} /> },
  'rules-mixed': { view: 'rules', node: () => <StageRules lines={autoDrawRules([{ name: '頭獎 雙人來回機票', here: true, once: true }, { name: '二獎', here: false, once: false }, { name: X_PRIZE, here: true, once: false }, { name: '四獎', here: true, once: true }, { name: '五獎', here: true, once: true }])} /> },
  // 自訂的領獎說明寫到上限 80 個字
  'rules-claim': { view: 'rules', node: () => <StageRules lines={autoDrawRules([{ name: '頭獎 雙人來回機票', here: true, once: true }, { name: '二獎', here: false, once: false }], '請在九點半前到舞台左側服務台出示手機上的兌獎 QR 並簽名領獎；大型獎品由工作人員協助搬運，也可以登記地址，活動結束後七個工作天內寄到指定地點，逾時恕不受理。'.slice(0, 80))} /> },
  'rules-x': { view: 'rules', node: () => <StageRules lines={Array.from({ length: 8 }, (_, i) => `第 ${i + 1} 條：${'得獎者請於活動結束前到服務台出示手機上的領獎 QR 並簽名'.repeat(2)}`.slice(0, 37))} /> },
  'winners-200': { view: 'winners', node: () => <StageWinners board={{ rules: [], winners: [{ prize: '頭獎 雙人來回機票', list: withNo(people(1)) }, { prize: X_PRIZE, list: withNo(people(120)) }, { prize: '三獎', list: withNo(xPeople(79)) }] }} display={{ show: 'name_dept_no', mask: false }} /> },
  'winners-3': { view: 'winners', node: () => <StageWinners board={{ rules: [], winners: [{ prize: '二獎 雙人來回機票', list: people(3) }] }} display={{ show: 'name_dept', mask: true }} /> },
  'winners-x-20': { view: 'winners', node: () => <StageWinners board={{ rules: [], winners: [{ prize: X_PRIZE, list: withNo(xPeople(20)) }] }} display={{ show: 'name_dept_no', mask: false }} /> },
  'winners-long': { view: 'winners', node: () => <StageWinners board={{ rules: [], winners: [{ prize: X_PRIZE, kind: 'bonus', list: longPeople(25) }] }} display={{ show: 'name_dept', mask: false }} /> },
  'winners-empty': { view: 'winners', node: () => <StageWinners board={{ rules: [], winners: [] }} display={{ show: 'name_dept', mask: false }} /> },
  'cards-spin-50': draw(anim('cards', 50).spin),
  'cards-spin-2': draw(anim('cards', 2).spin),
  'cards-spin-3': draw(anim('cards', 3).spin),
  'slot-spin-2': draw(anim('slot', 2).spin),
  'slot-spin-6': draw(anim('slot', 6).spin),
  'slot-spin-20': draw(anim('slot', 20).spin),
  'slot-spin-50': draw(anim('slot', 50).spin),
  'balls-spin-10': draw(anim('balls', 10).spin),
  'cards-50': draw(anim('cards', 50).reveal),
  'balls-10': draw(anim('balls', 10).reveal),
  'play-slot-1': play('slot', 1),
  'play-slot-10': play('slot', 10),
  'play-cards-50': play('cards', 50),
  'play-balls-50': play('balls', 50),
  'quiz-lobby': q(quiz({ phase: 'lobby', q: undefined })),
  'quiz-lobby-qr': { view: 'quiz', node: (look) => <StageQuiz view={quiz({ phase: 'lobby', q: undefined })} skew={0} theme={look.theme} qr={{ url: 'https://example.test/a/ABCD2345', checkin: 'open' }} /> },
  'quiz-lobby-qr-long': { view: 'quiz', node: (look) => <StageQuiz view={{ ...quiz({ phase: 'lobby', q: undefined }), name: X_PRIZE }} skew={0} theme={look.theme} qr={{ url: 'https://example.test/a/ABCD2345#k=abcdefgh12345678', checkin: 'open' }} /> },
  'quiz-ready': q(quiz({ phase: 'ready', readyUntil: FAR, at: FAR })),
  'quiz-open': q(quiz({ phase: 'open', end: FAR, count: 86 })),
  // 作答進度條：一半左右、全部答完（作答的人比連著的手機多時也只到滿格）、四位數的人數
  'quiz-progress': q(quiz({ phase: 'open', end: FAR, count: 86, phones: 240 })),
  'quiz-progress-full': q(quiz({ phase: 'closed', count: 243, phones: 240 })),
  'quiz-progress-3000': q(quiz({ phase: 'open', end: FAR, count: 2786, phones: 3000, idx: 9, q: { kind: 'single', text: '請問'.repeat(60), options: LONG_OPTS, limit: 20, points: 'double', image: PHOTO } })),
  'quiz-open-long': q(quiz({ phase: 'open', end: FAR, count: 286, idx: 9, q: { kind: 'single', text: '請問'.repeat(60), options: LONG_OPTS, limit: 20, points: 'double', image: PHOTO } })),
  'quiz-open-mid': q(quiz({ phase: 'open', end: FAR, count: 12, q: { kind: 'truefalse', text: '我們公司的第一間辦公室，是在台北市大安區的一棟老公寓四樓，對嗎？', options: ['對', '不對'], limit: 20, points: 'none', image: null } })),
  'quiz-closed': q(quiz({ phase: 'closed', count: 240 })),
  'quiz-reveal': q(quiz({ phase: 'reveal', answer: 1, dist: [12, 180, 30, 18] })),
  // 選項 40 個字（上限）、正解是第一個：公布答案時整句都要看得到（有圖、沒圖各一張）
  'x-reveal-40': q(quiz({ phase: 'reveal', answer: 0, dist: [123, 45, 6, 0], q: { kind: 'single', text: '創辦人常提到的那段日子，公司在哪一年搬進現在的總部大樓？', options: OPTS_40, limit: 20, points: 'standard' } })),
  'x-reveal-40-image': q(quiz({ phase: 'reveal', answer: 0, dist: [123, 45, 6, 0], q: { kind: 'single', text: '創辦人常提到的那段日子，公司在哪一年搬進現在的總部大樓？', options: OPTS_40, limit: 20, points: 'standard', image: PHOTO } })),
  'quiz-reveal-long': q(quiz({ phase: 'reveal', answer: 0, voided: true, dist: [3, 1, 0, 0], q: { kind: 'single', text: '創辦人常提到的那段日子，公司在哪一年搬進現在的總部大樓？', options: LONG_OPTS, limit: 20, points: 'standard', image: PHOTO } })),
  'quiz-board': q(quiz({ phase: 'board', board: board(5) })),
  'quiz-board-15': q(quiz({ phase: 'board', board: board(15).map((r, i) => (i === 2 ? { ...r, n: 'Alexander Wang-Chen 業務部資深協理' } : r)) })),
  'quiz-board-empty': q(quiz({ phase: 'board', board: [] })),
  'quiz-podium-wait': q(quiz({ phase: 'podium', board: board(3), podium: { tiers: [3, 2, 1], shown: 0 } })),
  'quiz-podium': q(quiz({ phase: 'podium', board: board(3), podium: { tiers: [3, 2, 1], shown: 3 } })),
  'quiz-podium-mask': podium(board(3).map((r, i) => ({ ...r, n: ['歐○○○菲', 'A○○○y', '司○○○亞'][i]!, s: 12_000 }))),
  'quiz-podium-long': podium(longBoard(3, [1, 2, 3])),
  'quiz-podium-long-tie': podium(longBoard(3, [1, 1, 3])),
  'quiz-podium-long-5': podium(longBoard(5, [1, 1, 2, 3, 3])),
  'quiz-podium-long-12': podium(longBoard(12, [1, 1, 2, 2, 2, 2])),
  'quiz-board-long': q(quiz({ phase: 'board', board: longBoard(15, Array.from({ length: 15 }, (_, i) => i + 1)) })),
  'quiz-podium-12': q(quiz({ phase: 'podium', board: board(12).map((r, i) => ({ ...r, r: i < 2 ? 1 : i < 6 ? 2 : 3 })), podium: { tiers: [3, 2, 1], shown: 3 }, podiumMore: 8 })),
  'quiz-ended': q(quiz({ phase: 'ended', q: undefined })),
  // 各桌、各部門平均分（AC-QUZ-09）：一般、上榜最多的 15 列、部門名稱很長、還沒有人上榜；結束後的個人排行
  'quiz-tables': q(quiz({ phase: 'board', board: board(5), by: 'table', groups: groups(5) })),
  'quiz-tables-10': q(quiz({ phase: 'board', board: board(5), by: 'table', groups: groups(10) })),
  'quiz-tables-15': q(quiz({ phase: 'ended', q: undefined, board: board(5), by: 'table', groups: groups(15).map((r, i) => (i >= 9 ? { ...r, r: 10, s: 512.5 } : r)) })),
  // 同分太多列不下：寫明還有幾桌（AC-QUZ-09）
  'quiz-tables-more': q(quiz({ phase: 'board', board: board(5), by: 'table', groups: groups(15).map((r) => ({ ...r, r: 1, s: 500 })), groupsMore: { n: 123, tied: 123 } })),
  'x-depts-more': q(quiz({ phase: 'ended', q: undefined, board: board(5), by: 'dept', groups: groups(15).map((r, i) => (i >= 9 ? { ...r, r: 10, s: 512.5, n: `${X_DEPT}${i}` } : { ...r, n: `${X_DEPT}${i}` })), groupsMore: { n: 234, tied: 123 } })),
  'x-depts-10': q(quiz({ phase: 'ended', q: undefined, board: board(5), by: 'dept', groups: groups(10).map((r, i) => ({ ...r, n: i % 2 ? `${X_DEPT}${i}` : DEPTS[i % DEPTS.length]! + (i || ''), s: 123456.7 - i, c: 1234 })) })),
  'quiz-tables-empty': q(quiz({ phase: 'board', board: board(5), by: 'table', groups: [] })),
  'quiz-ended-person': q(quiz({ phase: 'ended', q: undefined, board: board(10), by: 'person' })),
  // 問答頒獎：不是抽獎，直接公布
  'draw-contest-3': draw(revealed(people(3), { name: '問答冠軍獎', kind: 'contest', provider: '總經理' })),
  'team-lobby': t(team({ phase: 'lobby', q: undefined })),
  'team-question': t(team({})),
  'team-answer': t(team({ phase: 'answer', answer: 2 })),
  'team-scores': t(team({ phase: 'scores', gained: TEAMS.map((_, i) => (i % 3 === 0 ? 20 : 0)) }, 14)),
  'team-final': t(team({ phase: 'final' }, 6)),
  // 全螢幕圖片（AC-LIV-01）：滿版橫式、直式菜單、超寬的贊助商橫幅
  'image-wide': pic(1920, 1080, '節目表'),
  'image-portrait': pic(1080, 1920, '菜單'),
  'image-banner': pic(1920, 320, '贊助商'),
  'blackout': { view: 'blackout', node: () => null },
};

function Frame({ state, params }: { state: string; params: URLSearchParams }) {
  const shot = STATES[state];
  const [won, setWon] = useState(false);
  useEffect(() => { const t = setTimeout(() => setWon(true), PLAY_MS); return () => clearTimeout(t); }, []);
  if (!shot) return <p>沒有這個畫面：{state}</p>;
  const marks = params.get('marks') === '1';
  const base = publicLook(buildLook('00000000-0000-4000-8000-000000000000', { theme: normalizeTheme(params.get('theme')), primary: params.get('primary'), trial: marks, rehearsal: marks, assets: {} }));
  // solid=1：演立體場景（要真的顯示卡）；seated 只有歡迎牆用
  const solid = params.get('solid') === '1';
  const look: PublicLook = { ...base, font: normalizeStageFont(params.get('font')), layout: shot.layout ?? {}, logo: params.get('logo') === '1' ? LOGO : params.get('logo') === 'square' ? SQUARE : null, bg: params.get('bg') === '1' ? BG : params.get('bg') === 'busy' ? BUSY : null, shade: normalizeShade(params.has('shade') ? Number(params.get('shade')) : null) };
  const show = solid ? toShow({ view: shot.view, own: state.startsWith('own-') ? { texts: OWN } : shot.layout ? { layout: shot.layout } : null, name: shot.name ?? EVENT, brand: look.primary, font: look.font, feed: state === 'welcome-noqr' ? { n: 0, total: 300 } : params.get('total') ? { n: Math.ceil(Number(params.get('total')) * 0.66), total: Number(params.get('total')) } : FEED, recent: state === 'welcome-noqr' ? [] : FEED.recent, qr: state.endsWith('welcome-qr'), draw: (shot.play ? (won ? shot.play.reveal : shot.play.spin) : shot.d) ?? null, intro: shot.i ?? null, photo: scenePhoto(look), display: shot.display ?? DEFAULT_WINNER_DISPLAY, reduced: false }) : null;
  return (
    <StageView show={show} flat={!solid} look={look} name={topName(shot.view, shot.name ?? EVENT, state.startsWith('own-') ? OWN : {}, null, state.endsWith('welcome-qr'))} settled loaded scene={shot.view === 'blackout' ? 'blackout' : shot.view === 'standby' ? 'standby' : shot.view} view={shot.view} offline={marks} seated={state.startsWith('standby') ? 0 : state === 'welcome-noqr' ? 0 : state === 'welcome-qr' ? FEED.n / FEED.total : 0.94} aside={(state === 'welcome-qr') || state.startsWith('quiz-lobby-qr')}>
      {shot.node(look)}
    </StageView>
  );
}

const params = new URLSearchParams(location.search);
const sheet = params.get('sheet');
createRoot(document.getElementById('root')!).render(
  sheet
    ? (
      <div style={{ display: 'grid', gridTemplateColumns: `repeat(${params.get('cols') ?? 3}, minmax(0, 1fr))`, gap: 8, padding: 8, background: '#222' }}>
        {(sheet === 'all' ? Object.keys(STATES) : sheet.split(',')).map((s) => (
          <figure key={s} style={{ margin: 0 }} data-state={s}>
            <div className="gallery-cell" style={{ aspectRatio: '16 / 9', display: 'grid' }}><Frame state={s} params={params} /></div>
            <figcaption style={{ color: '#ddd', font: '12px/1.6 ui-monospace, monospace' }}>{s}</figcaption>
          </figure>
        ))}
      </div>
    )
    : <div className="stage"><Frame state={params.get('state') ?? 'standby'} params={params} /></div>,
);
