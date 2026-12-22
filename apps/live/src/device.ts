/**
 * 這台裝置（這個瀏覽器）的編號：第一次用到時產生的亂數，存在這個瀏覽器裡。
 * 主控權綁定裝置：重新整理、關掉再開都還是同一台。它等於這台裝置的通行碼，只會送給伺服器，不顯示在畫面上。
 */
const KEY = 'fafa-device';

export function deviceId(): string {
  try {
    const have = localStorage.getItem(KEY);
    if (have && /^[A-Za-z0-9-]{16,64}$/.test(have)) return have;
  } catch { /* 存不了就每次開頁面用一個新的（下面） */ }
  const id = typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : Array.from(crypto.getRandomValues(new Uint8Array(16)), (b: number) => b.toString(16).padStart(2, '0')).join('');
  try { localStorage.setItem(KEY, id); } catch { /* 無痕模式：這次開著的期間還是同一個（下面記在記憶體） */ }
  memory ??= id;
  return memory;
}
let memory: string | null = null;
