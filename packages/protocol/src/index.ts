/**
 * 即時連線的訊息格式（控台、舞台、報到站、參加者頁、伺服器共用）。
 * 鍵名簡短、單則上限 1 KB。伺服器的廣播都帶遞增的 seq。
 */

import { isSfx, isTrackId, toMusicState, toOwnSongs, type MusicState, type OwnSong, type SfxId } from '@fafa/core/music';

export const PROTOCOL_VERSION = 1;

/** image：自訂圖片（主辦在後台上傳的全螢幕圖片）、intro：出場頁（AC-ENT-01），是哪一張、哪一頁另外帶在 i。hold：救場畫面（AC-RES-01）。 */
export const SCENES = ['standby', 'welcome', 'draw', 'quiz', 'rules', 'winners', 'image', 'intro', 'party', 'photos', 'blackout', 'hold'] as const;
export type Scene = (typeof SCENES)[number];

export function isScene(v: unknown): v is Scene {
  return typeof v === 'string' && (SCENES as readonly string[]).includes(v);
}

/** 全螢幕圖片的代號：圖片編號-指紋（就是網址裡的那一段；換了內容就是另一個代號）。 */
const STAGE_IMAGE_REF = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-[0-9a-f]{16}$/;
export function isStageImageRef(v: unknown): v is string {
  return typeof v === 'string' && STAGE_IMAGE_REF.test(v);
}
const INTRO_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** 場景帶的 i：自訂圖片是圖片代號，出場頁是那一頁的編號（內容改了編號不變，舞台會跟著更新）；其他場景不帶。不合格的是 null。 */
export const pickedOf = (scene: unknown, i: unknown): string | null =>
  (scene === 'image' && isStageImageRef(i)) || (scene === 'intro' && typeof i === 'string' && INTRO_ID.test(i)) ? (i as string) : null;
export const stageImageUrl = (eventId: string, ref: string): string => `/api/look/${eventId}/stage-${ref}`;
/** 控台與舞台拿到的全螢幕圖片（照後台排的順序）。 */
export interface StageImage { id: string; name: string; ref: string; image: string }
/** 一頁出場（主持人、表演團體、貴賓）。title 是職稱或單位、line 是一句介紹，沒填是空字串；photo 是照片網址，沒有是 null。 */
export interface StageIntro { id: string; kind: 'host' | 'show' | 'guest'; name: string; title: string; line: string; photo: string | null; /** 後台另外指定的背景音樂；沒有就照這一類的 */ music?: string }

/** 最後一次放上舞台的出場頁；at 是毫秒 */
export interface IntroLast { id: string; at: number }

/** 客戶端送給伺服器 */
/** 一台舞台現在真的在放什麼。i：自訂圖片是哪一張、出場頁是哪一頁；flat：這台是平面版；video：正在播的救場影片有多大（位元組，用來認是不是同一支）；
 * held：有人在這台按了救場時，正在轉動的那一輪（抽獎編號） */
/** snd：這台舞台有沒有聲音（wait 是瀏覽器還在等人點一下）；bgm：正在放的背景音樂。沒有 snd 的是舊版 */
export interface StageShown { /** 外觀改過了，這台還是原本的 */ old?: true; s: Scene; i?: string; flat?: true; video?: number; held?: string; snd?: 'on' | 'off' | 'wait'; bgm?: string; /** 這台的音量（0～100）；沒有的是舊版 */ vol?: number; /** 這台有沒有開立體場景；主辦選平面版時沒有這一項 */ solid?: boolean; /** 這台的畫面認得到第幾批團康遊戲（STAGE_PARTY）；沒有的是舊版 */ p?: number }
/** 舞台認得的團康遊戲：1 有前奏搶答、2 有照片牆。更新前就開著的舞台頁沒有回報，玩新遊戲前要先重新整理 */
export const STAGE_PARTY = 2;

const isVol = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 100;
/** 控台遙控舞台：聲音整組送，立體場景分開送 */
export type StageGear = { on: boolean; vol: number; /** 好幾台舞台時：在那台電腦上自己關掉聲音的就讓它關著（免得兩台一起出聲） */ keep?: true } | { solid: boolean };

export type ClientMessage =
  /**
   * d：這一次開啟頁面的裝置編號（自動重連沿用同一個）；take：這是剛打開頁面的第一次連線，
   * 同一人在別支手機的連線要讓出來。自動重連不帶 take，別支手機已在用時這一條讓出（AC-QUZ-05）。
   */
  | { t: 'hello'; v: number; tk: string; seq?: number; d?: string; take?: boolean }
  /** i：切到自訂圖片時是哪一張（全螢幕圖片的代號）、切到出場頁時是哪一頁 */
  | { t: 'scene'; s: Scene; i?: string }
  /** 舞台換了畫面：回報現在真的在放什麼，給控台的縮圖用。welcome 帶 report 的房間才收 */
  | { t: 'shown'; on: StageShown }
  /** 舞台這台電腦上有哪些自己的音樂：[代號, 名稱]。welcome 帶 songs 的房間才收 */
  | { t: 'songs'; v: [string, string][] }
  /** 主控調背景音樂（整份送） */
  | { t: 'music'; v: MusicState }
  /** 主控按了一個氣氛音效 */
  | { t: 'sfx'; k: SfxId }
  /** 主控調舞台的音量、靜音、立體場景 */
  | { t: 'look'; put: boolean }
  | { t: 'gear'; v: StageGear }
  /** 作答：第幾次出題（QuizView.round）、選項、手機量到的作答時間（毫秒）、去重用編號 */
  | { t: 'answer'; q: number; c: number; id: string; ms?: number }
  /** 抖抖樂：這一場到現在總共搖了幾下（每次送總數，漏掉一次也沒關係） */
  | { t: 'shake'; q: number; n: number }
  /** 前奏搶答：第幾次放、前奏開始後幾毫秒按的 */
  | { t: 'buzz'; q: number; ms: number }
  /** 校時：手機送出的時間（手機的時鐘，毫秒） */
  | { t: 'time'; c: number };

/** 伺服器送給客戶端 */
/** 歡迎牆與看板用的報到人數；recent 是剛報到的幾位（主辦關閉顯示時是空的，遮名時已經遮好）。 */
/** guests：最近報到的人與桌次（排了座位圖才有；只給控台與舞台），名字已經照主辦的設定遮過 */
export interface CheckinFeed { n: number; total: number; recent: string[]; guests?: { k: number; n: string; t: string | null; at: number }[] }

/** 舞台與控台看到的獎項。image 是圖片網址（沒有圖是 null）。 */
/** kind：一般、加碼、指定頒獎、問答頒獎（contest；這兩種不是抽獎，舞台不播抽獎動畫）。provider：提供者（加碼公告會顯示）。 */
export type PrizeKind = 'normal' | 'bonus' | 'assigned' | 'contest';
export interface DrawPrize { id: string; name: string; animation: 'slot' | 'cards' | 'balls'; image: string | null; quantity: number; left: number; kind: PrizeKind; provider: string | null }
/** id：得獎紀錄的編號（控台作廢時用）。v：已經作廢。 */
/** e：員工編號末三碼（活動設定要顯示時才有） */
export interface DrawWinner { id: string; n: string; d: string; e?: string; v?: boolean }
/**
 * 舞台的「抽獎規則」與「得獎者總覽」畫面要的資料（AC-DRW-13）。
 * rules：一行一行的規則；winners：每個獎項已揭曉、沒作廢的得獎者（獎項照後台的順序）。
 * kind：不是一般抽獎時才有（加碼、指定頒獎、問答頒獎），畫面會標出來。
 */
export interface StageBoard { rules: string[]; winners: { prize: string; kind?: string; list: DrawWinner[] }[] }
/** 作廢的原因。 */
export const VOID_REASONS = ['absent', 'declined', 'ineligible', 'mistake'] as const;
export type VoidReason = (typeof VOID_REASONS)[number];
/**
 * 舞台上的抽獎現在的樣子（只給控台與舞台）。
 * ready：選好獎項、還沒開始。spinning：結果已經定了、還沒揭曉，這時沒有任何畫面拿得到得獎者；
 * sample 是動畫用的名字，從獎池另外隨機取，和結果無關。revealed：揭曉，這時才有 winners。
 * redraw：這一輪是重抽（補作廢空出來的缺額），舞台會標明。指定頒獎、問答頒獎直接是 revealed（prize.kind 是 assigned、contest）。
 * auto：這一輪設了自動揭曉：s 是開始後幾秒、epoch 是開始時的主控世代、at 是揭曉的時刻（房間把轉動畫面送出去時算好的，毫秒；還沒送到是空的）。
 *   只給控台，由主控的那台倒數（packages/core 的 auto-reveal.ts）。
 * mask：只在 API 與房間之間用（這場活動選了遮名）；房間送給舞台前把名字遮好、拿掉這個欄位（drawFor）。
 */
export type DrawView =
  | { phase: 'ready'; prize: DrawPrize; count: number; eligible: number; redraw?: boolean }
  | { phase: 'spinning'; prize: DrawPrize; count: number; id: string; seq: number; round: number; sample: string[]; redraw?: boolean; auto?: { s: number; epoch: number; at?: number }; mask?: boolean }
  | { phase: 'revealed'; prize: DrawPrize; count: number; id: string; seq: number; round: number; winners: DrawWinner[]; redraw?: boolean; mask?: boolean };

/** 問答的階段（流程見 packages/core 的 quiz.ts）。 */
export type QuizPhase = 'lobby' | 'ready' | 'open' | 'closing' | 'closed' | 'reveal' | 'board' | 'podium' | 'ended';
/** 一題的內容。手機版沒有題目文字（題目看大螢幕，手機只有選項按鈕，AC-QUZ-02）。image 是圖片網址。 */
export interface QuizQuestionView { kind: 'single' | 'truefalse' | 'task'; text?: string; options: string[]; limit: number; points: 'standard' | 'double' | 'none'; image?: string | null }
/** 排行榜的一列：名次、顯示名稱、總分。 */
export interface QuizBoardRow { r: number; n: string; s: number }
/** 平均分排行的一列：名次、桌名或部門、平均分、作答人數。 */
export interface QuizGroupRow { r: number; n: string; s: number; c: number }
/**
 * 一場問答現在的樣子。控台、舞台、手機看到的欄位不同：
 * - 正解（answer）：控台一直看得到；舞台與手機要到公布答案之後才有（design.md 5.3）。
 * - count（已作答人數）、phones（這一題現在可以作答的人數）、dist（各選項人數）、board（排行榜）只給控台與舞台。
 * at、end、readyUntil 是伺服器時間（毫秒），手機用校時算出自己的時間。
 * at 是題目出現、開始計時的時間：預備倒數時就有，舞台與手機都倒數到 at 才顯示題目與選項。
 */
export interface QuizView {
  game: string;
  name: string;
  total: number;
  step: number;
  phase: QuizPhase;
  idx: number;
  round: number;
  readyUntil?: number;
  at?: number;
  end?: number;
  q?: QuizQuestionView;
  answer?: number;
  voided?: boolean;
  count?: number;
  /** 這一題現在可以作答的人數：已作答的加上連著還沒作答的（作答進度的分母）；有分片沒回報時不知道，不帶 */
  phones?: number;
  dist?: number[];
  board?: QuizBoardRow[];
  /** 只給控台：這一題截止時有幾片沒收到答案（那些人這題沒有分數） */
  missing?: number;
  /** 只給控台、只在截止那一刻：從時間到到排行榜算好，每一段花多久（毫秒），查偶爾變慢用 */
  took?: QuizTook;
  /** 頒獎台：要揭曉的名次（由第 3 名往第 1 名）與已經揭曉了幾個 */
  podium?: { tiers: number[]; shown: number };
  /** 頒獎台：前 3 名並列太多、舞台放不下的人數（完整名次看匯出） */
  podiumMore?: number;
  /**
   * 控台選了舞台要顯示哪一種排行（只在排行榜階段與結束後）：個人、各桌平均、各部門平均。沒有就是原本的畫面。
   * groups 是平均分排行；groupsMore 是夠資格但列不下的（n 個，其中 tied 個和最後一列同分）。舊版舞台不認得這幾個欄位，照原本的畫面顯示。
   */
  by?: 'person' | 'table' | 'dept';
  groups?: QuizGroupRow[];
  groupsMore?: { n: number; tied: number };
}
/** 截止到排行榜算好，各段花的毫秒數。沒有個資。 */
export interface QuizTook {
  /** 該收答案的時間到了，過多久才真的開始 */
  late: number;
  /** 向每一片收答案（重試等待也算在內）、其中最慢的一片、試了幾次 */
  collect: number;
  slowest: number;
  tries: number;
  /** 成績寫進資料庫（失敗重試也算在內）、算出排名 */
  record: number;
  standings: number;
  total: number;
}
/** 舞台模式問答的階段（流程見 packages/core 的 team-quiz.ts）。 */
export type TeamPhase = 'lobby' | 'question' | 'answer' | 'scores' | 'final' | 'ended';
/**
 * 舞台模式問答（只給控台與舞台，參加者手機不參與）。
 * 正解：控台一直看得到，舞台要到公布答案之後。totals 是每隊總分（順序同 teams）；
 * gained 是這一題每隊得分、correct 是這一題勾了答對的隊伍（計分之後才有）。
 */
export interface TeamView {
  game: string;
  name: string;
  total: number;
  step: number;
  phase: TeamPhase;
  idx: number;
  teams: string[];
  totals: number[];
  /** 哪個不用手機的團康遊戲；沒有就是舞台模式問答 */
  kind?: 'supply';
  /** 這一題什麼時候出的（伺服器時間；離線時是控台的時間），倒數用 */
  at?: number;
  q?: QuizQuestionView;
  answer?: number;
  gained?: number[];
  correct?: number[];
}
/** 團康遊戲的階段（流程見 packages/core 的 party.ts）。 */
export type PartyPhase = 'lobby' | 'ready' | 'open' | 'closing' | 'closed' | 'reveal' | 'final' | 'ended';
/**
 * 一場團康遊戲現在的樣子。系統出的（sys）、各選項幾個人（dist）公布之後才有，控台也一樣。
 * n 是有幾個選項；left 是還剩幾個人（第一輪有結果之前是 null）；no 是第幾輪；void 是全部淘汰、這一輪不算。
 */
/** 前奏搶答現在這一首。歌名公布之後才給舞台與手機；控台一直看得到。 */
export interface PartySong {
  total: number;
  /** 用手機搶；false 是舉手或搶麥 */
  buzz: boolean;
  title?: string;
  /** 只給舞台：放哪一個檔 */
  track?: string;
  /** 只給控台與舞台：搶到的人、按下去是前奏開始後幾毫秒；公布歌名時是答對的人 */
  who?: { n: string; t: string | null; ms: number };
  /** 只給控台：後面還有幾個人搶 */
  more?: number;
  /** 房間 → 分片：輪到誰、誰答過這一首。分片換成下面兩個，不會送到手機 */
  turn?: string;
  out?: string[];
  /** 只給手機：輪到你、這一首你答過了 */
  mine?: boolean;
  tried?: boolean;
}
export interface PartyView {
  game: string;
  kind: 'rps' | 'number' | 'shake' | 'bingo' | 'song';
  step: number;
  phase: PartyPhase;
  round: number;
  no: number;
  n: number;
  keep: number;
  tie: boolean;
  left: number | null;
  readyUntil?: number;
  at?: number;
  end?: number;
  sys?: number;
  void?: boolean;
  /** 只給控台與舞台 */
  dist?: number[];
  count?: number;
  phones?: number;
  winners?: { n: string; t: string | null }[];
  /** 只給控台：這一輪有幾片沒收到答案 */
  missing?: number;
  /** 分桌比分數：各桌的成績，照名次排。進行中只給控台與舞台，公布後手機也有 */
  rows?: [table: string, score: number, rank: number][];
  /** 成績是平均每人 */
  avg?: boolean;
  /** 賓果：要連幾條線、開過的號碼（最後一個是剛開的）、幾個人賓果了 */
  lines?: number;
  called?: number[];
  won?: number;
  /** 賓果：幾個人只差一個號碼（只給控台與舞台） */
  near?: number;
  /** 賓果：這個人的卡（只給他自己的手機） */
  card?: number[];
  song?: PartySong;
  /** 只給手機：這個人還沒淘汰（最後就是贏家） */
  in?: boolean;
}
/** 這一題這個人的結果：ok 是 null 表示沒作答。r 是目前名次（還沒有分數是 null）。 */
export interface QuizResult { game: string; idx: number; ok: boolean | null; p: number; s: number; r: number | null; voided: boolean }

/** 離線期間抽獎用的報到資料：synced 是已同步的報到，all 是全部名單都算已到 */
export type OfflineSource = 'synced' | 'all';
/** 手機只知道「是離線」；控台與舞台另外知道資料來源 */
export interface OfflineInfo { source?: OfflineSource }

/** 照片牆：list 是大螢幕上的照片 [編號, 指紋]，沒有是誰傳的；wait 是還沒看過的張數 */
export interface PhotoWall { shape: 'heart' | 'square' | 'circle' | 'star' | 'text' | 'logo'; words: string; per: number; review: boolean; open: boolean; wait: number; list: [string, string][] }
export const wallPhotoUrl = (eventId: string, id: string, hash: string): string => `/api/look/${eventId}/photo-${id}-${hash}`;

export type ServerMessage =
  /** 照片牆有變（只給控台與舞台）；null 是這一場沒用過 */
  | { t: 'photos'; v: PhotoWall | null }
  /** 照片牆收不收（只給手機）：每人可以傳幾張，0 是現在沒在收 */
  | { t: 'photo'; seq?: number; n: number }
  /** 背景音樂現在的狀態（只給控台與舞台） */
  | { t: 'music'; v: MusicState }
  /** 舞台那台電腦上自己的音樂（只給控台） */
  | { t: 'songs'; v: OwnSong[] }
  /** 放一個氣氛音效（只給舞台） */
  | { t: 'sfx'; k: SfxId }
  /** 每一台連著的舞台現在在放什麼（只給控台）；null 是連著但還沒回報 */
  | { t: 'stages'; v: (StageShown | null)[] }
  | { t: 'welcome'; now: number; seq: number; scene: Scene; /** 第幾輪（退回並清除過才有；只給控台與舞台）：和上次不同，抽獎序號就重新算 */ round?: number; /** 「更新大螢幕」按過幾次（只給控台與舞台）：斷線時按的，連回來才補得上 */ look?: number; /** 同 scene 訊息的 a */ a?: StageIntro; /** 同 photo 訊息；這一場沒用過照片牆就沒有（只給手機） */ photo?: number; /** 這個房間收舞台的 shown（只給舞台） */ report?: true; /** 還沒有人開場：舞台顯示準備用的設定（只給舞台） */ idle?: true; /** 同 stages 訊息（只給控台） */ stages?: (StageShown | null)[]; /** 控台：同 songs 訊息。舞台：空的，表示這個房間收 songs */ songs?: OwnSong[]; /** 已經開放報到（只給手機；沒有就是不知道，照手機自己問到的） */ open?: true; /** 場景是自訂圖片時是哪一張（只給控台與舞台） */ i?: string; /** 現場現在是離線進行（沒有就是線上） */ offline?: OfflineInfo; /** 最後放過的是哪一頁出場、什麼時候（只給控台：換一台電腦接手也接得下去） */ intro?: IntroLast; /** 背景音樂現在的狀態（只給控台與舞台；沒有就是舊版的房間，不收音樂的訊息） */ music?: MusicState; you?: { name: string; table: string | null }; checkin?: CheckinFeed; draw?: DrawView | null; drawLast?: number; quiz?: QuizView | null; team?: TeamView | null; party?: PartyView | null }
  /** 問答有變（每個角色收到自己能看的那一份）；null 是沒有在進行的問答 */
  | { t: 'quiz'; seq?: number; v: QuizView | null }
  /** 這一題自己的結果（只給本人的手機，公布答案時送；重新連上時也補送最後一題的結果） */
  | ({ t: 'you.result' } & QuizResult)
  /** 重新連上時：這支手機在目前這一題已經送出的答案（換了手機或清掉了暫存也看得到自己選了什麼） */
  | { t: 'you.answer'; game: string; round: number; c: number }
  /** 舞台模式問答有變（只給控台與舞台）；null 是沒有 */
  | { t: 'team'; v: TeamView | null }
  /** 團康遊戲有變；null 是沒有 */
  | { t: 'party'; seq?: number; v: PartyView | null }
  /** 重新連上、截止時：這個人在這一輪算數的是哪一個；-1 是沒有 */
  | { t: 'you.pick'; game: string; round: number; c: number }
  /** 校時的回應：c 是手機送來的時間，s 是伺服器收到時的時間 */
  | { t: 'time'; c: number; s: number }
  /** 這個答案不收：late 是超過截止加寬限，closed 是這一題已經不在作答中 */
  | { t: 'answer.no'; id: string; why: 'late' | 'closed' }
  /** 舞台上的抽獎有變（只給控台與舞台）；null 是收起來 */
  /** last：房間到目前為止看過的最大抽獎序號（控台用來分辨晚到的舊回應） */
  | { t: 'draw'; d: DrawView | null; last?: number }
  /** 報到人數有變（只給控台與舞台） */
  | ({ t: 'checkin.count' } & CheckinFeed)
  /** 主辦開放報到了（只給手機）：等在頁面上的人直接看到「我到了」，不必重新整理，也不必再問伺服器 */
  | { t: 'checkin.open' }
  /** 這位參加者被報到或被取消報到（只給他自己的手機） */
  | { t: 'you.checkin'; on: boolean }
  /** 這位參加者的得獎狀態有變（中獎、作廢、領取）：只給他自己的手機，不帶內容，手機自己來重讀 */
  | { t: 'you.prize' }
  /**
   * i：場景是自訂圖片時是哪一張、出場頁是哪一頁（只給控台與舞台；手機不顯示，不帶）。
   * no：你剛剛要求的切換沒有成立（不是主控、圖片或那一頁已經刪掉），s 是現在的場景；只回給送出要求的那台控台。
   */
  | { t: 'scene'; seq: number; s: Scene; i?: string; /** 播出當時的那一頁出場：後來改的不會自己換上去；救場中也帶著，收起來要回到同一版（只給控台與舞台） */ a?: StageIntro; no?: true }
  /** 全螢幕圖片或出場頁的清單變了（新增、修改、排序、刪除；只給控台與舞台）：不帶內容，自己來重讀 */
  | { t: 'images' }
  /** 現場切到離線進行或回到線上。手機顯示「請看大螢幕」；控台與舞台標示離線 */
  | { t: 'offline'; seq: number; on: boolean; source?: OfflineSource }
  /** 主控權換了（只給控台）：控台收到後重新問自己現在是不是主控 */
  | { t: 'control'; epoch: number }
  /** 控台調了這台舞台的聲音或立體場景（只給舞台） */
  | { t: 'gear'; v: StageGear }
  /** 外觀改過了，重讀一次（給控台與舞台）。put：主控按了「更新大螢幕」，換上去；沒有就只是知道有新的。n：總共按過幾次 */
  | { t: 'look'; put: boolean; n?: number }
  | { t: 'answer.ok'; id: string }
  /** 伺服器這次沒存成功，手機要重送同一個答案 */
  | { t: 'answer.retry'; id: string }
  | { t: 'error'; code: ErrorCode };

/** elsewhere：同一個人在另一支手機開啟了，這支手機的連線被換掉（不自動重連） */
export type ErrorCode = 'bad_hello' | 'unauthorized' | 'old_version' | 'forbidden' | 'bad_message' | 'expired' | 'hello_timeout' | 'rate_limited' | 'revoked' | 'elsewhere';

export const MAX_MESSAGE_BYTES = 1024;

export function parseClientMessage(raw: string): ClientMessage | null {
  if (raw.length > MAX_MESSAGE_BYTES) return null;
  let m: unknown;
  try {
    m = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!m || typeof m !== 'object') return null;
  const o = m as Record<string, unknown>;
  if (o.t === 'hello' && typeof o.v === 'number' && typeof o.tk === 'string') {
    return {
      t: 'hello', v: o.v, tk: o.tk,
      ...(typeof o.seq === 'number' ? { seq: o.seq } : {}),
      ...(typeof o.d === 'string' && o.d.length > 0 && o.d.length <= 40 ? { d: o.d } : {}),
      ...(o.take === true ? { take: true } : {}),
    };
  }
  if (o.t === 'scene' && (o.s === 'image' || o.s === 'intro')) {
    const i = pickedOf(o.s, o.i);
    return i ? { t: 'scene', s: o.s, i } : null;
  }
  if (o.t === 'scene' && isScene(o.s)) return { t: 'scene', s: o.s };
  if (o.t === 'shown' && o.on && typeof o.on === 'object') {
    const v = o.on as Record<string, unknown>;
    const i = pickedOf(v.s, v.i);
    if (!isScene(v.s) || (v.i !== undefined && !i)) return null;
    return { t: 'shown', on: { s: v.s, ...(i ? { i } : {}), ...(v.flat === true ? { flat: true } : {}), ...(Number.isSafeInteger(v.p) && (v.p as number) > 0 && (v.p as number) < 100 ? { p: v.p as number } : {}), ...(Number.isSafeInteger(v.video) && (v.video as number) > 0 ? { video: v.video as number } : {}), ...(typeof v.held === 'string' && v.held.length > 0 && v.held.length <= 40 ? { held: v.held } : {}), ...(v.snd === 'on' || v.snd === 'off' || v.snd === 'wait' ? { snd: v.snd } : {}), ...(isTrackId(v.bgm) ? { bgm: v.bgm } : {}), ...(isVol(v.vol) ? { vol: v.vol } : {}), ...(typeof v.solid === 'boolean' ? { solid: v.solid } : {}), ...(v.old === true ? { old: true as const } : {}) } };
  }
  if (o.t === 'music') {
    const v = toMusicState(o.v);
    return v && { t: 'music', v };
  }
  if (o.t === 'songs') return toOwnSongs(o.v) && { t: 'songs', v: o.v as [string, string][] };
  if (o.t === 'sfx' && isSfx(o.k)) return { t: 'sfx', k: o.k };
  if (o.t === 'look' && typeof o.put === 'boolean') return { t: 'look', put: o.put };
  if (o.t === 'gear' && o.v && typeof o.v === 'object') {
    const v = o.v as Record<string, unknown>;
    if (typeof v.solid === 'boolean') return { t: 'gear', v: { solid: v.solid } };
    return typeof v.on === 'boolean' && isVol(v.vol) ? { t: 'gear', v: { on: v.on, vol: v.vol, ...(v.keep === true ? { keep: true as const } : {}) } } : null;
  }
  if (
    o.t === 'answer' &&
    Number.isInteger(o.q) && (o.q as number) >= 0 && (o.q as number) < 1_000_000 &&
    Number.isInteger(o.c) && (o.c as number) >= 0 && (o.c as number) < 16 &&
    typeof o.id === 'string' && o.id.length > 0 && o.id.length <= 40 &&
    (o.ms === undefined || (typeof o.ms === 'number' && Number.isFinite(o.ms) && o.ms >= 0 && o.ms <= 600_000))
  ) {
    return { t: 'answer', q: o.q as number, c: o.c as number, id: o.id, ...(o.ms === undefined ? {} : { ms: Math.round(o.ms as number) }) };
  }
  if (o.t === 'buzz' && Number.isInteger(o.q) && (o.q as number) >= 0 && (o.q as number) < 1_000_000 && Number.isInteger(o.ms) && (o.ms as number) >= 0 && (o.ms as number) <= 100_000) return { t: 'buzz', q: o.q as number, ms: o.ms as number };
  if (o.t === 'shake' && Number.isInteger(o.q) && (o.q as number) >= 0 && (o.q as number) < 1_000_000 && Number.isInteger(o.n) && (o.n as number) >= 0 && (o.n as number) <= 100_000) return { t: 'shake', q: o.q as number, n: o.n as number };
  if (o.t === 'time' && typeof o.c === 'number' && Number.isFinite(o.c)) return { t: 'time', c: o.c };
  return null;
}

/** 這份抽獎畫面是第幾次抽獎（準備畫面與收起來沒有序號，算 0）。 */
export const drawSeq = (v: DrawView | null | undefined): number => (v && v.phase !== 'ready' ? v.seq : 0);

/**
 * 手上的抽獎畫面要不要換成剛收到的這一份。回傳要換上的新內容；'keep' 是不換（手上的已經一樣新或更新）。
 * 資料庫才是準的，這裡只擋「晚到的舊通知蓋掉新的」。房間與控台用同一套規則。
 * - last：到目前為止看過的最大抽獎序號（畫面收起來之後也要記得）。
 * - base：只有「選獎項」「收起來」會帶：資料庫處理那個動作時，這場活動最新一次抽獎的序號，而且當時沒有還沒揭曉的抽獎。
 *   比 last 舊就是晚到的舊動作，不收；否則就算手上還在轉動（揭曉的通知漏掉了）也照換，因為資料庫確認過那一輪已經結束。
 * - 同一次抽獎的「開始」再送一次：留著原本那批動畫用的名字；已經揭曉的不會退回轉動中。
 * - 同一次抽獎的「揭曉」再送一次（作廢之後名單會再送）：手上已經標成作廢的，不會被晚到的舊名單改回有效。
 * - 比 last 舊的抽獎一律不收；和 last 一樣、但手上已經不是那一輪（已經往下走了）也不收。
 */
/**
 * 同一輪的名單換成新收到的那一份，但手上已經標成作廢的不會被改回有效。
 * 作廢不能撤銷；兩筆作廢的通知（或回應）到的順序和處理的順序不一樣時，晚到的舊名單不能把人改回來。
 */
export function keepVoids<T extends { winners: DrawWinner[] }>(current: { winners: DrawWinner[] }, incoming: T): T {
  const voided = new Set(current.winners.filter((w) => w.v).map((w) => w.id));
  if (voided.size === 0) return incoming;
  return { ...incoming, winners: incoming.winners.map((w) => (voided.has(w.id) && !w.v ? { ...w, v: true } : w)) };
}

export function nextDraw(current: DrawView | null, incoming: DrawView | null, last = 0, base?: number): DrawView | null | 'keep' {
  const seen = Math.max(last, drawSeq(current));
  if (!incoming || incoming.phase === 'ready') {
    if (base === undefined) return current?.phase === 'spinning' ? 'keep' : incoming;
    return base < seen ? 'keep' : incoming;
  }
  if (incoming.seq < seen) return 'keep';
  if (current && current.phase !== 'ready' && current.id === incoming.id) {
    if (incoming.phase === 'revealed') return current.phase === 'revealed' ? keepVoids(current, incoming) : incoming;
    if (current.phase === 'revealed') return 'keep';
    // 自動揭曉的時刻也留著原本的：重送、比較晚到的回應不會讓倒數重新開始；手上的還沒有時刻（回應比房間的通知早到）才用新的
    const auto = current.auto?.at === undefined ? incoming.auto ?? current.auto : current.auto;
    return { ...incoming, sample: incoming.sample.length === 0 ? current.sample : incoming.sample, ...(auto ? { auto } : {}) };
  }
  return incoming.seq > seen ? incoming : 'keep';
}
export { ERROR_NAMES } from './errors.js';
