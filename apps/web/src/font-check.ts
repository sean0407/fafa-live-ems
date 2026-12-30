import { themeMark, type StageFont, type Theme } from '@fafa/core';

const PX = 40;
const WEIGHT = 900;

export interface FontCheck {
  /** 這台電腦哪個字型都顯示不出來（會變成方框或空白） */
  missing: string[];
  /** 舞台大字的字型裡沒有、會改用別的字型顯示（看起來和其他字不一樣） */
  fallback: string[];
  /** 這台電腦上舞台大字實際用的字型（找不到就是 null，這時只看 missing） */
  stageFont: string | null;
}

/** 舞台大字（--f-head）在這個主題（主辦選了字體就是那一套）的字型清單，照 packages/ui 的樣式算出來。 */
function headStack(theme: Theme, font: StageFont | null): string[] {
  const box = document.createElement('div');
  box.className = 'stage-frame';
  box.setAttribute('data-theme', themeMark(theme)['data-theme']);
  if (font) { box.setAttribute('data-font', font); box.setAttribute('data-fonts', 'web'); }
  box.setAttribute('aria-hidden', 'true');
  box.style.cssText = 'position:absolute;left:-9999px;top:0;visibility:hidden';
  const span = document.createElement('span');
  span.style.fontFamily = 'var(--f-head)';
  box.appendChild(span);
  document.body.appendChild(box);
  const stack = getComputedStyle(span).fontFamily;
  box.remove();
  return stack.split(',').map((f) => f.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
}

const GENERIC = new Set(['serif', 'sans-serif', 'monospace', 'system-ui', 'cursive', 'fantasy', 'ui-serif', 'ui-sans-serif']);

/**
 * 名單字型檢查（AC-DRW-12）：在這台電腦上把每個字畫出來比對。
 * - 顯示不出來：畫出來是空白，或和隔壁碼位畫出來一模一樣（顯示不出來的字會畫成同一個替代方框；真正的字不會和別的字一模一樣）。
 * - 舞台字型沒有：先找出舞台大字在這台電腦實際用的字型（清單裡第一個裝了的），
 *   同一個字用「那個字型，後備明體」和「那個字型，後備黑體」各畫一次，不一樣就表示用到了後備字型。
 * 只畫在記憶體裡的小畫布上，不會送出任何東西。
 */
export async function checkChars(chars: string[], theme: Theme, font: StageFont | null = null): Promise<FontCheck> {
  const canvas = document.createElement('canvas');
  canvas.width = PX * 2; canvas.height = PX * 2;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return { missing: [], fallback: [], stageFont: null };
  const draw = (ch: string, font: string): string => {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.font = font;
    ctx.textBaseline = 'middle';
    ctx.fillText(ch, PX / 4, PX);
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let h = 2166136261;
    let ink = 0;
    for (let i = 3; i < data.length; i += 4) { const a = data[i]!; if (a) ink++; h = Math.imul(h ^ a, 16777619); }
    return ink === 0 ? '' : String(h >>> 0);
  };
  const withFallback = (family: string, ch: string) => [
    draw(ch, `${WEIGHT} ${PX}px "${family}", serif`),
    draw(ch, `${WEIGHT} ${PX}px "${family}", sans-serif`),
  ];
  const text = chars.join('');
  let stageFont: string | null = null;
  for (const family of headStack(theme, font)) {
    if (GENERIC.has(family)) break;
    // 帶進來的字型檔只在用到時才下載：先叫它把這些字要用的部分載進來（電腦內建的字型這一步什麼都不做）
    try { await document.fonts.load(`${WEIGHT} ${PX}px "${family}"`, text.slice(0, 2000) || '永'); } catch { /* 載不到就當作沒有 */ }
    // 這台電腦有這個字型：常用字不管後備是什麼都畫得一樣
    const [a, b] = withFallback(family, '永');
    if (a && a === b) { stageFont = family; break; }
  }
  const sys = `${WEIGHT} ${PX}px serif`;
  const missing: string[] = [];
  const fallback: string[] = [];
  for (const ch of chars) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0x80) continue; // 英數字每台電腦都有
    const me = draw(ch, sys);
    const near = [cp - 1, cp + 1].filter((c) => c > 0x80).map((c) => draw(String.fromCodePoint(c), sys));
    if (me === '' || near.includes(me)) { missing.push(ch); continue; }
    if (stageFont) {
      const [a, b] = withFallback(stageFont, ch);
      if (a !== b) fallback.push(ch);
    }
  }
  return { missing, fallback, stageFont };
}
