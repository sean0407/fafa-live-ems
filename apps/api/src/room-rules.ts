import { maskName, stampAutoReveal, type RoomRole } from '@fafa/core';
import type { DrawView, Scene, StageIntro, StageShown } from '@fafa/protocol';

/** 連上後要在這段時間內送出 hello，否則斷線。 */
export const HELLO_TIMEOUT_MS = 10_000;
/** 有連線時，房間每隔這段時間檢查一次逾時與到期的連線。 */
export const SWEEP_INTERVAL_MS = 60_000;

export interface Attachment {
  role: RoomRole | null;
  /** 連線網址上的活動編號；hello 的憑證必須是同一場活動 */
  eventId?: string;
  attendeeId?: string;
  /** 參加者的個人碼版本（整場重新產生個人碼時，比較舊的斷開） */
  codeVersion?: number;
  /** 參加者這一次開啟頁面的裝置編號（hello 的 d） */
  device?: string;
  /** 主辦的使用者編號（控台、舞台的連線有） */
  userId?: string;
  /** 控台這台裝置編號的雜湊（主控權綁定裝置；只有主控的那台能切換場景） */
  holderKey?: string;
  /** 用配對碼接上的舞台：配對編號（這種連線沒有使用者編號） */
  pairing?: string;
  /** 配對的舞台：最後一次向資料庫確認「配對還有效」的時間（毫秒）。太久沒確認到就切斷。 */
  pairOkAt?: number;
  /** 現場這台電腦的代號：裝置編號雜湊的前 8 碼（顧場畫面分辨是哪一台用；和主控權無關） */
  dev?: string;
  /** 這台是什麼機器（從瀏覽器的自我介紹看出來的，只有大類） */
  os?: string;
  /** 舞台回報的「現在真的在放什麼」 */
  shown?: StageShown;
  /** 舞台最後一次說話（打招呼、回報）的時間（epoch 毫秒） */
  saidAt?: number;
  /** 這台舞台自己的音樂清單在房間的狀態裡是哪一份（清單太長，放不進這裡） */
  songsBy?: string;
  /** 分片房間的編號（只有 RoomShard 的連線有） */
  shard?: number;
  /** 連線憑證到期時間（epoch 秒） */
  exp?: number;
  /** 連上的時間（epoch 毫秒） */
  openedAt: number;
}

export function isExpired(att: Attachment, nowSec: number): boolean {
  return att.exp !== undefined && att.exp <= nowSec;
}

/** 已通過驗證且憑證還沒到期，才能收廣播與送指令。 */
export function canReceive(att: Attachment, nowSec: number): boolean {
  return att.role !== null && !isExpired(att, nowSec);
}

export function helloOverdue(att: Attachment, nowMs: number): boolean {
  return att.role === null && nowMs - att.openedAt >= HELLO_TIMEOUT_MS;
}

/** 每條連線每秒最多幾則訊息（design.md 5.6），超過就關閉。 */
/** 連線憑證的有效時間：到期要重新換發（design.md 第 5.1 節） */
export const ROOM_TOKEN_SECONDS = 10 * 60;

/**
 * 被移除的成員：userId → 移除的時間（epoch 秒）。
 * 他在移除前拿到的憑證最長還有 10 分鐘有效，這段時間內要擋下來；之後重新被邀請、新換的憑證不受影響。
 */
export type RevokedUsers = Record<string, number>;

/** 這張憑證是不是在使用者被移除之前（含當下）簽發的。issuedAt 是憑證裡的簽發時間。 */
export function isRevokedToken(revoked: RevokedUsers, userId: string | undefined, issuedAt: number): boolean {
  if (!userId) return false;
  const at = revoked[userId];
  return at !== undefined && issuedAt <= at;
}

/** 控台、舞台的憑證一定要帶使用者編號與簽發時間；沒有的是舊版憑證，要重新換。 */
export function hostTokenComplete(token: { r: string; u?: string; i?: number; p?: string }): boolean {
  if (token.r === 'attendee') return true;
  if (typeof token.i !== 'number') return false;
  // 配對的舞台沒有登入的人，身分是配對編號；只有舞台可以這樣
  if (token.r === 'stage' && typeof token.p === 'string' && token.p.length > 0) return true;
  return typeof token.u === 'string' && token.u.length > 0;
}

/** 撤銷名單裡的鍵：登入的人用使用者編號，配對的舞台用配對編號（加前綴，不會和使用者編號撞在一起）。 */
export const revokeKey = (token: { u?: string; p?: string }): string | undefined => (token.u ? token.u : token.p ? `p:${token.p}` : undefined);

/** 房間多久向資料庫確認一次「連線的主辦還是不是成員」 */
export const HOST_RECHECK_MS = 30_000;

/**
 * 定期確認的結果：哪些主辦連線要切斷。
 * stillMembers 是資料庫回報還是成員的人；null 代表這次查不到（資料庫暫時連不上），一律不切，等下一次。
 * 沒有使用者編號的主辦連線是舊版留下的，直接切斷讓它重新換憑證。
 * 配對的舞台看配對還有不有效（validPairings）。查不到（null）時不能一直放著：那是一台沒登入的電腦，
 * 解除配對後 1 分鐘內一定要停止顯示（AC-LIV-02），所以超過 PAIR_UNVERIFIED_MS 沒確認到「還有效」就切斷，它會自己重連再確認。
 */
export const PAIR_UNVERIFIED_MS = 45_000;
export function hostsToClose<T extends { role: string | null; userId?: string; pairing?: string; pairOkAt?: number }>(conns: T[], stillMembers: Set<string> | null, validPairings: Set<string> | null = null, nowMs = Date.now()): T[] {
  return conns.filter((c) => {
    if (c.role === null || c.role === 'attendee') return false;
    if (c.pairing && !c.userId) {
      if (c.role !== 'stage') return true;
      return validPairings !== null ? !validPairings.has(c.pairing) : nowMs - (c.pairOkAt ?? 0) > PAIR_UNVERIFIED_MS;
    }
    if (!c.userId) return true;
    return stillMembers !== null && !stillMembers.has(c.userId);
  });
}

/** 移除時間超過憑證有效時間的紀錄已經沒有用（那些憑證都過期了），清掉。 */
export function pruneRevoked(revoked: RevokedUsers, nowSec: number): RevokedUsers {
  return Object.fromEntries(Object.entries(revoked).filter(([, at]) => nowSec - at <= ROOM_TOKEN_SECONDS + 60));
}

/** 房間記得的主控：世代編號與主控裝置編號的雜湊。 */
export interface RoomControl { epoch: number; key: string }

/** 這條控台連線是不是主控（只有主控能切換場景）。還沒有人開場時沒有人是。 */
export const isHolder = (control: RoomControl | null | undefined, att: { role: string | null; holderKey?: string }): boolean =>
  !!control && att.role === 'console' && !!att.holderKey && att.holderKey === control.key;

/** 房間收到的主控通知要不要換上：世代編號只會往上，晚到的舊通知不收。 */
export const nextControl = (current: RoomControl | null | undefined, incoming: RoomControl): RoomControl | 'keep' =>
  current && incoming.epoch < current.epoch ? 'keep' : incoming;

export const MAX_MESSAGES_PER_SECOND = 5;

export interface RateWindow {
  start: number;
  count: number;
}

/** 記一則訊息，回傳這則是否在限制內。window 會被就地更新。 */
export function allowMessage(w: RateWindow, nowMs: number): boolean {
  if (nowMs - w.start >= 1000) {
    w.start = nowMs;
    w.count = 0;
  }
  w.count += 1;
  return w.count <= MAX_MESSAGES_PER_SECOND;
}

/**
 * 定期清掃的第一步：哪些連線逾時或到期要關，哪些留下。
 * 一次掃完、之後都用這份名單算，不再重新向系統要連線清單
 * （剛關掉的連線可能還在清單裡，重算會把同一條連線扣兩次）。
 */
export function sweepFirstPass<T extends Attachment>(conns: T[], nowMs: number): { close: { conn: T; code: 'hello_timeout' | 'expired' }[]; alive: T[] } {
  const nowSec = Math.floor(nowMs / 1000);
  const close: { conn: T; code: 'hello_timeout' | 'expired' }[] = [];
  const alive: T[] = [];
  for (const conn of conns) {
    if (helloOverdue(conn, nowMs)) close.push({ conn, code: 'hello_timeout' });
    else if (conn.role !== null && isExpired(conn, nowSec)) close.push({ conn, code: 'expired' });
    else alive.push(conn);
  }
  return { close, alive };
}

/** 清掃後還留著的連線，下一次什麼時候要再掃；沒有連線就不用（回傳 null）。 */
export function nextSweepAt(remaining: Attachment[], nowMs: number): number | null {
  if (remaining.length === 0) return null;
  const hasHost = remaining.some((c) => c.role !== null && c.role !== 'attendee');
  const nextHello = Math.min(...remaining.filter((c) => c.role === null).map((c) => c.openedAt + HELLO_TIMEOUT_MS), Infinity);
  return Math.min(nextHello, nowMs + (hasHost ? Math.min(HOST_RECHECK_MS, SWEEP_INTERVAL_MS) : SWEEP_INTERVAL_MS));
}

/** 舞台上的抽獎要不要換成剛收到的這一份：規則在 @fafa/protocol，房間與控台共用。 */
export { nextDraw } from '@fafa/protocol';

/** 要存進房間、送出去的抽獎畫面：設了自動揭曉的轉動畫面在這一刻算好揭曉的時刻（已經有的不動）。 */
export const stampDraw = (view: DrawView | null, nowMs: number): DrawView | null =>
  (view?.phase === 'spinning' && view.auto ? { ...view, auto: stampAutoReveal(view.auto, nowMs) } : view);

/** 舞台是不是還卡在這一輪的轉動畫面（重送的「整輪取消」只在這種時候才換掉舞台）。 */
export const stuckSpinning = (current: DrawView | null | undefined, drawId: string): boolean =>
  current?.phase === 'spinning' && current.id === drawId;

/** 舞台停在哪一輪抽獎：轉動中或已揭曉的那一輪；選好還沒抽、沒有抽獎時沒有。 */
export const drawOnStage = (current: DrawView | null | undefined): string | null =>
  current && current.phase !== 'ready' ? current.id : null;

/** 抽獎的內容（動畫用的名字、得獎者）只給控台與舞台；報到站、參加者的連線不送。 */
export const DRAW_ROLES: RoomRole[] = ['console', 'stage'];
export const seesDraw = (role: RoomRole | null): boolean => role !== null && DRAW_ROLES.includes(role);

/** 有抽獎要顯示（含揭曉）而舞台停在別的場景：要切到抽獎場景，不然公布了舞台卻沒畫面。收起來（null）不切。 */
export const drawNeedsScene = (next: DrawView | null, scene: Scene): boolean => next !== null && scene !== 'draw';

/** 場景是自訂圖片時，只有控台與舞台知道是哪一張；其他場景不帶（房間可能還記著上一張）。 */
export const sceneOf = (state: { scene: Scene; image?: string | null; aired?: StageIntro }, role: RoomRole | null): { s: Scene; i?: string; a?: StageIntro } => {
  if (role !== 'console' && role !== 'stage') return { s: state.scene };
  return { s: state.scene, ...((state.scene === 'image' || state.scene === 'intro') && state.image ? { i: state.image } : {}), ...(state.aired ? { a: state.aired } : {}) };
};

export type IntroRow = { id: string; kind: StageIntro['kind']; name: string; title: string; line: string; hash: string | null; music?: string | null };
/** 資料庫給的一頁出場 → 控台與舞台要的樣子 */
export const introOf = (eventId: string, { hash, music, ...r }: IntroRow): StageIntro =>
  ({ ...r, ...(music ? { music } : {}), photo: hash ? `/api/look/${eventId}/intro-${r.id}-${hash}` : null });

/** 房間裡的抽獎畫面最多留多久。活動結束後沒有人按「收起」，得獎者的姓名也不會一直留在房間的儲存裡。 */
export const DRAW_KEEP_MS = 12 * 60 * 60 * 1000;
/** 這份抽獎畫面是不是放太久、該丟掉了。還沒揭曉的不丟（控台還要靠它揭曉後換畫面）。 */
export const drawExpired = (view: DrawView | null | undefined, savedAt: number | undefined, nowMs: number): boolean =>
  !!view && view.phase !== 'spinning' && savedAt !== undefined && nowMs - savedAt > DRAW_KEEP_MS;

/**
 * 抽獎畫面要送給哪個角色：活動選了遮名時，舞台拿到的轉動名字與得獎者姓名都先遮好（未遮的姓名不會到舞台那台電腦，AC-DRW-12）；
 * 控台拿完整的（兌獎要核對）。mask 欄位只在 API 與房間之間用，兩邊都拿掉。自動揭曉的時刻（auto）只給控台：舞台等揭曉的訊息，不自己倒數。
 */
export function drawFor(role: RoomRole | null, view: DrawView | null): DrawView | null {
  if (!view || view.phase === 'ready') return view;
  const { mask, ...full } = view;
  const rest = { ...full };
  if (role !== 'console' && rest.phase === 'spinning') delete rest.auto;
  // 只有明確說不用遮才給全名：沒有這個欄位（很久以前存的、漏帶的）當作要遮
  if (mask === false || role === 'console') return rest;
  return rest.phase === 'spinning'
    ? { ...rest, sample: rest.sample.map(maskName) }
    : { ...rest, winners: rest.winners.map((w) => ({ ...w, n: maskName(w.n) })) };
}

/** 這支手機是用比較舊的個人碼進來的（整場重新產生個人碼後要斷開） */
export function codeOutdated(att: Attachment | null, floor: number): boolean {
  return att?.role === 'attendee' && (att.codeVersion ?? 0) < floor;
}
