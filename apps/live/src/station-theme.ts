import { normalizeHex, normalizeTheme } from '@fafa/core/color';
import { applyTheme } from '@fafa/core/theme-apply';

// 報到站整頁跟著活動主題（T02d）。登入、輸入 PIN 的畫面還不知道這場活動的主題：
// 用這台上次記下的（只存主題名稱與主色，不是個資），沒有就用預設的摸彩券。

const key = (eventCode: string) => `fafa.station.look.${eventCode}`;

export function rememberedStationLook(eventCode: string): { theme: string; primary: string | null } {
  try {
    const v = JSON.parse(localStorage.getItem(key(eventCode)) ?? 'null') as { theme?: unknown; primary?: unknown } | null;
    // 存下來的東西不直接信任：主題名稱與色碼重新檢查一次
    return { theme: normalizeTheme(v?.theme), primary: normalizeHex(typeof v?.primary === 'string' ? v.primary : null) };
  } catch {
    return { theme: normalizeTheme(null), primary: null };
  }
}

/** 套用這場活動的主題；有拿到活動的主視覺（look）就記下來，下次登入畫面也用它。 */
export function applyStationLook(eventCode: string, look?: { theme?: unknown; primary?: string | null } | null): void {
  const use = look ? { theme: normalizeTheme(look.theme), primary: normalizeHex(look.primary ?? null) } : rememberedStationLook(eventCode);
  applyTheme(document.documentElement, use.theme, use.primary, 'tool');
  // 只是上次記下的主題（主辦可能已經換了）：先用系統字型，不為了可能過時的主題抓 1 MB 的字型檔
  if (!look) document.documentElement.dataset.fonts = 'system';
  if (look) {
    try { localStorage.setItem(key(eventCode), JSON.stringify(use)); } catch { /* 存不了就算了 */ }
  }
}
