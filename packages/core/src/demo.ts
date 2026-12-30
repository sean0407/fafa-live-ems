import { DEFAULT_RULES, type PrizeAnimation } from './draw.js';
import type { IntroKind } from './color.js';
import type { Question } from './quiz.js';

// 示範資料：每個組織一建好就有一場「尾牙test」，報到、抽獎、問答都能跑完，也能重來。人名、公司都是虛構的。

const PEOPLE: [name: string, department: string][] = [
  ['林冠宇', '業務部'], ['陳怡君', '業務部'], ['張家豪', '業務部'], ['黃雅婷', '業務部'], ['吳承恩', '業務部'], ['劉心怡', '業務部'],
  ['蔡明哲', '行銷部'], ['楊佩珊', '行銷部'], ['許志偉', '行銷部'], ['鄭雨柔', '行銷部'], ['謝宗翰', '行銷部'], ['郭思妤', '行銷部'],
  ['洪俊傑', '研發部'], ['曾淑芬', '研發部'], ['邱柏睿', '研發部'], ['廖婉婷', '研發部'], ['賴建宏', '研發部'], ['周子晴', '研發部'],
];

/** 活動日：放在試用期限之後，示範活動到期自己刪掉之前都還沒到活動日 */
export const DEMO_DAYS_AHEAD = 60;
export const DEMO_NAME = '尾牙test';

/** 名單 18 人（試用上限 20 人，留 2 個給自己和同事）、每 6 人一桌 */
export const DEMO_ROSTER = PEOPLE.map(([name, department], i) => ({
  employeeNo: `D${String(i + 1).padStart(3, '0')}`, name, department, table: `第 ${Math.floor(i / 6) + 1} 桌`,
}));

/** 正式控台和彩排一開始就算已報到的人數（正式的那一份寫在資料庫的 app.demo_fill）：前兩桌到了（馬上能抽獎），第三桌留給測試的人用手機報到 */
export const DEMO_HERE = 12;

/** 示範活動預設的照片（圖片本身在伺服器） */
export type DemoPicture = 'coffee' | 'tablet' | 'ticket' | 'host' | 'band' | 'boss';

/** 三位出場的人：主持人、表演團體、長官 */
export const DEMO_INTROS: { kind: IntroKind; name: string; title: string; line: string; picture: DemoPicture }[] = [
  { kind: 'host', name: '林佳穎', title: '今晚的主持人', line: '準備好一起嗨了嗎？', picture: 'host' },
  { kind: 'show', name: '星光鼓樂團', title: '開場表演', line: '用鼓聲打開今晚的好運', picture: 'band' },
  { kind: 'guest', name: '張志宏', title: '總經理', line: '感謝大家這一年的努力', picture: 'boss' },
];

/** 三個獎項、三種動畫，照抽的順序（小獎先抽） */
export const DEMO_PRIZES: { name: string; quantity: number; perDraw: number; animation: PrizeAnimation; rules: typeof DEFAULT_RULES; picture: DemoPicture }[] = [
  { name: '三獎 咖啡機', quantity: 3, perDraw: 3, animation: 'cards', rules: DEFAULT_RULES, picture: 'coffee' },
  { name: '二獎 平板電腦', quantity: 2, perDraw: 1, animation: 'balls', rules: DEFAULT_RULES, picture: 'tablet' },
  { name: '頭獎 雙人機票', quantity: 1, perDraw: 1, animation: 'slot', rules: DEFAULT_RULES, picture: 'ticket' },
];

export const DEMO_QUIZ: { name: string; questions: Question[] } = {
  name: '尾牙小學堂',
  questions: [
    { kind: 'single', text: '傳統的尾牙是農曆哪一天？', options: ['十二月十六日', '十二月二十四日', '一月十五日', '十一月十五日'], answer: 0, limit: 20, points: 'standard' },
    { kind: 'single', text: '尾牙傳統上祭拜的是哪一位神明？', options: ['媽祖', '土地公', '月下老人', '文昌帝君'], answer: 1, limit: 20, points: 'standard' },
    { kind: 'truefalse', text: '尾牙常吃的刈包，外形像錢包，有發財的意思。', options: ['對', '錯'], answer: 0, limit: 15, points: 'double' },
  ],
};
