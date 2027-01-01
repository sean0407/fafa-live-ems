import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { PHASES, startChecks, startMissed, type Phase, type ReadyFacts, type StartKey } from '@fafa/core/readiness';
import { adminHash, type AdminTab, type DeskPart } from '@fafa/core/admin-place';
import { twoPages } from '../../web/src/two-pages';
import { leaveAnyway, okToLeave, unsavedNow } from '../../web/src/unsaved';
import { SAVED } from './Setup';
import { Cleared } from './Cleared';
import { EndAsk } from './End';
import { clearLocal } from './offline-store';
import { Retreat } from './Retreat';
import { fetchRoomToken, hostPost, livePost } from './token';

/** 每個階段：還沒到時寫什麼、正在這個階段時寫什麼、旁邊那一句 */
const WORDS: Record<Phase, { name: string; on: string; note: string }> = {
  setup: { name: '設定', on: '設定', note: '還沒開始，來賓還不能報到' },
  rehearsal: { name: '彩排', on: '彩排中', note: '怎麼試都不會留下正式紀錄' },
  live: { name: '正式開始', on: '正式進行中', note: '來賓可以報到' },
  ended: { name: '結束', on: '已結束', note: '不能再抽獎與出題' },
};

/** 檢查清單：好了寫什麼、還沒好寫什麼、去哪裡處理（screen 就在控台這裡開） */
const CHECKS: Record<StartKey, { ok: (f: ReadyFacts) => string; todo: (f: ReadyFacts) => string; tab: AdminTab }> = {
  roster: { ok: (f) => `名單 ${f.roster} 人`, todo: () => '名單是空的，要先放進名單才能開始', tab: 'roster' },
  seats: { ok: () => '座位', todo: (f) => `${f.unseated} 人還沒有座位`, tab: 'roster' },
  checkin: { ok: (f) => (f.stations > 0 ? `報到站 ${f.stations} 個` : '手機自助報到'), todo: () => '還沒有報到站，也沒有開放自助報到', tab: 'live' },
  program: { ok: (f) => [f.prizes > 0 && `獎項 ${f.prizes} 個`, f.questions > 0 && `題目 ${f.questions} 題`].filter(Boolean).join('、'), todo: () => '還沒有獎項或題目', tab: 'prizes' },
  screen: { ok: () => '大螢幕連上了', todo: () => '大螢幕還沒連上', tab: 'live' },
  rehearsal: { ok: () => '彩排過了', todo: () => '還沒彩排過', tab: 'rehearsal' },
};

/** 缺的東西裡，可以在控台中間處理的 */
export type EditKey = Exclude<StartKey, 'screen' | 'rehearsal'>;
/** 缺的東西在控台的哪一塊 */
const GO: Record<EditKey, DeskPart> = { roster: 'roster', seats: 'roster', checkin: 'checkin', program: 'draw' };
const canEdit = (k: StartKey): k is EditKey => k !== 'screen' && k !== 'rehearsal';

/** 開著不動也要更新：在別的視窗放進名單、定時的時間到了、別處先開始了 */
const EVERY_MS = 20_000;

/** 換過去之後要說的話：換場會重新載入，先放著 */
const NOTE = 'fafa.switch-note';
const leaveNote = (text: string) => { try { if (text) sessionStorage.setItem(NOTE, text); } catch { /* 存不了就不說 */ } };
const takeNote = (): string => { try { const v = sessionStorage.getItem(NOTE) ?? ''; sessionStorage.removeItem(NOTE); return v; } catch { return ''; } };

const WATCH_ONLY = '你可以看，不能切換階段。要操作，請擁有者到後台「成員」頁打開「控制現場」。';

const consoleUrl = (id: string) => `/live/console/${id}`;
export const adminUrl = (id: string, tab: AdminTab) => `/app/${adminHash({ id, tab })}`;

/**
 * 控台最上面的階段列：設定 → 彩排 → 正式開始 → 結束（AC-ONE-02～04），以及回後台（AC-CON-25、26）。
 * 還不知道是哪一階段時先不標；抽獎轉動中、問答作答中要離開先問一次；離線中、沒有網路時留在控台。
 */
export function PhaseBar({ readOnly, onChanged, gear, watchOnly, phase, here, real, online, offline, busy, canStart, screens, openStage, ownStages, prepareLeave, onStarted, editHere, onFacts }: {
  /** 過了使用期限：不能重新打開 */ readOnly: boolean; /** 按了結束或重新打開 */ onChanged: () => Promise<void>;
  /** 「設備」那一塊：正式進行中，清掉的紀錄放在這裡，不佔控場的高度 */ gear: HTMLElement | null;
  /** 這個人不能控制現場：階段只能看 */ watchOnly: boolean;
  /** 有給就是可以在這一頁處理：不用另外開後台 */ editHere?: ((key: EditKey) => void) | undefined;
  /** 準備進度讀到了 */ onFacts?: ((f: ReadyFacts) => void) | undefined;
  /** null 是還不知道 */ phase: Phase | null;
  /** 這個控台開著的那一場 */ here: string;
  /** 正式的那一場：彩排時是原本的活動，其他時候就是這一場 */ real: string;
  online: boolean; /** 切到離線了：結果只存在這台，回到線上之前不能走 */ offline: boolean; /** 現在離開會怎樣；null 是可以直接走 */ busy: string | null;
  /** 這台能不能按正式開始：別台是主控時不行 */ canStart: boolean;
  /** 連著幾台大螢幕；null 是不知道 */ screens: number | null; openStage: () => void;
  /** 其中這台打開的有幾個：從彩排開始時，只有這些能一起換過去 */ ownStages: () => number;
  /** 換到另一場（設定、彩排、正式）：先拿好舞台的憑證（失敗就丟錯誤，什麼都還沒換），回傳「把舞台換過去」 */ prepareLeave: (to: string) => Promise<() => void>;
  /** 在這一場按了正式開始 */ onStarted: () => Promise<void>;
}) {
  const [ask, setAsk] = useState<string | (() => void) | null>(null);
  /** 現在不能直接走的原因。每次畫都重算：問到一半斷網，「還是離開」要跟著收掉 */
  const why = offline ? 'offline' : !online ? 'net' : busy ? 'busy' : null;
  const stay = useRef<HTMLButtonElement>(null);
  // 轉完了、連回來了：不用再問
  useEffect(() => { if (!why) setAsk(null); }, [why]);
  useEffect(() => { if (ask) stay.current?.focus(); }, [ask]);
  const go = (href: string, name: string, testid: string) => (
    <a href={href} data-testid={testid} onClick={(e) => {
      // 另開分頁不會離開控台，不用問
      if (e.metaKey || e.ctrlKey || e.shiftKey) return;
      if (why) { e.preventDefault(); setStarting(false); setAsk(href); }
    }}>{name}</a>
  );

  const before = phase === 'setup' || phase === 'rehearsal';
  const [starting, setStarting] = useState(false);
  const [facts, setFacts] = useState<ReadyFacts | null>(null);
  const [error, setError] = useState('');
  /** 準備進度讀不到；和「按了沒成功」分開，重讀成功時不會把沒成功的原因洗掉 */
  const [unread, setUnread] = useState('');
  const [sending, setSending] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const tell = useRef(onFacts);
  tell.current = onFacts;
  const load = useCallback(async () => {
    try {
      const next = await hostPost<ReadyFacts>(`/events/${real}/ready`, null, 'GET');
      if (alive.current) { setFacts(next); setUnread(''); tell.current?.(next); }
    } catch (e) { if (alive.current) setUnread((e as Error).message); }
  }, [real]);
  // 還沒正式開始：讀一次準備進度；去別的分頁處理完回來再讀
  useEffect(() => {
    if (!before || !online) return;
    setFacts(null);
    void load();
    const back = () => { if (document.visibilityState === 'visible') void load(); };
    document.addEventListener('visibilitychange', back);
    const timer = setInterval(back, EVERY_MS);
    // 在中間存好了（名單、報到站⋯）：進度馬上跟著變
    const saved = () => void load();
    window.addEventListener(SAVED, saved);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', back); window.removeEventListener(SAVED, saved); };
  }, [before, online, load]);
  // 正式開始了（這台按的、別台按的、時間到自動開始的）：檢查清單收起來
  useEffect(() => { if (!before) setStarting(false); }, [before]);
  const no = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { if (starting) { no.current?.focus({ preventScroll: true }); box.current?.scrollIntoView({ block: 'nearest' }); } }, [starting]);

  async function start() {
    setSending(true);
    setError('');
    try {
      // 先把會失敗的都做完，最後才開始：舞台的憑證、正式那一場的主控（別台拿著、已經結束，都停在這裡）
      const moveStage = phase === 'rehearsal' ? await prepareLeave(real) : null;
      try { await livePost(real, 'control/take', {}, fetchRoomToken(real, 'console')); }
      catch (e) { throw (e as { code?: string }).code === 'control_held' ? new Error('正式的那一場由另一台控台主控，請在那一台按正式開始。') : e; }
      try { await hostPost(`/events/${real}/open-checkin`, {}); }
      // 已經開始了（別台先按、時間剛好到）：結果一樣，照樣往下走
      catch (e) { if ((e as { code?: string }).code !== 'already_open') throw e; }
      if (moveStage) {
        moveStage();
        location.href = consoleUrl(real);
        return;
      }
      await onStarted();
      if (alive.current) setStarting(false);
    } catch (e) {
      if (!alive.current) return;
      setError((e as Error).message);
      void load();
    } finally { if (alive.current) setSending(false); }
  }

  /** 設定、彩排之間換：正在換去哪裡；換不成的原因 */
  const [moving, setMoving] = useState(false);
  const [stuck, setStuck] = useState(takeNote);
  /** 正式進行中要退回去哪裡（AC-ONE-10） */
  const [back, setBack] = useState<'setup' | 'rehearsal' | null>(null);
  /** 正在確認結束或重新打開（AC-ONE-15） */
  const [closing, setClosing] = useState<'end' | 'reopen' | null>(null);
  useEffect(() => { if (phase !== 'live') setBack(null); setClosing(null); }, [phase]);
  const askClose = (kind: 'end' | 'reopen') => { if (watchOnly) { setStuck(WATCH_ONLY); return; } if (kind === 'end' && !okToLeave()) return; setAsk(null); setStuck(''); setBack(null); setClosing((v) => (v ? null : kind)); };
  /** 這一場的紀錄整份換掉了：這台存的上一輪不能留，整頁重新打開 */
  const reopen = async (note: string, next: 'setup' | 'rehearsal' | 'live') => {
    await clearLocal(real).catch(() => undefined);
    leaveAnyway();
    try {
      if (next === 'rehearsal') {
        const r = await hostPost<{ rehearsal: string }>(`/events/${real}/rehearsal`, { allHere: true });
        await into(r.rehearsal, true, note);
      } else await into(real, false, note);
    } catch {
      // 已經退回了：舞台沒接上、彩排沒開成，都要離開舊的畫面
      leaveAnyway();
      leaveNote(next === 'rehearsal' ? '已經退回，但彩排沒有開成。請再按一次「彩排」。' : note);
      location.href = consoleUrl(real);
    }
  };
  /** 沒有連線：什麼都換不了（轉動中、作答中已經先問過，可以繼續） */
  const cut = why === 'offline' || why === 'net';
  /** 重新彩排的確認；old 是舊版開的那一輪，後來改的設定帶不過去 */
  const [redo, setRedo] = useState<'ask' | 'old' | null>(null);
  const keep = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (redo) keep.current?.focus(); }, [redo]);
  useEffect(() => { if (!before) setRedo(null); }, [before]);
  /** 現在能不能走；等伺服器的時候會變，真的要走之前再看一次 */
  const away = useRef(why);
  away.current = why;
  /** 已經問過、他說可以丟掉的 */
  const agreed = useRef('');
  const switching = async (work: () => Promise<void>) => {
    agreed.current = unsavedNow();
    setMoving(true); setStuck('');
    try { await work(); } catch (e) { if (alive.current) { setStuck((e as Error).message); setMoving(false); } }
  };
  /** 換過去：這台打開的舞台視窗一起換。彩排一進去就能試抽，所以沒有人主控時順便接手；別台在主控就只是看 */
  const into = async (to: string, take: boolean, note = '', /** 過去之後直接打開哪一塊 */ go: DeskPart | '' = '') => {
    const moveStage = await prepareLeave(to);
    if (take) {
      try { await livePost(to, 'control/take', {}, fetchRoomToken(to, 'console')); }
      catch (e) { if ((e as { code?: string }).code !== 'control_held') throw e; }
    }
    if (away.current === 'offline' || away.current === 'net') throw new Error('剛才斷線了，還沒換過去。連上之後再按一次。');
    if (unsavedNow() !== agreed.current && !okToLeave()) { setMoving(false); return; }
    moveStage();
    leaveAnyway();
    leaveNote(note);
    location.href = `${consoleUrl(to)}${go && `#go=${go}`}`;
  };
  const toRehearsal = () => void switching(async () => {
    const r = await hostPost<{ rehearsal: string; stale?: boolean; skipped?: boolean }>(`/events/${real}/rehearsal`, { allHere: true });
    if (r.stale) { oldRun.current = r.rehearsal; setRedo('old'); setMoving(false); return; }
    await into(r.rehearsal, true, r.skipped ? '彩排還有沒收完的抽獎、問答，或正在離線，這次沒有帶入新的設定。收完再按一次「設定」「彩排」就會帶入。' : '');
  });
  const oldRun = useRef<string | null>(null);
  const again = (allHere: boolean) => okToLeave() && void switching(async () => {
    const was = oldRun.current ?? here;
    const r = await hostPost<{ rehearsal: string }>(`/events/${real}/rehearsal/restart`, { expect: was, allHere });
    await clearLocal(was).catch(() => undefined);
    // 舊的那一輪已經清掉了：舞台或主控沒弄好也要過去，不能留在這裡
    try { await into(r.rehearsal, true); }
    catch { leaveAnyway(); leaveNote('新的一輪開好了，但大螢幕或主控還沒接上。請按「由這台主控」，再重新開啟舞台視窗。'); location.href = consoleUrl(r.rehearsal); }
  });
  /** 轉動中、作答中先問一次；離線、沒有網路不能換 */
  const press = (act: () => void, look = false) => { if (watchOnly && !look) { setStuck(WATCH_ONLY); return; } setStarting(false); setRedo(null); setStuck(''); if (why) setAsk(() => act); else act(); };
  const hop = (name: string, testid: string, act: () => void, /** 只是去看，不改現場 */ look = false) => <button type="button" disabled={moving || sending} onClick={() => { if ((watchOnly && !look) || okToLeave()) press(act, look); }} data-testid={testid}>{name}</button>;

  /** 彩排時連著、但不是這台打開的大螢幕：換不過去，要在那台重新開 */
  const stray = phase === 'rehearsal' && screens !== null ? Math.max(0, screens - ownStages()) : 0;
  /** 在彩排的時候，正式的那一場已經在別處開始了 */
  const already = phase === 'rehearsal' && (facts?.status === 'checkin_open' || facts?.status === 'live');
  const checks = facts ? startChecks(facts, stray ? 0 : screens) : [];
  const blocked = checks.some((c) => c.state === 'block');
  const missing = checks.filter((c) => c.state !== 'ok').length;
  const at = phase ? PHASES.indexOf(phase) : -1;
  const step = (p: Phase) => {
    if (p === phase) return WORDS[p].on;
    if (before && p === 'setup') return hop(WORDS[p].name, 'phase-to-setup', () => void switching(() => into(real, false)), true);
    if (before && p === 'rehearsal') return hop(WORDS[p].name, 'phase-to-rehearsal', toRehearsal);
    if (before && p === 'live') return <button type="button" aria-expanded={starting} disabled={sending || moving} onClick={() => { if (watchOnly) { setStuck(WATCH_ONLY); return; } setAsk(null); setRedo(null); setStuck(''); setError(''); setStarting((v) => !v); void load(); }} data-testid="phase-start">{WORDS[p].name}</button>;
    if (phase === 'live' && (p === 'setup' || p === 'rehearsal')) return <button type="button" aria-expanded={back === p} onClick={() => { if (watchOnly) { setStuck(WATCH_ONLY); return; } if (!okToLeave()) return; setAsk(null); setStuck(''); setClosing(null); setBack((v) => (v === p ? null : p)); }} data-testid={`phase-back-${p}`}>{WORDS[p].name}</button>;
    if (phase === 'live' && p === 'ended') return <button type="button" aria-expanded={closing === 'end'} onClick={() => askClose('end')} data-testid="phase-end">{WORDS[p].name}</button>;
    return WORDS[p].name;
  };
  return (
    <>
      <div className="con-place" data-k={phase ?? undefined} data-testid="console-place">
        <ol aria-label="活動的階段">
          {PHASES.map((p, i) => <li key={p} data-testid={`phase-${p}`} data-state={i === at ? 'on' : i < at ? 'past' : 'next'} aria-current={i === at ? 'step' : undefined}>{step(p)}</li>)}
        </ol>
        <span className="con-place-note" data-testid="phase-note">{moving ? '正在換過去…' : phase ? WORDS[phase].note : ''}{phase === 'rehearsal' && !moving && real !== here && <button type="button" aria-expanded={redo !== null} onClick={() => press(() => setRedo((v) => (v ? null : 'ask')))} data-testid="rehearse-again">重新彩排</button>}{phase === 'ended' && !readOnly && <button type="button" aria-expanded={closing === 'reopen'} onClick={() => askClose('reopen')} data-testid="phase-reopen">重新打開</button>}</span>
        {go(twoPages() ? adminUrl(real, 'home') : '/app/', twoPages() ? '回後台' : '活動列表', 'console-back')}
      </div>
      {before && facts && startMissed(facts.status, facts.opensAt, facts.roster, Date.now()) && (
        <div className="warn row con-alert" role="status" data-testid="start-missed"><span>設定的開始時間到了，但名單是空的，所以還沒開始。放進名單後會自動開始。</span>{editHere ? <button type="button" onClick={() => editHere('roster')}>放進名單</button> : <a className="btn" href={adminUrl(real, 'roster')} target="_blank" rel="noopener">放進名單</a>}</div>
      )}
      {starting && before && (
        <div className="card stack start-ask" role="alertdialog" aria-label="正式開始前的檢查" ref={box} data-testid="start-ask">
          <div>
            <h2>{already ? '正式的那一場已經開始了' : '要正式開始嗎？'}</h2>
            <p>{already ? '按下面的按鈕，這台換到正式的控台。' : <>開始後報到站和來賓手機馬上可以報到，之後要退回，會清掉正式紀錄。{phase === 'rehearsal' && '彩排的報到和得獎不會帶過去。'}</>}</p>
          </div>
          {!facts && !unread && <p className="muted" role="status">檢查中…</p>}
          {facts && !already && (
            <ul className="start-checks">
              {checks.map((c) => (
                <li key={c.key} data-state={c.state} data-testid={`start-${c.key}`}>
                  <span><b aria-hidden="true">{c.state === 'ok' ? '✓' : '!'}</b><span className="sr-only">{c.state === 'ok' ? '好了：' : '還沒好：'}</span>{c.state === 'ok' ? CHECKS[c.key].ok(facts) : c.key === 'screen' && stray ? `${stray} 個大螢幕不是從這裡打開的，開始後請在那台重新開啟舞台` : CHECKS[c.key].todo(facts)}</span>
                  {c.state !== 'ok' && (c.key === 'screen' ? <button type="button" onClick={openStage}>開啟舞台視窗</button>
                    : canEdit(c.key) && editHere ? <button type="button" onClick={() => { const k = c.key as EditKey; setStarting(false); editHere(k); }}>去處理</button>
                    : twoPages() ? <a className="btn" href={adminUrl(real, CHECKS[c.key].tab)} target="_blank" rel="noopener">去處理</a>
                      : c.key === 'rehearsal' ? <button type="button" onClick={() => press(toRehearsal)}>去彩排</button>
                        // 彩排改的是副本：回到「設定」，直接打開要補的那一塊
                        : phase === 'rehearsal' && <button type="button" onClick={() => press(() => void switching(() => into(real, false, '', GO[c.key as EditKey])), true)}>去處理</button>)}
                </li>
              ))}
            </ul>
          )}
          {!canStart && <p className="error" role="status">另一台控台正在主控，請在那一台按正式開始。</p>}
          {!online && <p className="error" role="status">現在沒有連線，連上之後才能正式開始。</p>}
          {online && offline && <p className="error" role="status">現在是離線進行，先按「回到線上」。</p>}
          {busy && <p className="error" role="status">{phase === 'rehearsal' ? '彩排的抽獎、問答或遊戲還在進行，先收完這一輪。' : '這一輪還在進行，先收完。'}</p>}
          {(error || (!facts && unread)) && <p className="error" role="alert">{error || unread}</p>}
          <div className="row">
            <button type="button" className="primary" disabled={sending || !facts || (blocked && !already) || !canStart || !online || offline || !!busy} onClick={() => void start()} data-testid="start-go">{sending ? '開始中…' : already ? '換到正式' : missing > 0 && !blocked ? '照樣正式開始' : '正式開始'}</button>
            <button type="button" ref={no} disabled={sending} onClick={() => setStarting(false)}>先不要</button>
            {unread && !facts && <button type="button" onClick={() => void load()}>再試一次</button>}
          </div>
        </div>
      )}
      {stuck && <p className="error con-alert" role="alert" data-testid="phase-stuck">{stuck}</p>}
      {back && phase === 'live' && (
        <Retreat key={back} event={real} to={back} close={() => setBack(null)} done={() => reopen('已經退回，來賓現在不能報到。', back)}
          stop={offline ? '現在是離線進行，先按「回到線上」，再退回。' : !online ? '現在沒有連線，連上之後才能退回。' : busy ? '抽獎、問答或遊戲還在進行，先收完這一輪再退回。' : !canStart ? '另一台控台正在主控，請在那一台退回。' : null} />
      )}
      {closing && (phase === 'live' || phase === 'ended') && (
        <EndAsk key={closing} event={real} kind={closing} close={() => setClosing(null)} done={onChanged}
          stop={offline ? '現在是離線進行，先按「回到線上」，再結束。' : !online ? '現在沒有連線，連上之後才能按。' : closing === 'end' && busy ? '抽獎、問答或遊戲還在進行，先收完這一輪再結束。' : closing === 'end' && !canStart ? '另一台控台正在主控，請在那一台操作。' : null} />
      )}
      {phase && phase !== 'rehearsal' && !watchOnly && (() => {
        const card = <Cleared key={phase} event={real} online={online} restored={() => reopen('已經復原，回到正式進行中。', 'live')}
          blocked={offline ? '現在是離線進行，先按「回到線上」。' : busy ? '抽獎、問答或遊戲還在進行，先收完這一輪。' : !canStart ? '另一台控台正在主控，請在那一台復原。' : null} />;
        return phase === 'setup' ? card : gear && createPortal(card, gear);
      })()}
      {redo && before && (
        <div className="card stack start-ask" role="alertdialog" aria-label="重新彩排" data-testid="again-ask">
          <div>
            <h2>{redo === 'old' ? '這一輪彩排帶不進新的設定' : '要重新彩排嗎？'}</h2>
            <p>{redo === 'old' ? '它是更新之前開的。重新彩排才會用現在的名單和獎項。' : '用現在的設定重新來過。'}這一輪試的報到、得獎都會清掉，正式紀錄不受影響。</p>
          </div>
          <div className="row">
            <button type="button" className="primary" disabled={moving || cut} onClick={() => again(true)} data-testid="again-here">全部當作已報到，直接試抽</button>
            <button type="button" disabled={moving || cut} onClick={() => again(false)} data-testid="again-empty">從報到開始彩排</button>
            {redo === 'old' && <button type="button" disabled={moving || cut} onClick={() => { if (okToLeave()) void switching(() => into(oldRun.current!, true)); }} data-testid="again-keep">照舊進去</button>}
            <button type="button" ref={keep} disabled={moving} onClick={() => setRedo(null)}>先不要</button>
          </div>
        </div>
      )}
      {ask && why && (
        <div className="warn row con-alert" role="alertdialog" aria-label="確認離開控台" data-testid="console-back-ask">
          <span>{why === 'offline' ? '現在是離線，結果只存在這台電腦。先按「回到線上」，再離開。' : why === 'net' ? '現在沒有網路，換不過去。連上之後再試。' : busy}</span>
          <button type="button" ref={stay} className="primary" onClick={() => setAsk(null)}>留在控台</button>
          {why === 'busy' && (typeof ask === 'string' ? <a className="btn" href={ask}>還是離開</a> : <button type="button" onClick={() => { setAsk(null); ask(); }}>還是離開</button>)}
        </div>
      )}
    </>
  );
}
