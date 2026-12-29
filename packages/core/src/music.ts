/**
 * 背景音樂與氣氛音效（AC-BGM）：有哪些曲子、每種場景放哪一首、現在該放什麼。
 * 後台、控台、舞台、房間共用同一套規則。檔案在 /music/，來源與授權登記在 design/ASSETS.md。
 */
export type MusicMode = 'auto' | 'manual';
/** 可以各選一首的場景。抽獎規則跟抽獎用同一首；自訂圖片不換音樂。 */
export const MUSIC_SPOTS = ['welcome', 'standby', 'host', 'show', 'guest', 'draw', 'quiz', 'winners'] as const;
export type MusicSpot = (typeof MUSIC_SPOTS)[number];
export const SPOT_LABELS: Record<MusicSpot, string> = { welcome: '歡迎牆', standby: '待機', host: '主持人出場', show: '表演團體出場', guest: '貴賓出場', draw: '抽獎', quiz: '問答', winners: '得獎者總覽' };

/** loop：循環一圈幾秒（檔案從 LOOP_FROM 秒開始循環，接頭就對得上） */
export interface Track { id: string; name: string; by: string; file: string; loop: number }
export const LOOP_FROM = 0.25;
const OURS = '程式合成';
export const TRACKS: Track[] = [
  { id: 'starlight', name: '星光', by: OURS, file: 'starlight-9a38a0f8.m4a', loop: 50.526327 },
  { id: 'spotlight', name: '聚光燈', by: OURS, file: 'spotlight-7d49fd4a.m4a', loop: 31.47542 },
  { id: 'triumph', name: '凱旋', by: OURS, file: 'triumph-f019b5fa.m4a', loop: 40 },
  { id: 'suspense', name: '懸念', by: OURS, file: 'suspense-4c9a0cd7.m4a', loop: 30.967732 },
  { id: 'quickfire', name: '搶答', by: OURS, file: 'quickfire-51eb932b.m4a', loop: 29.090907 },
];
export const SFX = [
  { id: 'applause', name: '掌聲', file: 'applause-724c21da.m4a' },
  { id: 'cheer', name: '歡呼', file: 'cheer-02757bc9.m4a' },
  { id: 'drumroll', name: '鼓聲', file: 'drumroll-901b9105.m4a' },
  { id: 'fanfare', name: '號角', file: 'fanfare-e169c29a.m4a' },
  { id: 'boom', name: '禮炮', file: 'boom-660c2b76.m4a' },
  { id: 'correct', name: '答對', file: 'correct-51b58020.m4a' },
  { id: 'wrong', name: '答錯', file: 'wrong-71cad432.m4a' },
  { id: 'trombone', name: '可惜', file: 'trombone-f243d12c.m4a' },
] as const;
/** 舞台自己會響的提示音：抽獎滾動、揭曉、倒數、開始作答、時間到、公布答案 */
export const CUES = {
  tick: 'cue-tick-41b45eb1.m4a',
  reveal: 'cue-reveal-fe0ff08f.m4a',
  count: 'cue-count-461f0322.m4a',
  go: 'cue-go-f8432e9e.m4a',
  end: 'cue-end-452255ae.m4a',
  answer: 'cue-answer-828544a1.m4a',
} as const;
export type SfxId = (typeof SFX)[number]['id'];
export const isSfx = (v: unknown): v is SfxId => SFX.some((s) => s.id === v);
export const musicUrl = (file: string): string => `/music/${file}`;
/** 每種場景推薦的，最前面那一首是沒選時用的 */
export const RECOMMENDED: Record<MusicSpot, [string, ...string[]]> = {
  welcome: ['starlight', 'spotlight', 'triumph'],
  standby: ['starlight', 'suspense', 'spotlight'],
  host: ['spotlight', 'triumph', 'quickfire'],
  show: ['spotlight', 'quickfire', 'triumph'],
  guest: ['triumph', 'spotlight', 'starlight'],
  draw: ['suspense', 'quickfire', 'spotlight'],
  quiz: ['quickfire', 'suspense', 'spotlight'],
  winners: ['triumph', 'spotlight', 'starlight'],
};
/** 選「不放音樂」 */
export const NO_MUSIC = 'none';
const TRACK_ID = /^[a-z0-9-]{1,24}$/;
export const isTrackId = (v: unknown): v is string => typeof v === 'string' && TRACK_ID.test(v);
/** 主辦自己的音樂（AC-BGM-08）：檔案只在舞台那台電腦，房間只知道代號和名稱 */
export interface OwnSong { id: string; name: string }
export const OWN_LIMIT = 20;
const OWN_NAME = 20;
export const isOwnTrack = (v: unknown): v is string => typeof v === 'string' && /^my-[0-9a-f]{8}$/.test(v);
export const newOwnId = (): string => `my-${crypto.randomUUID().slice(0, 8)}`;
/** 檔名變成曲名：去掉副檔名。一次要把 20 首的名稱放進一則訊息，所以會切短；不會把一個字切成兩半。 */
export function ownName(file: string): string {
  // eslint-disable-next-line no-control-regex -- 就是要拿掉控制字元
  const clean = file.replace(/\.[a-z0-9]{2,4}$/i, '').replace(/[\u0000-\u001f\u007f"\\]/g, ' ').trim() || '沒有名稱';
  if (clean.length <= OWN_NAME) return clean;
  let out = '';
  for (const c of clean) { if (out.length + c.length > OWN_NAME - 1) break; out += c; }
  return `${out}…`;
}
export function toOwnSongs(v: unknown): OwnSong[] | null {
  if (!Array.isArray(v) || v.length > OWN_LIMIT) return null;
  const out: OwnSong[] = [];
  for (const x of v as unknown[]) {
    if (!Array.isArray(x) || !isOwnTrack(x[0]) || typeof x[1] !== 'string' || x[1].length === 0 || x[1].length > OWN_NAME) return null;
    out.push({ id: x[0], name: x[1] });
  }
  return out;
}
/** 這台放不出來的自己的音樂（不在這台、檔案壞了）當作沒選過：照原本該放的放。手動時沒有「原本該放的」，改放待機推薦的，不會變成沒聲音 */
export const withoutLost = (state: MusicState, has: (id: string) => boolean): MusicState =>
  Object.values(state.picks).every((t) => !isOwnTrack(t) || has(t)) ? state : { ...state, picks: Object.fromEntries(Object.entries(state.picks).flatMap(([k, t]) => (!isOwnTrack(t) || has(t) ? [[k, t]] : k === 'manual' ? [[k, RECOMMENDED.standby[0]]] : []))) };
/** 後台能選的：內建的曲子或不放音樂 */
export const isBuiltIn = (v: unknown): v is string => v === NO_MUSIC || TRACKS.some((t) => t.id === v);
export const trackOf = (id: string | null | undefined): Track | null => TRACKS.find((t) => t.id === id) ?? null;

/** 後台的設定。沒選過的場景不記（照 RECOMMENDED 的第一首）。 */
export interface MusicSettings { mode: MusicMode; spots: Partial<Record<MusicSpot, string>> }
/** 資料庫或舊資料包給的不直接信任：看不懂的當作沒選 */
export function toMusicSettings(v: unknown): MusicSettings {
  const o = (v && typeof v === 'object' ? v : {}) as { mode?: unknown; spots?: unknown };
  const spots = (o.spots && typeof o.spots === 'object' ? o.spots : {}) as Record<string, unknown>;
  return { mode: o.mode === 'manual' ? 'manual' : 'auto', spots: Object.fromEntries(MUSIC_SPOTS.flatMap((k) => (isTrackId(spots[k]) ? [[k, spots[k]]] : []))) };
}

/**
 * 現場控台調的（房間記著，換一台主控也接得下去）。
 * picks：今晚在控台換過的曲子。鍵是場景、某一頁出場的編號、image（自訂圖片），手動時是 manual。
 */
export interface MusicState { on: boolean; vol: number; picks: Record<string, string> }
export const MUSIC_START: MusicState = { on: true, vol: 70, picks: {} };
const PICK_KEY = /^(?:[a-z]{4,8}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
/** 最多記幾個：一則即時訊息上限 1 KB，再多就放不下 */
export const MAX_PICKS = 12;
/** 換一首。記滿了就忘掉最早換的那一個（那裡回到後台選的）。 */
export function withPick(state: MusicState, key: string, track: string): MusicState {
  const rest = Object.entries(state.picks).filter(([k]) => k !== key);
  return { ...state, on: true, picks: Object.fromEntries([...rest.slice(-(MAX_PICKS - 1)), [key, track]]) };
}
export function toMusicState(v: unknown): MusicState | null {
  const o = v as { on?: unknown; vol?: unknown; picks?: unknown } | null;
  if (!o || typeof o !== 'object' || typeof o.on !== 'boolean' || !Number.isInteger(o.vol) || (o.vol as number) < 0 || (o.vol as number) > 100 || !o.picks || typeof o.picks !== 'object' || Array.isArray(o.picks)) return null;
  const picks = Object.entries(o.picks as Record<string, unknown>);
  if (picks.length > MAX_PICKS || picks.some(([k, t]) => !PICK_KEY.test(k) || !isTrackId(t))) return null;
  return { on: o.on, vol: o.vol as number, picks: Object.fromEntries(picks) as Record<string, string> };
}

export interface MusicAt { /** 大螢幕的場景（Scene） */ scene: string; /** 出場頁：哪一頁、哪一類、後台有沒有另外指定 */ intro?: { id: string; kind: 'host' | 'show' | 'guest'; music?: string | null } | null }
/** 全黑與救場：音樂停下來，結束後接回去 */
export const musicStops = (scene: string): boolean => scene === 'blackout' || scene === 'hold';
/** 這個畫面用哪一種場景的音樂；自訂圖片、全黑、救場是 null */
export function musicSpot({ scene, intro }: MusicAt): MusicSpot | null {
  if (scene === 'intro') return intro?.kind ?? 'host';
  if (scene === 'rules') return 'draw';
  return (MUSIC_SPOTS as readonly string[]).includes(scene) ? (scene as MusicSpot) : null;
}
/** 在控台換首時記在哪一個鍵 */
export const pickKey = (mode: MusicMode, at: MusicAt): string => (mode === 'manual' ? 'manual' : at.scene === 'intro' && at.intro ? at.intro.id : musicSpot(at) ?? 'image');
/**
 * 現在該放哪一首：曲子的代號、NO_MUSIC（安靜），或 undefined（不換，繼續放原本的）。
 * 先看控台今晚換過的，再看後台指定給這一頁的、這種場景的，都沒有就用推薦的第一首。
 */
export function musicNow(settings: MusicSettings, state: MusicState, at: MusicAt): string | undefined {
  if (settings.mode === 'manual') return state.picks.manual ?? NO_MUSIC;
  if (musicStops(at.scene)) return undefined;
  const mine = state.picks[pickKey('auto', at)];
  if (mine) return mine;
  const spot = musicSpot(at);
  if (!spot) return undefined;
  return (at.scene === 'intro' ? at.intro?.music : null) || state.picks[spot] || settings.spots[spot] || RECOMMENDED[spot][0];
}
/** 這場活動可能放到的每一首（先下載好，斷網也有） */
export function musicUsed(settings: MusicSettings, state: MusicState, intros: { music?: string | null }[]): string[] {
  const ids = settings.mode === 'manual' ? Object.values(state.picks) : [...MUSIC_SPOTS.map((k) => settings.spots[k] ?? RECOMMENDED[k][0]), ...intros.flatMap((i) => i.music ?? []), ...Object.values(state.picks)];
  return [...new Set(ids)].filter((id) => trackOf(id) !== null);
}
