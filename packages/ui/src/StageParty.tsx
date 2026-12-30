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

const howOf = (v: PartyView) => (v.kind === 'number' ? '猜中號碼的人留下來' : v.tie ? '贏或平手的人留下來' : '贏系統的人留下來');
/** 大標換行時從這裡斷，不會剩一個字在下一行 */
const Name = ({ kind }: { kind: PartyView['kind'] }) => <>{PARTY_NAMES[kind].replace('大會', '|大會').split('|').map((t) => <span key={t} className="party-name">{t}</span>)}</>;

/**
 * 大螢幕的團康遊戲：全員猜拳大會、終極密碼（AC-GAM-02～04、10）。
 * 系統出的、各選項幾個人都要等控台公布才會送到舞台，這裡不可能先看到。
 */
export function StageParty({ view, skew, qr = null }: { view: PartyView; skew: number; /** 活動 QR：開場那一張要放 */ qr?: WelcomeQr | null }) {
  const now = useNow(view.phase === 'ready' || view.phase === 'open') + skew;
  const left = (until?: number) => (until ? Math.max(0, Math.ceil((until - now) / 1000)) : 0);
  const name = PARTY_NAMES[view.kind];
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
        <p className="stage-sub">第 {view.no} 輪{view.left !== null && `・還有 ${view.left} 人`}</p>
        <p className="quiz-countdown" data-testid="stage-party-ready">{left(view.at ?? view.readyUntil)}</p>
        <p className="stage-sub">準備好手機</p>
      </div>
    );
  }
  if (view.phase === 'final') {
    const winners = view.winners ?? [];
    return (
      <div className="stage-panel quiz list" {...panel}>
        <p className="quiz-heading">{name}・贏家</p>
        <ol className="quiz-podium" data-testid="stage-party-winners">
          {winners.map((w, i) => <li key={i} data-rank="1"><span className="quiz-rank">{w.t ? tableText(w.t) : '恭喜'}</span><QuizName name={w.n} /></li>)}
        </ol>
      </div>
    );
  }
  // 作答中、時間到、公布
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
