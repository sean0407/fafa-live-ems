import { useCallback, useEffect, useRef, useState } from 'react';
import { CANCEL_REASONS, CANCEL_REASON_LABELS, type CancelReason, type ClockAnchor } from '@fafa/core';
import { keepVoids, type DrawPrize, type DrawView } from '@fafa/protocol';
import { FatalConnectError } from '@fafa/protocol/client';
import { livePost } from './token';
import { MANUAL_TEXT, UNSAVED_TEXT, useAutoReveal } from './auto-reveal';
import { useNextFocus } from './next-focus';
import { AirSlot, CueSlot, DeskTag, useAirLost, useAirNeed, useDesk, useWant, type CueView } from './Desk';
import { useSort } from './Sort';
import { WorkPanel } from './Work';
import { AssignForm, BonusForm, WinnerList, type AssignInput, type BonusInput, type Person } from './DrawForms';

interface BoardPrize extends DrawPrize { perDraw: number; rounds: number; next: number; version: number; vacant: number; autoReveal?: number | null }
type Pick = { prize: string; redraw: boolean } | { board: BoardScene };
/** 和抽獎有關、沒有動作要做的畫面 */
const BOARD_SCENES = { rules: '抽獎規則', winners: '得獎者總覽' } as const;
type BoardScene = keyof typeof BOARD_SCENES;
/** 確認框只放得下幾行：名稱太長就截短，完整的在上面的大螢幕畫面裡 */
const shortName = (s: string): string => { const c = [...s]; return c.length > 24 ? `${c.slice(0, 23).join('')}⋯` : s; };
type Revealed = Extract<DrawView, { phase: 'revealed' }>;
interface Board { epoch: number; status: string; pending: string | null; prizes: BoardPrize[] }
/** stale：伺服器認得這是晚到的重送，什麼都沒動（畫面也不該動） */
type Reply = { view: DrawView | null; stage: boolean; revealed?: boolean; base?: number; version?: number; stale?: boolean };
type Failure = Error & { status?: number; code?: string };
/** 操作者在確認框裡看到、按下「確定開始」時要一模一樣的那一份。 */
interface Confirming { prize: string; name: string; count: number; version: number; redraw: boolean }

/** 剩下的名額都是作廢空出來的：這一輪只能是重抽 */
const onlyRedraw = (p: BoardPrize) => p.vacant > 0 && p.left - p.vacant <= 0;

/** 揭曉之後多久才能按下一步（擋連點兩下） */
const JUST_REVEALED_MS = 1200;

/** 獎項的剩餘數量多久自己重讀一次（別台控台、後台的修改都會反映進來）。 */
const BOARD_REFRESH_MS = 15_000;

/**
 * 控台的抽獎面板（AC-DRW-02、04；AC-LIV-04 的再確認）。
 * 流程：選獎項（舞台顯示獎項與符合人數）→ 開始（要再確認；結果在這一步就定了）→ 揭曉。
 * 揭曉之前這台電腦也拿不到得獎者：伺服器還沒交出來。所以還沒揭曉時只能整輪取消，不能挑人作廢。
 * 獎項設了自動揭曉時，由主控的這台倒數，到了送出和按「揭曉」一樣的請求；隨時可以提早按，或停下來改成手動。
 * 揭曉之後才能作廢某一位、重抽補缺額（AC-DRW-05）。另有現場加碼（AC-DRW-06）與指定頒獎（AC-DRW-07）。
 */
export function DrawPanel({ saveOrder, changed = '', show, eventId, online, draw, onDraw, getToken, local, epoch, clock, held, stageHeld = false, onDenied }: {
  /** 大螢幕正在放救場畫面：轉動中的這一輪改成手動揭曉 */ held: boolean; /** 有一台舞台在這一輪轉動時按了救場（舞台回報的） */ stageHeld?: boolean;
  /** 換獎項的順序 */ saveOrder: (ids: string[], was: string[]) => Promise<void>;
  /** 獎項清單在別的地方變了（離線時換過順序、補傳了順序）：變了就重讀 */ changed?: string;
  /** 操作區現在是不是抽獎；不是的話只是藏起來，自動揭曉照樣倒數 */
  show: boolean;
  eventId: string; online: boolean; draw: DrawView | null; onDraw: (view: DrawView | null, base?: number) => void; getToken: () => Promise<string>;
  /** 離線進行：請求不送伺服器，改由這台電腦處理（回應的形狀一樣）。這時抽出的結果標示「離線產生」，沒有指定頒獎。 */
  local?: <T>(path: string, body?: unknown) => Promise<T>;
  /** 這台現在的主控世代（自動揭曉用）；不是主控、還不能操作時是 null，不倒數 */
  epoch: number | null;
  /** 伺服器時間的錨點（自動揭曉用）；離線時是 local */
  clock: ClockAnchor | 'local' | null;
  /** 伺服器說沒有權限了：外面的舞台縮圖也要收起來 */
  onDenied?: (no: boolean) => void;
}) {
  const desk = useDesk();
  /** 清單上點了要預覽的：獎項，或抽獎規則、得獎者總覽。沒點就是接下來要抽的獎 */
  const [pick, setPick] = useState<Pick | null>(null);
  useWant('draw', (prize) => setPick({ prize, redraw: false }));
  const [board, setBoard] = useState<Board | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  /** 按了「確定開始」還在等：那顆按鈕已經收起來，處理中要標在接手的大按鈕上 */
  const [starting, setStarting] = useState(false);
  const [confirming, setConfirming] = useState<Confirming | null>(null);
  /** 舞台沒收到畫面時，記著剛剛那個動作，讓操作者重送 */
  const [resend, setResend] = useState<null | (() => Promise<void>)>(null);
  /** 最近一次動作，舞台有沒有換上去 */
  const [unsynced, setUnsynced] = useState(false);
  const [gone, setGone] = useState(false);
  const refused = useRef(false);
  /** 正在確認要不要整輪取消的那一輪（記住是哪一輪：畫面換成別輪就收掉） */
  const [cancelling, setCancelling] = useState<string | null>(null);
  /** 整輪取消的原因（留在稽核紀錄）。預設「操作錯誤」：現場最常見，也不會多拖一步。 */
  const [cancelReason, setCancelReason] = useState<CancelReason>('mistake');
  const [tool, setTool] = useState<null | 'bonus' | 'assign'>(null);
  /** 正在看哪個獎項已經揭曉的得獎者（找以前幾輪的人作廢） */
  const [history, setHistory] = useState<{ prize: string; name: string; rounds: Revealed[] } | null>(null);
  /** 加碼、指定頒獎上一次送出的編號與內容：一模一樣的內容再送用同一個編號（伺服器不會多建一個），內容改了就換新的 */
  const toolRequest = useRef<{ id: string; body: string } | null>(null);
  const requestFor = (body: unknown): string => {
    const text = JSON.stringify(body);
    if (toolRequest.current?.body !== text) toolRequest.current = { id: crypto.randomUUID(), body: text };
    return toolRequest.current.id;
  };
  /** 這一次「開始」的編號：送出失敗後再按，用同一個編號，伺服器不會抽第二次。換了獎項就換編號。 */
  const request = useRef<{ id: string; prize: string } | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const send = useCallback(async <T,>(path: string, body: unknown = {}) => (local ? local<T>(path, body) : livePost<T>(eventId, path, body, getToken())), [eventId, getToken, local]);
  const post = useCallback(<T,>(path: string, body: unknown = {}) => send<T>(`draw/${path}`, body), [send]);
  const fail = useCallback((e: Failure) => {
    if (!alive.current) return;
    setError(e.message);
    // 換不到憑證（登出了、被移出這家公司）和伺服器拒絕一樣：把面板收起來
    if (e.status === 401 || e.status === 403 || e instanceof FatalConnectError) { refused.current = true; setGone(true); onDenied?.(true); }
  }, [onDenied]);
  /** 只用最後送出的那一次的回應：先送的比較晚回來時不會蓋掉新的 */
  const boardCall = useRef(0);
  const loadBoard = useCallback(async (quiet = false): Promise<Board | null> => {
    const mine = ++boardCall.current;
    try {
      const b = await post<Board>('board');
      if (!alive.current || mine !== boardCall.current) return b;
      if (!refused.current) onDenied?.(false);
      setBoard(b);
      return b;
    } catch (e) {
      // 背景的定時重讀失敗不吵人（下一次會再試）；沒有權限了例外
      const f = e as Failure;
      if (!quiet || f.status === 401 || f.status === 403 || f instanceof FatalConnectError) fail(f);
      return null;
    }
  }, [post, fail, onDenied]);

  // 抽獎的狀態一變（別台控台操作的也算；有人被作廢也算）就重讀獎項的剩餘數量與缺額
  const voidedNow = draw?.phase === 'revealed' ? draw.winners.filter((w) => w.v).length : 0;
  const drawKey = draw ? `${draw.phase}:${'id' in draw ? draw.id : draw.prize.id}:${voidedNow}` : '';
  const historyPrize = history?.prize ?? null;
  /** 重讀開著的「得獎者／作廢」面板（別台控台作廢的也要看得到）；已經標成作廢的不會被舊的回應改回來 */
  const historyCall = useRef(0);
  const loadHistory = useCallback(async (prize: string) => {
    const mine = ++historyCall.current;
    try {
      const r = await post<{ rounds: Revealed[] }>('winners', { prize });
      if (!alive.current || mine !== historyCall.current) return;
      setHistory((h) => (h && h.prize === prize
        ? { ...h, rounds: r.rounds.map((x) => { const old = h.rounds.find((o) => o.id === x.id); return old ? keepVoids(old, x) : x; }) }
        : h));
    } catch { /* 背景重讀失敗不吵人，下一次再試 */ }
  }, [post]);
  useEffect(() => {
    if (!online || gone) return;
    void loadBoard();
    if (historyPrize) void loadHistory(historyPrize);
  }, [online, gone, drawKey, changed, historyPrize, loadBoard, loadHistory]);
  // 開放報到、後台新增獎項都不會通知控台：定時重讀，回到這個分頁時也重讀
  useEffect(() => {
    if (!online || gone) return;
    const again = () => { if (document.visibilityState === 'visible') void loadBoard(true); };
    const t = setInterval(again, BOARD_REFRESH_MS);
    window.addEventListener('focus', again);
    document.addEventListener('visibilitychange', again);
    return () => { clearInterval(t); window.removeEventListener('focus', again); document.removeEventListener('visibilitychange', again); };
  }, [online, gone, loadBoard]);
  // 這一輪已經開始了（不管是這台送成功，還是回應沒收到但舞台已經在轉）：那個編號用完了，下一輪要用新的
  const phase = draw?.phase ?? 'none';
  useEffect(() => { if (phase !== 'ready') request.current = null; }, [phase, drawKey]);
  // 確認框開著的時候，獎項被換掉（別台控台）或這一輪的人數變了：收掉確認框，請操作者看過新的內容再確認
  const readyPrize = draw?.phase === 'ready' ? draw.prize.id : null;
  const readyCount = draw?.phase === 'ready' ? draw.count : null;
  const readyRedraw = draw?.phase === 'ready' ? draw.redraw === true : null;
  useEffect(() => {
    if (!confirming) return;
    if (readyPrize === confirming.prize && readyCount === confirming.count && readyRedraw === confirming.redraw) return;
    setConfirming(null);
    setError('獎項或抽出的人數剛剛變了，請看過新的內容再確認一次。');
  }, [confirming, readyPrize, readyCount, readyRedraw]);

  /** unsure：連不上或等太久時多說的一句話（那個動作可能其實成功了，要操作者先看一下再決定要不要重送） */
  const act = useCallback(async (fn: () => Promise<Reply>, retry?: () => Promise<void>, after?: (r: Reply) => void, unsure?: string) => {
    if (busy) return; // 連點兩下只算一次
    setBusy(true);
    setError('');
    const owed = resend;
    setResend(null);
    try {
      const r = await fn();
      if (!alive.current) return;
      // 沒有動到舞台的（只加到清單）：上一步欠的「重送到舞台」還在
      if (r.stale) { after?.(r); if (owed) setResend(() => owed); void loadBoard(); return; }
      // 晚到的舊回應由 onDraw 那邊擋掉（和房間用同一套規則），不會把已揭曉退回轉動中
      if (!r.revealed) onDraw(r.view, r.base);
      after?.(r);
      setUnsynced(!r.stage);
      if (!r.stage && retry) { setError('已經完成，但舞台沒有收到畫面。請按「重送到舞台」。'); setResend(() => retry); }
      void loadBoard();
    } catch (e) {
      const f = e as Failure;
      fail(unsure && f.code === 'network' ? Object.assign(f, { message: `${f.message}${unsure}` }) : f);
      void loadBoard();
    } finally {
      if (alive.current) setBusy(false);
    }
  }, [busy, resend, onDraw, loadBoard, fail]);

  /** redraw：這一輪是重抽，補作廢空出來的缺額 */
  const select = (prize: string | null, redraw = false, done?: () => void): void => {
    setConfirming(null);
    setTool(null);
    const run = async (): Promise<void> => act(() => post<Reply>('select', { prize, redraw }), run, () => done?.());
    void run();
  };
  /** 按「開始抽獎」：先向伺服器重讀一次這個獎項（最新的人數與設定），確認框顯示的就是這一份。 */
  const ask = () => {
    if (!draw || draw.phase !== 'ready') return;
    const { id: prize, name } = draw.prize;
    const redraw = draw.redraw === true;
    const run = async (): Promise<void> => act(() => post<Reply>('select', { prize, redraw }), run, (r) => {
      if (r.view?.phase !== 'ready' || r.view.prize.id !== prize || typeof r.version !== 'number') return;
      if (r.view.count < 1) return;
      setConfirming({ prize, name: r.view.prize.name || name, count: r.view.count, version: r.version, redraw });
    });
    void run();
  };
  const start = async () => {
    const sure = confirming;
    if (!sure || draw?.phase !== 'ready' || draw.prize.id !== sure.prize || draw.count !== sure.count || (draw.redraw === true) !== sure.redraw) return;
    if (busy) return;
    const b = board ?? await loadBoard();
    if (!b) return;
    if (request.current?.prize !== sure.prize) request.current = { id: crypto.randomUUID(), prize: sure.prize };
    const id = request.current.id;
    // version、count：伺服器會核對現在的設定與人數是不是操作者確認的那一份，不是就不抽
    const go = () => post<Reply>('start', { prize: sure.prize, epoch: b.epoch, request: id, version: sure.version, count: sure.count, redraw: sure.redraw });
    const run = async (): Promise<void> => act(async () => {
      const r = await go();
      // 伺服器收到了（不管舞台有沒有收到）：下一次「開始」要用新的編號
      request.current = null;
      return r;
    }, async () => act(go, run));
    setConfirming(null);
    setStarting(true);
    void run().finally(() => { if (alive.current) setStarting(false); });
  };
  /** still：倒數到了自己送的才有。換憑證可能等很久，真的要送出去的前一刻再確認一次，過期了就不送 */
  const reveal = async (id: string, still?: () => boolean) => {
    if (busy) return;
    // 獎項清單還沒讀到（一開就遇到網路不穩）也要能揭曉：先讀一次
    const b = board ?? await loadBoard();
    if (!b) return;
    const go = async () => {
      if (still) {
        if (!local) await getToken();
        if (!still()) throw Object.assign(new Error('沒有準時送出，所以不自動揭曉。請自己按「揭曉」。'), { code: 'auto_late' });
      }
      return post<Reply>('reveal', { draw: id, epoch: b.epoch, ...(still ? { auto: true } : {}) });
    };
    const again = async (): Promise<void> => act(() => post<Reply>('reveal', { draw: id, epoch: b.epoch }), again);
    void act(go, again);
  };
  /** 整輪取消：只有還沒揭曉時能用。這時沒有人看過名單，取消的回應也不含名單。 */
  const cancelRound = async (id: string) => {
    if (busy) return;
    const b = board ?? await loadBoard();
    if (!b) return;
    const run = async (): Promise<void> => act(() => post<Reply>('cancel', { draw: id, epoch: b.epoch, reason: cancelReason }), run, () => setCancelling(null));
    void run();
  };
  /** 作廢一位已經揭曉的得獎者。 */
  /** 作廢成功後要準備重抽的獎：等這次送完（busy 放開）再送 */
  const [redrawNext, setRedrawNext] = useState<string | null>(null);
  const voidWinner = async (winner: string, reason: string, returnToPool: boolean, redraw: string | null = null) => {
    if (busy) return;
    const b = board ?? await loadBoard();
    if (!b) return;
    const run = async (): Promise<void> => act(() => post<Reply>('void', { winner, epoch: b.epoch, reason, returnToPool }), run, (r) => {
      const v = r.view;
      if (v?.phase === 'revealed') setHistory((h) => (h ? { ...h, rounds: h.rounds.map((x) => (x.id === v.id ? keepVoids(x, v) : x)) } : h));
      setRedrawNext(redraw);
    });
    void run();
  };
  const showWinners = async (p: BoardPrize) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const r = await post<{ rounds: Revealed[] }>('winners', { prize: p.id });
      if (alive.current) setHistory({ prize: p.id, name: p.name, rounds: r.rounds });
    } catch (e) {
      fail(e as Failure);
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  const openTool = (t: 'bonus' | 'assign') => { setConfirming(null); setError(''); setTool(t); };
  const addBonus = async (v: BonusInput) => {
    if (busy) return;
    const b = board ?? await loadBoard();
    if (!b) return;
    const body = { name: v.name, quantity: v.quantity, provider: v.provider || null, repeat: v.repeat };
    const request = requestFor({ t: 'bonus', ...body });
    const run = async (): Promise<void> => act(
      () => post<Reply>('bonus', { epoch: b.epoch, request, ...body, ...(v.stage ? {} : { stage: false }) }),
      run, () => { toolRequest.current = null; setTool(null); },
      '這一次加碼可能已經建立了：請先看上面的獎項清單有沒有出現（有的話直接點它），沒有再送一次。');
    void run();
  };
  const assign = async (v: AssignInput) => {
    if (busy) return;
    const b = board ?? await loadBoard();
    if (!b) return;
    const body = { name: v.name, provider: v.provider || null, attendee: v.attendee };
    const request = requestFor({ t: 'assign', ...body });
    const run = async (): Promise<void> => act(
      () => send<Reply>('award/assign', { epoch: b.epoch, request, ...body }),
      run, () => { toolRequest.current = null; setTool(null); },
      '這一次頒獎可能已經送出了：請先看舞台是不是已經顯示這個獎，沒有的話不要改內容，直接再按一次（不會頒兩次）。');
    void run();
  };
  const searchPeople = useCallback((q: string) => send<{ rows: Person[]; more: boolean }>('award/search', { q }), [send]);

  const sort = useSort((board?.prizes ?? []).map((p) => p.id), async (ids, was) => { await saveOrder(ids, was); void loadBoard(true); });

  const pendingId = draw?.phase === 'spinning' ? draw.id : board?.pending ?? null;
  const spinning = pendingId !== null;
  // 確認框是為某一輪開的：那一輪不在了（揭曉、被取消、換成下一輪）就收掉
  useEffect(() => { if (cancelling !== null && cancelling !== pendingId) setCancelling(null); }, [cancelling, pendingId]);
  const disabled = busy || !online || gone;
  // 自動揭曉：時間到了叫的就是上面按「揭曉」的同一個 reveal
  const { step: auto, unsaved, stop: stopAuto, sending } = useAutoReveal({
    eventId, draw, epoch, clock, held: held || stageHeld, settle: stageHeld ? 0 : 300, unsynced, online, idle: !busy && !gone && board !== null, reveal: (id, still) => void reveal(id, still),
  });
  // 剛揭曉的一秒多，下一步的按鈕先不能按：它就在「揭曉」原本的位置，連點兩下會把剛出現的得獎者換掉
  const revealedId = draw?.phase === 'revealed' ? draw.id : null;
  const [settled, setSettled] = useState<string | null>(null);
  useEffect(() => {
    if (revealedId === null) return;
    const t = setTimeout(() => setSettled(revealedId), JUST_REVEALED_MS);
    return () => clearTimeout(t);
  }, [revealedId]);
  const hold = disabled || (revealedId !== null && settled !== revealedId);
  const followKeys = useNextFocus(desk.root, !hold);
  // 作廢並重抽的第二步：只把重抽放上大螢幕，開始還是要人按。送的時候畫面已經不是那個獎就算了
  useEffect(() => {
    if (!redrawNext || busy) return;
    setRedrawNext(null);
    if (draw?.phase === 'revealed' && draw.prize.id === redrawNext && !disabled) select(redrawNext, true);
  });
  // 這些會把大螢幕換成抽獎：問答作答中先問一次。答應時照當下的狀況做，不是問的那時候
  const latest = useRef({ voidWinner, addBonus, assign });
  latest.current = { voidWinner, addBonus, assign };
  const voiding = (winner: string, reason: string, back: boolean, redraw: string | null = null) => {
    const go = () => void latest.current.voidWinner(winner, reason, back, redraw);
    if (local && !redraw) go(); else desk.leave('draw', go, 'draw-tool');
  };
  const closeTool = () => { desk.forget('draw-tool'); setTool(null); };
  const closed = board?.status === 'draft' || board?.status === 'ended' || board?.status === 'readonly';
  const boardPrize = draw ? board?.prizes.find((p) => p.id === draw.prize.id) : undefined;
  const contest = draw?.prize.kind === 'contest';
  const assigned = draw?.prize.kind === 'assigned' || contest;
  // 下一個要抽的獎：清單上的順序，這個獎後面第一個還有名額的；後面都抽完了就從頭找
  const at = draw ? board?.prizes.findIndex((p) => p.id === draw.prize.id) ?? -1 : -1;
  const nextPrize = board && !closed ? [...board.prizes.slice(at + 1), ...board.prizes.slice(0, at + 1)].find((p) => p.left > 0 && p.id !== draw?.prize.id) ?? null : null;
  /** 正在播的這個獎還有名額（含作廢空出來的）：先把它抽完，右邊的按鈕才是主要按鈕 */
  const again = desk.scene === 'draw' && !!boardPrize && !assigned && boardPrize.left > 0;
  useAirNeed('draw', spinning ? 'must' : draw && (draw.phase === 'ready' || again) ? 'act' : null);
  // 預覽的那一項：自己點的；沒點、或點的那個已經抽完了，就是接下來要抽的獎
  const picked = pick && 'prize' in pick && !closed ? board?.prizes.find((p) => p.id === pick.prize && p.left > 0) ?? null : null;
  /** 自己點的那個獎不見了（別台刪掉、抽完）：不能默默換成別的獎，請操作的人重新選 */
  const pickLost = !!pick && 'prize' in pick && !!board && !closed && !picked && !!nextPrize;
  const cued = pickLost || (pick && 'board' in pick) ? null : picked ?? nextPrize;
  useAirLost('draw', resend !== null);
  const cuedRedraw = !!cued && cued.vacant > 0 && (onlyRedraw(cued) || (picked !== null && pick !== null && 'prize' in pick && pick.redraw));
  const cuedCount = !cued ? 0 : cuedRedraw ? Math.min(cued.vacant, cued.left) : Math.min(cued.perDraw, cued.left - cued.vacant);
  const cueView: CueView | null = pick && 'board' in pick ? { scene: pick.board } : cued ? { scene: 'draw', draw: { phase: 'ready', prize: cued, count: cuedCount, eligible: 0, ...(cuedRedraw ? { redraw: true } : {}) } } : null;
  const onAir = pick && 'board' in pick ? desk.scene === pick.board : !!cued && desk.scene === 'draw' && draw?.phase === 'ready' && draw.prize.id === cued.id && (draw.redraw === true) === cuedRedraw;
  /** 預覽的這一項還不能播出的原因 */
  const cueWhy = pickLost && !spinning ? '選的獎沒有名額了，請重新選' : onAir ? '已經在大螢幕上' : spinning && (cued || !(pick && 'board' in pick)) ? '先做完右邊這一輪' : cued || (pick && 'board' in pick) ? null
    : !board ? '讀取獎項中⋯' : board.status === 'draft' ? '開放報到後才能抽獎' : closed ? '活動已經結束' : board.prizes.length === 0 ? '還沒有獎項' : draw && boardPrize && boardPrize.left > 0 ? '沒有下一個獎了' : '獎項都抽完了';
  /** 自己在清單上點的：預覽一定換成這一個，就算流程正在預覽別的 */
  const choose = (p: Pick) => { desk.open('draw'); setPick(p); };
  const putCue = () => {
    if (pick && 'board' in pick) { desk.put(pick.board); setPick(null); } else if (cued) {
      // 流程可能已經先選好下一個獎：只放掉剛播的這一個
      const was = pick;
      select(cued.id, cuedRedraw, () => setPick((p) => (p === was ? null : p)));
    }
  };
  /** 出錯與重送和按鈕放在一起：操作的人眼睛就在那裡 */
  const problem = <>
    {error && tool === null && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
    {resend && <div className="row"><button disabled={disabled} onClick={() => void resend()}>重送到舞台</button></div>}
  </>;
  return (
    <WorkPanel show={show} label="抽獎" testid="draw-panel" phase={spinning ? 'spinning' : draw?.phase ?? 'none'}>
      {/* 沒有權限了：只留下說明，不再顯示獎項與名單 */}
      {gone ? <div className="side"><p className="error" role="alert" style={{ margin: 0 }}>{error || '沒有權限操作這場活動的抽獎。'}</p></div> : <>
      <CueSlot id={cued ? `${cued.id}${cuedRedraw ? ':redraw' : ''}` : pick && 'board' in pick ? pick.board : null} tab="draw" testid="draw-panel" button="draw-next" onKeys={followKeys} disabled={cued ? hold : !desk.canPut} onPut={putCue} name={cued ? cued.name : pick && 'board' in pick ? BOARD_SCENES[pick.board] : null}
        view={cueView} why={cueWhy} note={cued ? <>{cuedRedraw && <span className="draw-tag">重抽</span>}{cued.kind === 'bonus' && <span className="draw-tag">加碼</span>}抽 {cuedCount} 位</> : null}>
        {cueWhy === '獎項都抽完了' && !draw?.phase?.startsWith('spin') && (
          <div className="row" data-testid="draw-all-done">
            <button type="button" className={desk.acting ? undefined : 'primary'} disabled={!desk.canPut || desk.scene === 'winners'} onClick={() => desk.put('winners')}>放得獎者總覽</button>
            <button type="button" disabled={disabled} onClick={() => { desk.open('draw'); openTool('bonus'); }}>現場加碼</button>
          </div>
        )}
        {desk.owner !== 'draw' && problem}
      </CueSlot>
      <AirSlot tab="draw" testid="draw-panel" onKeys={followKeys}>
        {spinning ? (
          <div className="stack" data-testid="draw-spinning">
            {cancelling === pendingId ? (
              <div className="warn stack" data-testid="draw-cancel-confirm">
                <span>要取消{draw?.phase === 'spinning' ? <>「{draw.prize.name}」第 {draw.round} 輪</> : '這一輪'}嗎？這一輪的結果會作廢（沒有人看過名單），名額與人都回到獎池，之後可以重新抽。取消會留在紀錄裡。</span>
                <label>取消的原因（會留在稽核紀錄）
                  <select data-focus="" value={cancelReason} disabled={busy} onChange={(e) => setCancelReason(e.target.value as CancelReason)}>
                    {CANCEL_REASONS.map((r) => <option key={r} value={r}>{CANCEL_REASON_LABELS[r]}</option>)}
                  </select>
                </label>
                <div className="row">
                  <button className="primary" disabled={disabled} onClick={() => void cancelRound(cancelling)}>確定取消這一輪</button>
                  <button disabled={busy} onClick={() => setCancelling(null)}>不取消</button>
                </div>
              </div>
            ) : (
              <>
                {/* 自己按了就停下倒數：不管這次有沒有成功，都不會再自動送一次 */}
                <button className="primary next-btn" disabled={disabled} onClick={() => { sending(pendingId); void reveal(pendingId); }}>揭曉</button>
                {auto.do !== 'none' && (
                  <div className="row" data-testid="draw-auto" data-do={auto.do}>
                    {auto.do === 'wait' ? <><span><strong className="draw-auto-left" data-testid="draw-auto-left">{auto.left}</strong> 秒後自動揭曉</span><button disabled={gone} onClick={() => stopAuto(pendingId)}>先不要自動揭曉</button></>
                      : <span role="status">{auto.do === 'reveal' || busy ? '揭曉中⋯' : unsaved ? UNSAVED_TEXT : MANUAL_TEXT[auto.why]}</span>}
                  </div>
                )}
                <div className="row">
                  <span className="next-note">{draw?.phase === 'spinning' ? <>「{draw.prize.name}」第 {draw.round} 輪，抽 {draw.count} 位：</> : '有一輪抽獎'}<strong>結果已經決定，還沒公布。</strong>這台電腦現在也看不到是誰。</span>
                  {/* 正在決定要不要取消時不能自己揭曉：打開確認框就停下倒數 */}
                  <button disabled={disabled} onClick={() => { stopAuto(pendingId); setCancelReason('mistake'); setCancelling(pendingId); }} data-testid="draw-cancel">整輪取消</button>
                </div>
              </>
            )}
          </div>
        ) : draw?.phase === 'ready' ? (
          confirming ? (
            <div className="warn stack" data-testid="draw-confirm">
              <span>要開始{confirming.redraw ? '重抽' : '抽'}「{shortName(confirming.name)}」，這一輪{confirming.redraw ? '補' : '抽'} <strong>{confirming.count}</strong> 位。<strong>按下去結果就決定了。</strong>{boardPrize?.autoReveal ? `開始後 ${boardPrize.autoReveal} 秒會自動揭曉。` : ''}要更正只能整輪取消，或揭曉後作廢。</span>
              <div className="draw-sure">
                <button className="primary next-btn" disabled={disabled} onClick={() => void start()}>確定開始</button>
                <button disabled={busy} onClick={() => setConfirming(null)}>先不要</button>
              </div>
            </div>
          ) : (
            <div className="stack" data-testid="draw-ready">
              <button className="primary next-btn" key={starting ? 'starting' : 'ask'} aria-busy={starting || undefined} disabled={disabled || draw.count < 1} onClick={ask}>{draw.redraw ? '開始重抽' : '開始抽獎'}</button>
              <div className="row">
                <span className="next-note">{draw.redraw && <span className="draw-tag">重抽</span>}{draw.prize.kind === 'bonus' && <span className="draw-tag">加碼</span>}「{draw.prize.name}」：現在符合資格 <strong>{draw.eligible}</strong> 人，這一輪{draw.redraw ? '補' : '抽'} <strong>{draw.count}</strong> 位。<span data-testid="draw-synced">{unsynced ? '舞台還沒有顯示這個獎項。' : '舞台已經顯示這個獎項。'}</span></span>
                <button disabled={disabled} onClick={() => select(null)}>收起抽獎畫面</button>
              </div>
              {draw.count < 1 && (!draw.redraw && boardPrize && boardPrize.vacant > 0 && boardPrize.left > 0 ? (
                <div className="stack">
                  <p className="error" style={{ margin: 0 }}>這個獎項剩下的名額是作廢空出來的，要用重抽來補。</p>
                  <div className="row"><button className="primary" disabled={disabled} onClick={() => select(draw.prize.id, true)}>重抽補缺額（{Math.min(boardPrize.vacant, boardPrize.left)} 位）</button></div>
                </div>
              ) : <div className="stack" data-testid="draw-nobody">
                <p className="error" style={{ margin: 0 }}>現在沒有符合資格的人可以抽。</p>
                <details><summary>看原因</summary>
                  <ul><li>還沒有人報到：到「報到」看人數。</li><li>報到的人都中過獎了：這個獎項沒有開放重複中獎。</li><li>這個獎項只給特定的人：看這個獎項的資格設定。</li></ul>
                </details>
              </div>)}
            </div>
          )
        ) : draw?.phase === 'revealed' ? (
          <div className="next-pair">
            {!assigned && boardPrize && boardPrize.vacant > 0 && boardPrize.left > 0 && (
              <button className={again ? 'primary' : undefined} disabled={hold} onClick={() => select(draw.prize.id, true)} data-testid="draw-redraw">重抽補缺額（{Math.min(boardPrize.vacant, boardPrize.left)} 位）</button>
            )}
            {!assigned && boardPrize && boardPrize.left - boardPrize.vacant > 0 && (
              <button className={boardPrize.vacant > 0 || !again ? undefined : 'primary'} disabled={hold} onClick={() => select(draw.prize.id)}>這個獎項再抽一輪（剩 {boardPrize.left - boardPrize.vacant} 個）</button>
            )}
            <button disabled={hold} onClick={() => select(null)}>收起抽獎畫面</button>
          </div>
        ) : null}
        {problem}
      </AirSlot>
      <div className="side stack">
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <h2 style={{ margin: 0 }}>獎項{local && <span className="tag offline-tag" data-testid="draw-offline-tag">離線產生</span>}</h2>
          <button className="draw-small" disabled={disabled} onClick={() => { void loadBoard(); if (historyPrize) void loadHistory(historyPrize); }} data-testid="draw-reload">重新讀取</button>
        </div>
        {local && <p className="muted" style={{ margin: 0 }} data-testid="draw-offline-note">離線進行：用這台電腦上的名單與同一套規則抽獎，結果記在這台並標示「離線產生」，回到線上後補傳。</p>}
        {!board && !error && <p className="muted" style={{ margin: 0 }}>讀取獎項中⋯</p>}
        {board?.status === 'draft' && <p className="muted" style={{ margin: 0 }}>開放報到之後才能抽獎。</p>}
        {board && board.prizes.length === 0 && <p className="muted" style={{ margin: 0 }}>還沒有獎項。按「修改內容」新增；彩排中請先回「設定」。</p>}
        {!spinning && draw?.phase === 'revealed' && (
          <div className="stack" data-testid="draw-result">
            <p style={{ margin: 0 }}>
              {assigned ? <><span className="draw-tag">{contest ? '問答頒獎' : '指定頒獎'}</span>「{draw.prize.name}」頒給：</>
                : <>{draw.redraw && <span className="draw-tag">重抽</span>}「{draw.prize.name}」第 {draw.round} 輪的得獎者（{draw.winners.length - voidedNow} 位{voidedNow > 0 ? `，另有 ${voidedNow} 位已作廢` : ''}）：</>}
            </p>
            <WinnerList winners={draw.winners} disabled={disabled || closed === true} error={error} onVoid={(w, reason, back) => voiding(w, reason, back)}
              onRedraw={assigned || !boardPrize ? undefined : (w, reason, back) => voiding(w, reason, back, draw.prize.id)} />
          </div>
        )}
        {board && !closed && board.prizes.length > 1 && <div className="row">{sort.toggle('prize-sort', gone || !online)}</div>}
        {sort.problem}
        {board && board.prizes.length > 0 && (
          <ul className="draw-prizes" data-testid="draw-prizes" data-reorder="">
            {board.prizes.map((p) => {
              const air = desk.scene === 'draw' && draw !== null && draw.prize.id === p.id;
              const only = onlyRedraw(p);
              return (
                <li key={p.id} {...sort.item(p.id)}>
                  {sort.grip(p.id)}
                  <button aria-pressed={cued?.id === p.id} disabled={gone || !online || p.left <= 0 || closed} onClick={() => choose({ prize: p.id, redraw: only })}>
                    <strong>{p.kind === 'bonus' && <span className="draw-tag">加碼</span>}{p.name}</strong>
                    <DeskTag air={air} cue={cued?.id === p.id} />
                    <span>{p.left <= 0 ? '已抽完' : only ? `缺額 ${Math.min(p.vacant, p.left)} 位，待重抽` : `剩 ${p.left - p.vacant}／${p.quantity} 個，每次抽 ${p.perDraw} 位`}</span>
                  </button>
                  {sort.arrows(p.id, p.name)}
                  {!spinning && !sort.on && (p.rounds > 0 || (p.vacant > 0 && !only)) && (
                    <div className="row draw-prize-more">
                      {p.vacant > 0 && !only && p.left > 0 && <button className="draw-small" disabled={disabled || closed} onClick={() => choose({ prize: p.id, redraw: true })}>重抽缺額 {Math.min(p.vacant, p.left)} 位</button>}
                      {p.rounds > 0 && <button className="draw-small" disabled={disabled} onClick={() => void showWinners(p)}>得獎者／作廢</button>}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        <ul className="draw-prizes" aria-label="抽獎的其他畫面">
          {(Object.keys(BOARD_SCENES) as BoardScene[]).map((k) => (
            <li key={k}><button aria-pressed={!!pick && 'board' in pick && pick.board === k} data-testid={`cue-${k}`} onClick={() => choose({ board: k })}>
              <strong>{BOARD_SCENES[k]}</strong><DeskTag air={desk.scene === k} cue={!!pick && 'board' in pick && pick.board === k} />
            </button></li>
          ))}
        </ul>
        {!spinning && history && (
          <div className="draw-form stack" data-testid="draw-history">
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <strong>「{history.name}」已揭曉的得獎者</strong>
              <button className="draw-small" onClick={() => setHistory(null)}>關閉</button>
            </div>
            {history.rounds.length === 0 && <p className="muted" style={{ margin: 0 }}>還沒有揭曉過。</p>}
            {history.rounds.map((r) => (
              <div className="stack" key={r.id}>
                <span className="muted">第 {r.round} 輪{r.redraw ? '（重抽）' : ''}</span>
                <WinnerList winners={r.winners} disabled={disabled || closed === true} error={error} onVoid={(w, reason, back) => voiding(w, reason, back)} />
              </div>
            ))}
          </div>
        )}
        {!spinning && board && !closed && (
          tool === 'bonus' ? <BonusForm disabled={disabled} error={error} onSubmit={(v) => (v.stage ? desk.leave('draw', () => void latest.current.addBonus(v), 'draw-tool') : void addBonus(v))} onCancel={closeTool} />
            : tool === 'assign' ? <AssignForm disabled={disabled} error={error} search={searchPeople} onSubmit={(v) => desk.leave('draw', () => void latest.current.assign(v), 'draw-tool')} onCancel={closeTool} />
              : (
                <div className="row">
                  <button disabled={disabled} onClick={() => openTool('bonus')} data-testid="draw-bonus-open">現場加碼</button>
                  {!local && <button disabled={disabled} onClick={() => openTool('assign')} data-testid="draw-assign-open">指定頒獎</button>}
                </div>
              )
        )}
      </div>
      </>}
    </WorkPanel>
  );
}
