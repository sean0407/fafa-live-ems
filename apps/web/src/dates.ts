/** 台灣時間的今天（YYYY-MM-DD），給日期欄位的 min、max 用 */
export const taipeiToday = (): string => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
