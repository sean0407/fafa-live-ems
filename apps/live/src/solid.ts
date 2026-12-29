import { useState } from 'react';

// 這台電腦要不要演立體場景：主辦在後台選的是整場活動用哪一種，這裡只管這一台（舊電腦、只有平面投影機時可以關掉）。
export const SOLID_KEY = 'fafa.stage.flat';
const read = () => { try { return localStorage.getItem(SOLID_KEY) !== '1'; } catch { return true; } };

export interface Solid { on: boolean; set(on: boolean): void }
export function useSolid(): Solid {
  const [on, setOn] = useState(read);
  return { on, set: (next) => { setOn(next); try { if (next) localStorage.removeItem(SOLID_KEY); else localStorage.setItem(SOLID_KEY, '1'); } catch { /* 存不了：這次開著的時候照樣有效 */ } } };
}
