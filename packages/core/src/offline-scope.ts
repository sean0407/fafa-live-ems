/** 會場斷網、切換成離線之後，哪些照樣能用。官網的純文字版和互動開關都讀這一份；離線功能改了要一起改。 */
export const OFFLINE_SCOPE: readonly (readonly [what: string, works: boolean])[] = [
  ['報到站掃碼、搜尋、現場新增', true], ['控台抽獎、作廢、重抽', true], ['大螢幕揭曉，畫面和音效都在', true], ['控台核銷領獎', true], ['以桌為單位的問答', true],
  ['賓客手機上的中獎通知', false], ['用手機作答的個人問答', false], ['在報到站領獎', false], ['指定頒獎', false], ['接在另一台電腦上的大螢幕', false],
];
