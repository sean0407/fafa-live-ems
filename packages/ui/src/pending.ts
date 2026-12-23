// 「按下去了，還在等伺服器」：等超過一下子，按鈕底部出現跑動的短線（樣子在 base.css 的 aria-busy）。
// 按鈕停用時字會變淡，但看不出是在處理還是不能按；網路慢的會場常常要等一兩秒。
// 只記「這一下按的是哪一顆」：定時的輪詢、連線恢復後的補傳不會標到任何按鈕。
// 按分頁換過去、那一頁接著讀資料，算是這一下引起的：標在那個分頁上。

let pressed: HTMLButtonElement | null = null;
const waiting = new WeakMap<HTMLButtonElement, number>();

if (typeof document !== 'undefined') {
  document.addEventListener('click', (e) => {
    const button = e.target instanceof Element ? e.target.closest('button') : null;
    pressed = button;
    // 這一下的處理程式（含送出表單）都跑完就忘掉，之後的請求不算這顆按鈕的
    setTimeout(() => { if (pressed === button) pressed = null; }, 0);
  }, true);
}

/** 把請求包起來：如果是按鈕按下去發的，等待期間標在那顆按鈕上。結果與錯誤原樣回傳。 */
export function whilePressed<T>(work: Promise<T>): Promise<T> {
  const button = pressed;
  if (!button) return work;
  waiting.set(button, (waiting.get(button) ?? 0) + 1);
  button.setAttribute('aria-busy', 'true');
  const done = () => {
    const left = (waiting.get(button) ?? 1) - 1;
    waiting.set(button, left);
    if (left <= 0) button.removeAttribute('aria-busy');
  };
  work.then(done, done);
  return work;
}
