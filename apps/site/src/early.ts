// 首頁開頭就跑的一小段（不是模組，會擋住第一次畫圖，所以不匯入任何東西）：
// 先決定這一頁要不要替場景留位子。等互動程式載好才決定的話，網路慢的人會看到下面的內容往下跳。
{
  const root = document.documentElement;
  const kind = { hall: 'webgl2', wall: 'webgl' }[root.dataset.style ?? ''];
  // 省流量模式不載；這台電腦沒有顯示卡可以畫也不載
  let can = !(navigator as { connection?: { saveData?: boolean } }).connection?.saveData;
  if (can && kind) {
    const gl = document.createElement('canvas').getContext(kind, { failIfMajorPerformanceCaveat: true }) as WebGLRenderingContext | null;
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
    can = !!gl;
  }
  if (can) root.dataset.at = 'hero'; else root.dataset.stage = 'off';
  // 互動程式載不到：把位子收回來，和沒有程式時一樣
  addEventListener('error', (e) => { if (e.target instanceof HTMLScriptElement) delete root.dataset.at; }, true);
}
