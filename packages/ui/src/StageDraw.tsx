import { useEffect, useRef, useState } from 'react';
import type { DrawView, DrawWinner } from '@fafa/protocol';
import { titleSize } from '@fafa/core/color';
import { DEFAULT_WINNER_DISPLAY, maskName, winnerLine, type WinnerDisplay } from '@fafa/core/winner';
import { useReducedMotion } from './motion';
import { rollingName } from './reel';
import { columns, DEPT_UNDER, HERO_TWO_LINES_OVER, nameLines, nameUnits, nameWraps, PROVIDER_LONG_OVER, tightWrap, WIDE_OVER } from './stage-fit';

/** 一頁最多顯示幾位得獎者；超過就自動分頁輪播（AC-DRW-04）。 */
export const WINNERS_PER_PAGE = 50;
const PAGE_MS = 8_000;
/** 同時轉動的格子最多幾個。 */
const MAX_REELS = 10;
const SPIN_MS = 90;
const STOP_MS = 350;
/** 翻牌牆、彩球機：揭曉時一位接一位翻開／掉下來的間隔與每一位的動畫長度（只用 CSS，React 不每格重畫）。 */
const ENTER_GAP_MS = 70;
const ENTER_MS = 600;
/** 翻牌牆轉動時最多擺幾張牌、彩球機裡有幾顆球（只是動畫，和人數無關）。 */
const WALL_MAX = 50;
const BALLS = 18;

/** 每隔 ms 加一的計數器；active 是 false 時停著。 */
function useTick(active: boolean, ms: number): number {
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setN((x) => x + 1), ms);
    return () => clearInterval(t);
  }, [active, ms]);
  return n;
}

/**
 * 舞台的抽獎畫面。動畫每個獎項各自選（AC-DRW-08）：拉霸、翻牌牆、彩球機。
 * 轉動時跑的名字是伺服器另外給的一批（和結果無關）；得獎者要等揭曉的訊息到了才有。
 * 系統設定「減少動態效果」時不轉動，只顯示文字。
 * 加碼的獎項先出加碼公告（AC-DRW-06）；重抽標明「重抽」、作廢的得獎者劃掉（AC-DRW-05）；
 * 指定頒獎標明「指定頒獎」（AC-DRW-07）、問答的前幾名標明「問答頒獎」（AC-QUZ-09），都不播抽獎動畫。
 */
/** 翻牌牆一排幾張：牌是橫的，人多時排寬一點，50 張排成 10×5。 */
export const wallColumns = (n: number): number => (n <= 3 ? n : n <= 8 ? 4 : n <= 15 ? 5 : n <= 32 ? 8 : 10);

/** 揭曉中的抽獎 id（其他階段是 null）。 */
const revealedIdOf = (d: DrawView): string | null => (d.phase === 'revealed' ? d.id : null);

/** display：舞台上得獎者怎麼顯示（活動設定；遮名、部門、員工編號末三碼）。 */
export function StageDraw({ draw, display = DEFAULT_WINNER_DISPLAY, pool }: { draw: DrawView; display?: WinnerDisplay; /** 符合資格的人數改寫成這個（後台預覽還不知道幾個人時） */ pool?: string }) {
  const reduced = useReducedMotion();
  // 揭曉的訊息不帶動畫用的名字：留著轉動時那一批，讓還沒停的格子繼續轉
  const sample = useRef<string[]>([]);
  if (draw.phase === 'spinning' && draw.sample.length > 0) sample.current = draw.sample;
  // 只有「看著它從轉動變成揭曉」才一格一格停；重新連上時直接顯示結果
  const sawSpin = useRef<string | null>(null);
  if (draw.phase === 'spinning') sawSpin.current = draw.id;
  const winners: DrawWinner[] = draw.phase === 'revealed' ? draw.winners : [];
  // 問答頒獎和指定頒獎一樣不是抽獎：直接公布、不播動畫，只有標示不同
  const contest = draw.prize.kind === 'contest';
  const assigned = draw.prize.kind === 'assigned' || contest;
  const bonus = draw.prize.kind === 'bonus';
  const redraw = draw.redraw === true;
  // 指定頒獎不播動畫；系統設定「減少動態效果」時三種都不動
  const anim = assigned || reduced ? 'none' : draw.prize.animation;
  const watched = draw.phase === 'revealed' && anim !== 'none' && sawSpin.current === draw.id;
  // 拉霸：一格一格停（最多 10 格）；翻牌牆、彩球機：第一頁一位接一位翻開或掉下來（CSS 做，不每格重畫）
  const staged = watched && anim === 'slot' && winners.length <= MAX_REELS;
  const entering = watched && anim !== 'slot';
  // 翻開或掉完的是哪一輪：由 id 推出來，揭曉的第一個畫面就是「還沒翻開」，不會先閃一下全部的名字
  const revealedKey = revealedIdOf(draw);
  const [enteredFor, setEnteredFor] = useState<string | null>(null);
  const entered = !revealedKey || !entering || enteredFor === revealedKey;
  const enterCount = Math.min(winners.length, WINNERS_PER_PAGE);
  useEffect(() => {
    if (!revealedKey || !entering) return;
    const t = setTimeout(() => setEnteredFor(revealedKey), (enterCount - 1) * ENTER_GAP_MS + ENTER_MS);
    return () => clearTimeout(t);
  }, [revealedKey, entering, enterCount]);
  const [stopped, setStopped] = useState(0);
  const revealedId = draw.phase === 'revealed' ? draw.id : null;
  useEffect(() => {
    if (!revealedId) { setStopped(0); return; }
    if (!staged) { setStopped(winners.length); return; }
    setStopped(0);
    const t = setInterval(() => setStopped((n) => { if (n + 1 >= winners.length) clearInterval(t); return n + 1; }), STOP_MS);
    return () => clearInterval(t);
  }, [revealedId, staged, winners.length]);

  // 只有「一格一格停」的時候才看計數；指定頒獎、重新連上、減少動態效果都是第一個畫面就直接顯示全部
  const done = staged ? stopped : winners.length;
  const settling = draw.phase === 'revealed' && (done < winners.length || (entering && !entered));
  // 只有拉霸要每一跳換名字；翻牌牆、彩球機轉動時只靠 CSS
  const tick = useTick(anim === 'slot' && (draw.phase === 'spinning' || (settling && !entering)), SPIN_MS);
  const names = sample.current;
  // 選了遮名時轉動的名字也遮（離線時名字由同一台電腦的控台給，沒經過房間）
  const rolling = (i: number) => { const n = rollingName(names, tick, i); return n === null ? '？？？' : display.mask ? maskName(n) : n; };

  const pages = Math.max(1, Math.ceil(winners.length / WINNERS_PER_PAGE));
  const pageTick = useTick(draw.phase === 'revealed' && pages > 1 && !settling, PAGE_MS);
  const page = pageTick % pages;
  const shown = winners.slice(page * WINNERS_PER_PAGE, (page + 1) * WINNERS_PER_PAGE);

  const reels = Math.min(draw.count, MAX_REELS);
  const live = winners.filter((w) => !w.v).length;
  const label = contest ? '問答頒獎' : assigned ? '指定頒獎' : redraw ? (bonus ? '加碼・重抽' : '重抽') : bonus ? (draw.phase === 'ready' ? '加碼！' : '加碼') : null;
  const provider = (bonus || assigned) && draw.prize.provider ? draw.prize.provider : null;
  // 只抽一位：名字是主角（放到最大）；一頁超過 10 位：票根收成上面一行
  const single = draw.phase === 'spinning' ? reels === 1 && anim === 'slot' : draw.phase === 'revealed' && winners.length === 1;
  const wide = draw.phase === 'revealed' && (shown.length > WIDE_OVER || pages > 1);
  const prize = <p className="draw-prize" data-testid="draw-prize" data-size={titleSize(draw.prize.name)} style={prizeUnits(draw.prize.name)}>{draw.prize.name}</p>;
  const tag = label && <span className="draw-label" data-testid="draw-label">{label}</span>;
  const image = draw.prize.image && <img className="draw-image" src={draw.prize.image} alt="" />;
  const foot = draw.phase === 'ready' ? <p className="stage-sub" data-testid="draw-ready-text">{redraw ? '重抽補上' : '這一輪抽出'} <strong>{draw.count}</strong> 位・符合資格 <strong>{pool ?? draw.eligible}</strong> 人</p>
    : draw.phase === 'spinning' ? <p className="stage-sub">{redraw ? '重抽補上' : `${draw.round > 1 ? `第 ${draw.round} 輪・` : ''}這一輪抽出`} <strong>{draw.count}</strong> 位</p>
      : (
        <p className="stage-sub">
          {live === 0 ? (assigned ? '這次頒獎已作廢' : '這一輪的得獎者都已作廢')
            : assigned ? <>恭喜獲獎{provider ? <>・由 <strong className="stage-who">{provider}</strong> 頒發</> : null}</>
              : <>{redraw ? '重抽・' : draw.round > 1 ? `第 ${draw.round} 輪・` : ''}恭喜 <strong>{live}</strong> 位得獎者</>}
          {pages > 1 && <span data-testid="draw-page">（第 {page + 1}／{pages} 頁）</span>}
        </p>
      );
  const few = draw.phase === 'revealed' && shown.length <= 3;
  const heroStyle = (name: string) => (single || few ? ({ '--u': nameUnits(name) } as React.CSSProperties) : reelName(name, shown.length));
  return (
    <div className="stage-panel draw" data-testid="stage-draw" data-phase={draw.phase} data-kind={contest ? 'contest' : assigned ? 'assigned' : redraw ? 'redraw' : bonus ? 'bonus' : 'draw'} data-image={draw.prize.image ? 'true' : undefined}
      data-settled={draw.phase === 'revealed' && !settling} data-anim={anim} data-dense={shown.length > 20} data-single={single ? '' : undefined} data-wide={wide ? '' : undefined} data-foot={wide ? undefined : ''}>
      <div className="stage-card" data-band={draw.phase === 'revealed' ? (assigned ? '頒獎' : '號外') : '抽獎'}>
        {draw.phase === 'ready' ? (
          <>
            <div className="card-stub" data-backdrop="--stub-bg">
              {tag}
              <p className="stub-num" aria-hidden="true">{redraw ? '補上' : '抽出'} <strong>{draw.count}</strong> 位</p>
            </div>
            <div className="card-body">
              {image}
              <p className="stage-title draw-prize" data-testid="draw-prize" data-size={titleSize(draw.prize.name)}>{draw.prize.name}</p>
              {provider && <p className="stage-sub draw-provider" data-testid="draw-provider" data-long={[...provider].length > PROVIDER_LONG_OVER ? '' : undefined}>由 <strong>{provider}</strong> 提供</p>}
            </div>
          </>
        ) : (
          <>
            <div className="card-stub" data-backdrop="--stub-bg">
              {tag}{image}{prize}
              {wide && foot}
            </div>
            <div className="card-body">
              {draw.phase === 'spinning' && anim === 'cards' && (
                <ul className="flip-wall" data-cols={wallColumns(Math.min(draw.count, WALL_MAX))} data-testid="flip-wall" aria-hidden="true">
                  {Array.from({ length: Math.min(draw.count, WALL_MAX) }, (_, i) => <li key={i} style={{ '--i': i } as React.CSSProperties} />)}
                </ul>
              )}
              {draw.phase === 'spinning' && anim === 'balls' && (
                <div className="ball-drum" data-testid="ball-drum" aria-hidden="true">
                  {Array.from({ length: BALLS }, (_, i) => <span key={i} className="ball" style={{ '--i': i } as React.CSSProperties} />)}
                </div>
              )}
              {draw.phase === 'spinning' && anim === 'slot' && (
                <ul className="draw-grid" data-cols={columns(reels)} data-few={reels <= 3 ? '' : undefined} aria-hidden="true">
                  {Array.from({ length: reels }, (_, i) => <li key={i} className="reel spinning"><span>{rolling(i)}</span></li>)}
                </ul>
              )}
              {draw.phase === 'spinning' && anim === 'none' && <p className="stage-title" data-size="m">抽獎中⋯</p>}
              {draw.phase === 'revealed' && (
                <ul className="draw-grid" data-cols={columns(shown.length)} data-few={shown.length <= 3 ? '' : undefined} style={gridRows(shown.length)} data-testid="draw-winners" data-enter={entering && !entered ? anim : undefined}>
                  {shown.map((w, i) => {
                    if (i >= done) return <li key={`${page}-${i}`} className="reel spinning" aria-hidden="true"><span>{rolling(i)}</span></li>;
                    const line = winnerLine(w, display);
                    return (
                      <li key={`${page}-${i}`} className="reel" data-testid="draw-winner" data-voided={w.v ? 'true' : undefined} style={entering && !entered ? ({ '--i': i } as React.CSSProperties) : undefined}>
                        <span style={heroStyle(line.name)} data-long={single && nameUnits(line.name) > HERO_TWO_LINES_OVER ? '' : undefined}>{line.name}</span>
                        {w.v ? <small>已作廢</small>
                          : single ? line.sub && <small>{line.sub}</small>
                          : <ReelSub line={line} count={shown.length} />}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
            {/* 摸彩券揭曉一位時蓋的章（其他主題不顯示） */}
            {single && draw.phase === 'revealed' && live === 1 && <span className="draw-stamp" aria-hidden="true">得獎</span>}
          </>
        )}
      </div>
      {!wide && <div className="stage-foot" data-tab={assigned ? '頒獎' : '獎項'}>{foot}</div>}
    </div>
  );
}

/** 名單格子（4 位以上）：名字排成一、二、三行各要多寬；字級由樣式算（stage.css 的「名字」）。 */
export function reelName(name: string, count = 0): React.CSSProperties {
  const [one, two, three] = nameWraps(name);
  // 兩欄、五欄八列以上的格子只有兩行：英文長名字照字換行放不下時，排滿一行就換
  const cols = columns(count);
  const tight = count > 0 && nameLines(cols, Math.ceil(count / cols)) === 2 ? tightWrap(name, cols === 5 ? 11 : 13) : null;
  if (tight !== null) return { '--u1': one, '--u2': tight, '--u3': tight, wordBreak: 'break-all' } as React.CSSProperties;
  return { '--u1': one, '--u2': two, '--u3': three } as React.CSSProperties;
}
/** 名單有幾列、一格最多幾行 */
export function gridRows(n: number): React.CSSProperties {
  const cols = columns(n);
  const rows = Math.max(1, Math.ceil(n / cols));
  return { '--rows': rows, '--lines': nameLines(cols, rows) } as React.CSSProperties;
}
/** 獎項名稱的寬度：票根收成一行時，長的縮小、排兩行 */
export const prizeUnits = (name: string): React.CSSProperties => ({ '--pu': nameWraps(name)[0] } as React.CSSProperties);

/**
 * 一格得獎者名字後面的部門與末三碼（一頁多位時；只抽一位另外排）。count：這一頁幾位；超過 20 位不放部門。
 * 部門放不下幾個字時整個不顯示，不會只剩一個字。四欄（11 到 20 位）而且沒有末三碼時，名字旁邊放不下就放到名字下面。
 */
export function ReelSub({ line, count }: { line: ReturnType<typeof winnerLine>; count: number }) {
  const dept = count <= 20 ? line.dept : '';
  if (line.no) {
    return <>{dept && <div className="reel-dept">{'\u200b'}<small>{dept}</small></div>}<small className="reel-no" data-testid="winner-no">{line.no}</small></>;
  }
  if (!dept) return null;
  if (count <= 3) return <small>{dept}</small>;
  const [width] = nameWraps(dept);
  const style = { '--d': Math.min(6, width) } as React.CSSProperties;
  if (columns(count) === 4) return nameWraps(line.name)[0] > DEPT_UNDER ? null : <small className="reel-under" style={style}>{dept}</small>;
  return <div className="reel-dept" data-cut="" style={style}>{'\u200b'}<small>{dept}</small></div>;
}
