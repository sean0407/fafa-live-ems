import { useEffect, useState } from 'react';
import { lookColors, type Theme } from '@fafa/core/color';
import type { BoxLook } from '@fafa/ui/stage-box';

// 「換成你們公司的樣子」選的東西：上面那一段的大螢幕和手機也一起換。只留在這個瀏覽器的這一頁。

/** 示範的大螢幕和手機，一打開就用和官網同一路的產品風格 */
const START: Record<string, Theme> = { hall: 'roundtable', box: 'ticket', wall: 'broadcast' };

interface Mine { name: string; theme: Theme; primary: string | null; logo: string | null }
let state: Mine = { name: '2027 春酒晚會', theme: START[document.documentElement.dataset.style ?? ''] ?? 'roundtable', primary: null, logo: null };
const subs = new Set<() => void>();
export const setMine = (next: Partial<Mine>) => { state = { ...state, ...next }; subs.forEach((f) => f()); };

export function useMine(): Mine & { look: BoxLook } {
  const [, tick] = useState(0);
  useEffect(() => { const f = () => tick((n) => n + 1); subs.add(f); return () => { subs.delete(f); }; }, []);
  const c = lookColors(state.primary, state.theme);
  return { ...state, look: { theme: state.theme, primary: c.primary, onPrimary: c.onPrimary, custom: state.primary !== null, logo: state.logo, bg: null, bgSmall: null, trial: false } };
}
