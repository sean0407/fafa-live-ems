/** 判斷「今天」用的時鐘。只有測試會換掉：測試用固定的活動日期，不能過了那一天就全部失敗。 */
export const clock = { now: (): number => Date.now() };
