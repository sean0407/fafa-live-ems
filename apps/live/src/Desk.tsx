import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useNextFocus } from './next-focus';
import type { DrawView, PartyView, PhotoWall, QuizView, Scene, StageIntro, TeamView } from '@fafa/protocol';

/** 能放進預覽的環節（音樂、設備沒有畫面） */
export type CueTab = 'draw' | 'quiz' | 'party' | 'intro' | 'checkin' | 'flow';
/** 流程要各環節準備的那一項。n 每次加一：同一項再按一次也要重新準備 */
export interface CueWant { n: number; tab: CueTab; ref: string }
export type AirOwner = 'draw' | 'quiz' | 'party';
/** 預覽要畫的東西：用和大螢幕同一套元件畫 */
export interface CueView { scene: Scene; intro?: StageIntro; image?: string; draw?: DrawView; quiz?: QuizView; team?: TeamView; party?: PartyView; wall?: PhotoWall }
/** must：這一輪非處理完不可（轉動中）；act：正在播的這一項還有動作要做 */
export type AirNeed = 'must' | 'act' | null;

/**
 * 控台的兩個畫面：中間上面是預覽（觀眾看不到），右邊是播出（大螢幕上的）。
 * 各環節的面板自己管狀態；準備中的那一塊畫到預覽，進行中的那一塊畫到播出區。
 */
export interface DeskState {
  /** 大螢幕現在放的那一項怎麼標：正式進行中是「播出中」，設定與彩排時是「大螢幕上」 */
  airWord: string;
  cue: HTMLElement | null; air: HTMLElement | null; root: { current: HTMLElement | null };
  cueTab: CueTab; owner: AirOwner | null;
  /** 播出中的這一項還有動作：畫面上唯一一顆實心大按鈕在右邊，左邊的「投放大螢幕」退成外框 */
  acting: boolean;
  scene: Scene | null;
  /** 現在能不能換大螢幕的畫面 */
  canPut: boolean;
  /** 抽獎正在轉動：這時候開問答，大螢幕也不會換過去 */
  spinning?: boolean;
  /** 按鈕全部變灰時的原因（例如網路斷了） */
  hold?: string | null;
  put: (scene: Scene, image?: string | null) => void;
  /** 會把大螢幕換成 scene 的動作：抽獎轉動中、問答作答中先問一次，按「繼續換」才做。key 認得是誰問的 */
  leave: (scene: Scene, go: () => void, key?: string, image?: string | null) => void;
  /** 問的那一項已經換掉了：不問了 */
  forget: (key: string) => void;
  /** 切到操作區的這個分頁 */
  open: (tab: CueTab) => void;
  render: (view: CueView | null) => ReactNode;
  /** 節目流程要預覽的那一項；沒照流程走時是 null */
  want: CueWant | null;
  need: (tab: AirOwner, need: AirNeed) => void;
  /** 大螢幕沒收到這個環節的結果：狀態燈要說出來 */
  lost: (tab: AirOwner, lost: boolean) => void;
}
const DESK: DeskState = { airWord: '大螢幕上', cue: null, air: null, root: { current: null }, cueTab: 'draw', owner: null, acting: false, scene: null, canPut: false, put: () => undefined, leave: (_scene, go) => go(), forget: () => undefined, open: () => undefined, want: null, render: () => null, need: () => undefined, lost: () => undefined };
export const AIR_NONE: Record<AirOwner, AirNeed> = { draw: null, quiz: null, party: null };
export const Desk = createContext<DeskState>(DESK);
/** 整塊鎖起來（只能看、離線中、還沒補傳）：畫到別處的部分脫離了原本的 fieldset，要自己帶著鎖 */
export const DeskLock = createContext(false);
export const useDesk = () => useContext(Desk);

/** 流程走到這個環節的某一項：在清單上選好它 */
export function useWant(tab: CueTab, pick: (ref: string) => void): void {
  const { want } = useDesk();
  const latest = useRef(pick);
  latest.current = pick;
  const n = want?.tab === tab ? want.n : null;
  // 每一次只選一次：網路閃斷又連上時還是同一次，不能蓋掉自己剛點的
  const did = useRef(0);
  // 要在畫面更新前選好：預覽不會先閃過別的項目
  useLayoutEffect(() => { if (n !== null && n !== did.current) { did.current = n; latest.current(want!.ref); } }, [n]);
}

/** 告訴控台：播出中的這一項還有沒有事要做 */
export function useAirNeed(tab: AirOwner, need: AirNeed): void {
  const tell = useDesk().need;
  useEffect(() => { tell(tab, need); }, [tell, tab, need]);
  useEffect(() => () => tell(tab, null), [tell, tab]);
}

/** 告訴控台：這個環節有東西沒送到大螢幕，等著重送 */
export function useAirLost(tab: AirOwner, lost: boolean): void {
  const tell = useDesk().lost;
  useEffect(() => { tell(tab, lost); }, [tell, tab, lost]);
  useEffect(() => () => tell(tab, false), [tell, tab]);
}

/** 按了播出之後多久才能再按。預覽會換成下一項：換好之後再重算一次，網路慢時第二下也不會把下一項播出去 */
const AGAIN_MS = 1200;
/** 照流程走時下一項常常是別的環節的預覽，所以全部共用：按了播出、預覽還沒換成下一項；鎖到什麼時候 */
let pressed = false;
let until = 0;

/** 預覽：這個環節選到的那一項，與「投放大螢幕」。why 有值就是還不能播出的原因。id 認得出是哪一項：名稱可能一樣。 */
export function CueSlot({ id, tab, testid, button, name, note, view, why, disabled = false, onPut, onKeys, children }: {
  id: string | null; tab: CueTab; testid: string; button: string; name: string | null; note?: ReactNode; view: CueView | null; why?: string | null; disabled?: boolean; onPut: () => void; onKeys?: (e: MouseEvent) => void; children?: ReactNode;
}) {
  const desk = useDesk();
  const locked = useContext(DeskLock);
  const [just, setJust] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const wait = () => { setJust(true); clearTimeout(timer.current); timer.current = setTimeout(() => setJust(false), until - Date.now()); };
  const lock = () => { until = Date.now() + AGAIN_MS; wait(); };
  useEffect(() => () => clearTimeout(timer.current), []);
  const showing = desk.cue !== null && desk.cueTab === tab;
  // 要在畫面更新前就鎖上：預覽換成下一項的那一格，按鈕不能是能按的
  useLayoutEffect(() => { if (!showing) return; if (pressed) { pressed = false; lock(); } else if (Date.now() < until) wait(); }, [id, showing]);
  const ownKeys = useNextFocus(desk.root, !just);
  // 問「要換掉嗎」的時候預覽換成別項了：不能把後來那一項播出去
  const key = `cue:${tab}`;
  const put = useRef(onPut);
  put.current = onPut;
  const { forget } = desk;
  useEffect(() => () => forget(key), [forget, key, id]);
  if (!desk.cue || desk.cueTab !== tab) return null;
  const stop = why || (desk.spinning && tab === 'quiz' ? '等抽獎揭曉再播出' : null);
  const go = () => {
    const run = () => { pressed = true; lock(); put.current(); };
    if (view) desk.leave(view.scene, run, key, view.intro?.id ?? view.image ?? null); else run();
  };
  return createPortal(
    <fieldset className="plain" disabled={locked} data-testid={testid} onClickCapture={onKeys ?? ownKeys}>
      <div className="next cue-body">
      <div className="cue-shot">{desk.render(view)}</div>
      <div className="cue-side">
        {name !== null && <strong className="cue-name" data-testid="cue-name">{name}</strong>}
        {note && <p className="cue-note">{note}</p>}
        {stop
          ? <button className={`${desk.acting ? '' : 'primary '}next-btn`} data-testid={button} disabled>{stop}</button>
          : <button className={`${desk.acting ? '' : 'primary '}next-btn`} data-testid={button} data-flow={desk.want !== null && desk.want.ref === id ? '' : undefined} disabled={disabled || just} onClick={go}>投放大螢幕</button>}
        {desk.hold && <p className="muted cue-note" role="status" data-testid="cue-hold">{desk.hold}</p>}
        {children}
      </div>
      </div>
    </fieldset>, desk.cue);
}

/** 右邊播出區裡「正在進行的這一項」的按鈕。不管操作區現在是哪個分頁都在。 */
export function AirSlot({ tab, testid, inner, phase, onKeys, children }: { tab: AirOwner; testid: string; inner?: string; phase?: string; onKeys?: (e: MouseEvent) => void; children: ReactNode }) {
  const desk = useDesk();
  const locked = useContext(DeskLock);
  if (!desk.air || desk.owner !== tab) return null;
  return createPortal(
    <fieldset className="plain" disabled={locked} data-testid={testid} onClickCapture={onKeys}>
      <div className="next" data-testid={inner} data-phase={phase}>{children}</div>
    </fieldset>, desk.air);
}

/** 清單裡標明哪一項在預覽、哪一項在大螢幕上 */
export function DeskTag({ air, cue }: { air: boolean; cue: boolean }) {
  const { airWord } = useDesk();
  return air ? <span className="desk-tag" data-k="air">{airWord}</span> : cue ? <span className="desk-tag" data-k="cue">預覽中</span> : null;
}
