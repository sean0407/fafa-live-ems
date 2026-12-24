// 示範區告訴場景的事：拉到幾個人、網路斷了沒。場景（宴會廳、摸彩箱、燈牆）跟著變。

export interface Cues { people: number; total: string; cut: boolean }
let cues: Cues = { people: 300, total: '', cut: false };
const subs = new Set<(c: Cues) => void>();
export const cue = (next: Partial<Cues>) => { cues = { ...cues, ...next }; subs.forEach((f) => f(cues)); };
export const onCue = (f: (c: Cues) => void) => { subs.add(f); f(cues); };
