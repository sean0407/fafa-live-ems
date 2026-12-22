/**
 * 舞台的抽獎規則與得獎者總覽從哪裡來（AC-DRW-13）：
 * 現場離線進行、而且跟著同一台電腦的控台視窗時，用控台視窗算的；其他時候都向伺服器讀。
 * 房間連線閃斷、暫時跟著控台視窗但控台說還在線上時也照讀，不會整頁變空白。
 */
export const boardFromConsole = (following: boolean, consoleOffline: boolean): boolean => following && consoleOffline;
