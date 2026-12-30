import { useEffect, useState } from 'react';
import { choiceText, HAND_ART, HANDS, PARTY_DEFAULTS, PARTY_NAMES, survives } from '@fafa/core/party';
import { answeredShare } from '@fafa/core/quiz-look';
import { tableText } from '@fafa/core/seats';
import type { PartyView } from '@fafa/protocol';
import { Qr } from './QrCode';
import { QuizName } from './StageQuiz';
import { showsQr, type WelcomeQr } from './StageWelcome';

/** 剪刀、石頭、布的圖（core 的 HAND_ART；手機頁畫的是同一組） */
export function Hand({ i }: { i: number }) {
  const art = HAND_ART[i]!;
  return <svg viewBox="0 0 100 100" className="hand" aria-hidden="true"><path d={art.bars} className="hand-bar" /><path d={art.palm} /><path d={art.cuts} className="hand-cut" /></svg>;
}

/** 抖抖樂的圖：左右晃的手機 */
export function ShakeArt() {
  return <svg viewBox="0 0 100 100" className="hand" aria-hidden="true"><rect x="34" y="16" width="32" height="68" rx="7" transform="rotate(12 50 50)" /><path className="hand-bar" d="M20 34Q12 50 20 66M80 34Q88 50 80 66" style={{ strokeWidth: 6 }} /></svg>;
}

/** 賓果的圖：九宮格連一條線 */
export function BingoArt() {
  return <svg viewBox="0 0 100 100" className="hand" aria-hidden="true">{[0, 1, 2].flatMap((r) => [0, 1, 2].map((c) => <rect key={`${r}${c}`} x={14 + c * 25} y={14 + r * 25} width="21" height="21" rx="4" opacity={r === c ? 1 : 0.35} />))}<path className="hand-bar" d="M16 16L84 84" style={{ strokeWidth: 6 }} /></svg>;
}

/** 前奏搶答的圖：音符 */
export function SongArt() {
  return <svg viewBox="0 0 100 100" className="hand" aria-hidden="true"><path d="M38 24L78 14V66A12 10 0 1 1 68 56V34L48 39V76A12 10 0 1 1 38 66Z" /></svg>;
}

const WAVE = [5, 8, 4, 10, 7, 9, 3, 8, 10, 6, 9, 5, 7, 10, 4, 8, 6];
/** 前奏搶答：放歌、有人搶到、公布歌名（AC-GAM-08） */
function SongStage({ view, left }: { view: PartyView; left: number }) {
  const s = view.song ?? { total: 0, buzz: false }, who = s.who, shown = view.phase === 'reveal';
  const text = shown ? (who ? '答對了！' : '答案是這首歌') : view.phase === 'open' ? '聽前奏，猜歌名！' : who ? '搶到了！請說歌名' : view.phase === 'closing' ? '看看誰最快' : '猜得出來嗎？';
  const big = shown ? s.title ?? '' : who?.n;
  return (
    <div className="stage-panel quiz question party" data-testid="stage-party" data-kind="song" data-phase={view.phase}>
      <div className="quiz-qrow">
        <div className="stage-card quiz-q">
          <div className="card-stub" data-backdrop="--stub-bg"><span className="quiz-step">第 <em>{view.no}</em> 首</span></div>
          <div className="card-body"><p className="quiz-text" data-testid="stage-party-text" data-size="s">{text}</p></div>
        </div>
        <div className="quiz-clock">{view.phase === 'open' ? <span className="quiz-timer" data-testid="stage-party-left">{left}</span> : <span className="party-sys"><SongArt /></span>}</div>
      </div>
      <div className="song-body">
        {big !== undefined
          ? <div className="song-big" key={big} data-testid={shown ? 'stage-song-title' : 'stage-song-who'}>{!shown && who?.t && <span className="song-table">{tableText(who.t)}</span>}<span className="song-name" data-len={[...big].length > 14 ? 'l' : [...big].length > 8 ? 'm' : undefined}>{big}</span></div>
          : <div className="song-wave" data-on={view.phase === 'open' ? '' : undefined} aria-hidden="true">{WAVE.map((h, i) => <span key={i} style={{ '--h': h / 10, '--d': `${(i * 137) % 700}ms` } as React.CSSProperties} />)}</div>}
      </div>
      <div className="stage-foot" data-tab="遊戲" data-big="">
        <p className="stage-sub">{shown ? (who ? <>{who.t && `${tableText(who.t)} `}<strong>{who.n}</strong> 得 1 分</> : `第 ${view.no} 首，共 ${s.total} 首`) : who ? `前奏開始 ${(who.ms / 1000).toFixed(2)} 秒就按了` : view.phase === 'closed' ? '等主持人公布歌名' : s.buzz ? '知道就按手機的「搶答」' : '知道就舉手'}</p>
      </div>
    </div>
  );
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 200);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

const howOf = (v: PartyView) => (v.kind === 'song' ? (v.song?.buzz ? '聽前奏，用手機搶答' : '聽前奏，舉手搶答') : v.kind === 'bingo' ? `連 ${v.lines ?? 1} 條線就賓果` : v.kind === 'shake' ? '搖手機，各桌比次數' : v.kind === 'number' ? '猜中號碼的人留下來' : v.tie ? '贏或平手的人留下來' : '贏系統的人留下來');
const shakeScore = (s: number, avg?: boolean) => (avg ? s.toFixed(1) : String(s));
/** 進行中最多放幾桌：再多字就太小，後排看不到 */
const RACE_ROWS = 8;
/** 抖抖樂進行中：各桌的長條，每秒更新，名次換了會自己換位置 */
function ShakeRace({ view, left }: { view: PartyView; left: number }) {
  const rows = (view.rows ?? []).slice(0, RACE_ROWS);
  const more = (view.rows?.length ?? 0) - rows.length;
  const top = Math.max(1, rows[0]?.[1] ?? 0);
  // 照桌名固定排進頁面，位置用名次算：換名次時是移動，不是換字
  const drawn = rows.map((r, i) => ({ r, i })).sort((a, b) => (a.r[0] < b.r[0] ? -1 : 1));
  return (
    <div className="stage-panel quiz question party" data-testid="stage-party" data-kind="shake" data-phase={view.phase}>
      <div className="quiz-qrow">
        <div className="stage-card quiz-q">
          <div className="card-stub" data-backdrop="--stub-bg"><span className="quiz-step">各桌<br />比賽</span></div>
          <div className="card-body"><p className="quiz-text" data-testid="stage-party-text" data-size="s">{view.phase === 'open' ? '用力搖手機！' : '時間到！'}</p></div>
        </div>
        <div className="quiz-clock">{view.phase === 'open' ? <span className="quiz-timer" data-testid="stage-party-left">{left}</span> : <span className="quiz-timer" data-done="">時間到</span>}</div>
      </div>
      <ol className="race" data-testid="stage-race" style={{ '--rows': Math.max(4, rows.length) } as React.CSSProperties}>
        {drawn.map(({ r: [t, s], i }) => (
          <li key={t} style={{ '--i': i, '--w': s / top } as React.CSSProperties}>
            <span className="race-name" data-long={[...t].length > 7 ? '' : undefined}>{t}</span><span className="race-track"><span className="race-bar" /></span><span className="race-score">{shakeScore(s, view.avg)}</span>
          </li>
        ))}
      </ol>
      <div className="stage-foot" data-tab="遊戲">
        <p className="stage-sub">{view.phase === 'open' ? '搖不動就一直點手機畫面' : '等主持人公布名次'}{view.avg && '・平均每人'}{more > 0 && `・另外 ${more} 桌也在比`}</p>
        {view.count !== undefined && <p className="stage-sub quiz-count" data-testid="stage-party-count"><strong>{view.count}</strong> 人在搖</p>}
      </div>
    </div>
  );
}

const LETTERS = [...'BINGO'];
/** 賓果開號：剛開的號碼最大，下面是 1～75，開過的亮起來 */
function BingoBoard({ view }: { view: PartyView }) {
  const called = view.called ?? [], last = called.at(-1), on = new Set(called), won = view.won ?? 0;
  return (
    <div className="stage-panel quiz question party" data-testid="stage-party" data-kind="bingo" data-phase={view.phase}>
      <div className="quiz-qrow">
        <div className="stage-card quiz-q">
          <div className="card-stub" data-backdrop="--stub-bg"><span className="quiz-step">第 <em>{view.no}</em> 個</span></div>
          <div className="card-body"><p className="quiz-text" data-testid="stage-party-text" data-size="s">{won > 0 ? `${won} 人賓果！` : '看手機有沒有這一號'}</p></div>
        </div>
        <div className="quiz-clock"><span key={last} className="party-sys" data-testid="stage-bingo-last">{last}</span></div>
      </div>
      <div className="bingo-board" data-testid="stage-bingo-board">
        {LETTERS.map((l, r) => [
          <span key={l} className="bingo-letter" aria-hidden="true">{l}</span>,
          ...Array.from({ length: 15 }, (_, c) => { const n = r * 15 + c + 1; return <span key={n} className="bingo-num" data-on={on.has(n) ? '' : undefined} data-new={n === last ? '' : undefined}>{n}</span>; }),
        ])}
      </div>
      <div className="stage-foot" data-tab="遊戲" data-big="">
        <p className="stage-sub" data-testid="stage-bingo-near">{view.near ? <>還有 <strong>{view.near}</strong> 人只差一個號碼</> : `連 ${view.lines ?? 1} 條線就賓果，手機會自動標記`}</p>
      </div>
    </div>
  );
}

/** 大標換行時從這裡斷，不會剩一個字在下一行 */
const Name = ({ kind }: { kind: PartyView['kind'] }) => <>{(PARTY_NAMES[kind] ?? '遊戲').replace(/(大會|抖抖樂|搶答)/, '|$1').split('|').map((t) => <span key={t} className="party-name">{t}</span>)}</>;

/**
 * 大螢幕的團康遊戲：全員猜拳大會、終極密碼（AC-GAM-02～04、10）。
 * 系統出的、各選項幾個人都要等控台公布才會送到舞台，這裡不可能先看到。
 */
export function StageParty({ view, skew, qr = null }: { view: PartyView; skew: number; /** 活動 QR：開場那一張要放 */ qr?: WelcomeQr | null }) {
  const now = useNow(view.phase === 'ready' || view.phase === 'open') + skew;
  const left = (until?: number) => (until ? Math.max(0, Math.ceil((until - now) / 1000)) : 0);
  const name = PARTY_NAMES[view.kind] ?? '遊戲';
  const rps = view.kind === 'rps';
  const panel = { 'data-testid': 'stage-party', 'data-kind': view.kind, 'data-phase': view.phase };

  if (view.phase === 'lobby' && qr && showsQr(qr)) {
    return (
      <div className="stage-panel quiz welcome quiz-join" {...panel} data-qr="on">
        <div className="stage-card" data-band="遊戲">
          <div className="card-stub welcome-qr" data-backdrop="--stub-bg" data-testid="party-qr" data-url={qr.url!}>
            <Qr text={qr.url!} label="一起玩的活動 QR" className="welcome-qr-code" />
            <p className="welcome-qr-text">手機掃這裡一起玩</p>
          </div>
          <div className="card-body"><p className="stage-title"><Name kind={view.kind} /></p><p className="stage-sub">{howOf(view)}</p></div>
        </div>
      </div>
    );
  }
  if (view.phase === 'lobby' || view.phase === 'ended') {
    return (
      <div className="stage-panel quiz standby" {...panel}>
        <div className="stage-card" data-band="遊戲">
          <div className="card-stub" data-backdrop="--stub-bg"><p className="stub-word">{view.phase === 'lobby' ? '準備開始' : '遊戲結束'}</p></div>
          <div className="card-body"><p className="stage-title"><Name kind={view.kind} /></p><p className="stage-sub">{view.phase === 'lobby' ? howOf(view) : '謝謝大家一起玩！'}</p></div>
        </div>
      </div>
    );
  }
  if (view.phase === 'ready' || (view.phase === 'open' && view.at !== undefined && now < view.at)) {
    return (
      <div className="stage-panel quiz" {...panel} data-phase="ready">
        <p className="stage-sub">{view.kind === 'shake' ? name : view.kind === 'song' ? `第 ${Math.min(view.no + 1, view.song?.total ?? 1)} 首` : `第 ${view.no} 輪`}{view.left !== null && `・還有 ${view.left} 人`}</p>
        <p className="quiz-countdown" data-testid="stage-party-ready">{left(view.at ?? view.readyUntil)}</p>
        <p className="stage-sub">{view.kind === 'song' ? (view.song?.buzz ? '準備好手機，仔細聽' : '仔細聽') : '準備好手機'}</p>
      </div>
    );
  }
  if (view.phase === 'final' && view.kind === 'shake') {
    const best = (view.rows ?? []).filter((r) => r[2] <= 3 && r[1] > 0), top = best.slice(0, 12);
    const cols = top.length > 6 ? 2 : 1;
    return (
      <div className="stage-panel quiz list" {...panel}>
        <p className="quiz-heading">{name}・名次{view.avg && '（平均每人）'}{best.length > top.length && `・另外 ${best.length - top.length} 桌同分`}</p>
        {top.length === 0 && <p className="stage-sub">這一場沒有人搖</p>}
        <ol className="quiz-podium" data-testid="stage-party-winners" data-cols={cols} style={{ '--rows': Math.ceil(top.length / cols) } as React.CSSProperties}>
          {top.map(([t, s, r]) => <li key={t} data-rank={r}><span className="quiz-rank">第 {r} 名</span><QuizName name={t} /><span className="quiz-score">{shakeScore(s, view.avg)} 下</span></li>)}
        </ol>
      </div>
    );
  }
  if (view.phase === 'final' && view.kind === 'song') {
    const all = view.rows ?? [], top = all.slice(0, 12), cols = top.length > 6 ? 2 : 1;
    return (
      <div className="stage-panel quiz list" {...panel}>
        <p className="quiz-heading">{name}・名次{all.length > top.length && `（共 ${all.length} 人）`}</p>
        <ol className="quiz-podium" data-testid="stage-party-winners" data-many="" data-cols={cols} style={{ '--rows': Math.ceil(top.length / cols) } as React.CSSProperties}>
          {top.map(([n, c, r], i) => <li key={i} data-rank={r}><span className="quiz-rank">第 {r} 名</span><QuizName name={n} /><span className="quiz-score">{c} 首</span></li>)}
        </ol>
      </div>
    );
  }
  if (view.phase === 'final') {
    const all = view.winners ?? [], winners = all.slice(0, 16), cols = winners.length > 6 ? 2 : 1;
    return (
      <div className="stage-panel quiz list" {...panel}>
        <p className="quiz-heading">{name}・贏家{all.length > winners.length && `（共 ${all.length} 人）`}</p>
        <ol className="quiz-podium" data-testid="stage-party-winners" data-many={winners.length > 3 ? '' : undefined} data-cols={cols} style={{ '--rows': Math.ceil(winners.length / cols) } as React.CSSProperties}>
          {winners.map((w, i) => <li key={i} data-rank="1"><span className="quiz-rank">{w.t ? tableText(w.t) : '恭喜'}</span><QuizName name={w.n} /></li>)}
        </ol>
      </div>
    );
  }
  if (view.kind === 'song') return <SongStage view={view} left={left(view.end)} />;
  if (view.kind === 'bingo') return <BingoBoard view={view} />;
  // 作答中、時間到、公布
  if (view.kind === 'shake') return <ShakeRace view={view} left={left(view.end)} />;
  const sys = view.phase === 'reveal' ? view.sys : undefined;
  const share = answeredShare(view.count, view.phones);
  const opts = { ...PARTY_DEFAULTS, tie: view.tie };
  return (
    <div className="stage-panel quiz question party" {...panel}>
      <div className="quiz-qrow">
        <div className="stage-card quiz-q">
          <div className="card-stub" data-backdrop="--stub-bg"><span className="quiz-step">第 <em>{view.no}</em> 輪</span></div>
          <div className="card-body">
            <p className="quiz-text" data-testid="stage-party-text" data-size="s">
              {sys !== undefined ? (rps ? `系統出${HANDS[sys]}！` : `號碼是 ${sys + 1}！`) : rps ? '剪刀、石頭、布！' : `1 到 ${view.n}，猜一個號碼`}
            </p>
          </div>
        </div>
        <div className="quiz-clock">
          {sys !== undefined ? <span className="party-sys" data-testid="stage-party-sys">{rps ? <Hand i={sys} /> : sys + 1}</span>
            : view.phase === 'open' ? <span className="quiz-timer" data-testid="stage-party-left">{left(view.end)}</span>
              : <span className="quiz-timer" data-done="">時間到</span>}
        </div>
      </div>
      <div className="party-grid" data-kind={view.kind} data-n={view.n}>
        {Array.from({ length: view.n }, (_, i) => (
          <div key={i} className="party-opt" data-state={sys === undefined ? undefined : survives(view.kind, i, sys, opts) ? 'right' : 'wrong'}>
            {rps ? <><Hand i={i} /><span className="party-word">{HANDS[i]}</span></> : <span className="party-num">{choiceText(view.kind, i)}</span>}
            {sys !== undefined && view.dist && <span className="party-dist">{view.dist[i] ?? 0} 人</span>}
          </div>
        ))}
      </div>
      <div className="stage-foot" data-tab="遊戲" data-big={sys === undefined ? undefined : ''}>
        {sys !== undefined
          ? <p className="stage-sub" data-testid="stage-party-result">{view.void ? '沒有人留下，這一輪不算，同一批人再來一次' : <>留下 <strong>{view.left}</strong> 人，其他人請坐下</>}</p>
          : <p className="stage-sub">{view.phase === 'open' ? '用手機選，時間到之前都能改' : '等主持人公布'}</p>}
        {share !== null && sys === undefined && (
          <span className="quiz-progress" role="progressbar" aria-label="作答進度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(share * 100)}><span style={{ width: `${share * 100}%` }} /></span>
        )}
        {view.count !== undefined && sys === undefined && <p className="stage-sub quiz-count" data-testid="stage-party-count">已選 <strong>{view.count}</strong> 人</p>}
      </div>
    </div>
  );
}
