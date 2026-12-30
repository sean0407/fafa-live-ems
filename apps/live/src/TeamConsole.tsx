import { useEffect, useState, type ReactNode } from 'react';
import { rankTotals, tableText, teamPrimaryAction, TEAM_ADJUST_STEP, TEAM_GAME_UNIT } from '@fafa/core';
import type { TeamPhase, TeamView } from '@fafa/protocol';
import { AirSlot } from './Desk';
import { OptionChip } from './QuizConsole';

export const TEAM_PHASE_LABELS: Record<TeamPhase, string> = {
  lobby: '大廳（還沒出題）', question: '顯示題目', answer: '公布答案', scores: '分數板', final: '總成績', ended: '已結束',
};

export type TeamSend = (body: { cmd: 'next' | 'end' } | { cmd: 'score'; correct: number[] } | { cmd: 'adjust'; team: number; delta: number }) => Promise<void>;

/**
 * 控台的舞台模式問答（AC-QUZ-08）：題目出在大螢幕，各桌舉牌作答；
 * 公布答案後勾選答對的隊伍按「計分」，隨時可以替某一隊加減分。正解只有控台先看得到。
 */
export function TeamPanel({ testid, view, ready, busy, send, note, head, foot }: { testid: string; view: TeamView; ready: boolean; busy: boolean; send: TeamSend; /** 放在主要按鈕下面的訊息 */ note?: ReactNode; /** 放在清單上面的標題 */ head?: ReactNode; /** 放在清單最下面 */ foot?: ReactNode }) {
  const [picked, setPicked] = useState<number[]>(view.correct ?? []);
  const [confirmEnd, setConfirmEnd] = useState(false);
  // 換題、或計分之後：勾選改成伺服器記下的那一份
  const key = `${view.idx}:${(view.correct ?? []).join(',')}`;
  useEffect(() => setPicked(view.correct ?? []), [key]);
  useEffect(() => setConfirmEnd(false), [view.step]);

  /** 不用手機的團康遊戲：題目出來就能點誰完成，沒有「公布答案」 */
  const direct = !!view.kind;
  const unit = view.kind ? TEAM_GAME_UNIT[view.kind] : '題';
  const label = (name: string) => (direct ? tableText(name) : name);
  const main = teamPrimaryAction(view, direct, unit);
  const marking = view.phase === 'answer' || view.phase === 'scores' || (direct && view.phase === 'question');
  const over = direct ? '結束這一場' : '結束問答';
  const canAdjust = view.phase !== 'lobby' && view.phase !== 'ended';
  const changed = view.phase === 'scores' && picked.slice().sort((a, b) => a - b).join(',') !== (view.correct ?? []).join(',');
  const ranks = new Map(rankTotals(view.teams, view.totals).map((t) => [t.i, t.r]));
  const q = view.q;
  const toggle = (i: number) => setPicked((p) => (p.includes(i) ? p.filter((x) => x !== i) : [...p, i]));

  return (
    <>
      <AirSlot tab={direct ? 'party' : 'quiz'} testid={testid} inner="team-now" phase={view.phase}>
        <div className="row next-head">
          <strong>{view.name}{direct ? '' : '・舞台模式'}{view.idx >= 0 ? `・第 ${view.idx + 1}／${view.total} ${unit}` : `・共 ${view.total} ${unit}`}</strong>
          <span className="tag" data-testid="team-phase">{direct && view.phase === 'question' ? '進行中' : TEAM_PHASE_LABELS[view.phase]}</span>
        </div>
        {changed ? (
          // 改了勾選還沒重新計分：先決定要不要重新計分，才能往下（不然修改會不見）
          <>
            <button className="primary next-btn" disabled={!ready} onClick={() => void send({ cmd: 'score', correct: picked })} data-testid="team-rescore">重新計分</button>
            <div className="row"><button disabled={busy} onClick={() => setPicked(view.correct ?? [])} data-testid="team-rescore-cancel">放棄修改</button></div>
          </>
        ) : (
          <>
            {main && main.cmd === 'score' && <button className="primary next-btn" disabled={!ready} onClick={() => void send({ cmd: 'score', correct: picked })} data-testid="team-main">計分</button>}
            {main && main.cmd === 'next' && <button className="primary next-btn" disabled={!ready} onClick={() => void send({ cmd: 'next' })} data-testid="team-main">{main.label}</button>}
            {view.phase !== 'ended' && view.phase !== 'final' && !confirmEnd && <div className="row"><button disabled={!ready} onClick={() => setConfirmEnd(true)}>{over}</button></div>}
          </>
        )}
        {confirmEnd && !changed && (
          <div className="warn stack">
            <span>現在結束「{view.name}」？還沒出的不會出。{view.totals.some((t) => t !== 0) ? '會先顯示總成績，再按一次「' + over + '」。' : ''}</span>
            <div className="row">
              <button className="danger" disabled={busy} onClick={() => void send({ cmd: 'end' })}>確定結束</button>
              <button disabled={busy} onClick={() => setConfirmEnd(false)}>先不要</button>
            </div>
          </div>
        )}
        {note}
      </AirSlot>
      <div className="side stack">
        {head}
        {q && (
          <div className="stack" style={{ gap: 8 }}>
            <p style={{ margin: 0, fontWeight: 700 }} data-testid="team-question">{q.text}</p>
            {!direct && <div className="quiz-opts">
              {/* 計分時只留正解：隊伍要緊接在下面，不用捲就勾得到（全部選項在左右的畫面上看得到） */}
              {q.options.map((o, i) => (!marking || view.answer === i) && (
                <div key={i} className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
                  <OptionChip i={i} text={o} />
                  {view.answer === i && <span className="tag" data-testid="team-answer">正解</span>}
                </div>
              ))}
            </div>}
            <span className="muted">{q.points === 'double' ? `${direct ? '完成' : '答對'} 20 分（雙倍）` : q.points === 'none' ? '不計分' : `${direct ? '完成' : '答對'} 10 分`}</span>
          </div>
        )}
        {marking && <p style={{ margin: 0 }}>勾選{direct ? '最先完成' : '答對'}的隊伍，再按「{view.phase === 'scores' ? '重新計分' : '計分'}」。</p>}
        {view.phase !== 'lobby' && view.phase !== 'ended' && (
          <ul className="team-list" data-testid="team-list">
            {view.teams.map((name, i) => (
              <li key={i} data-testid="team-row">
                {marking ? (
                  <label className="team-pick">
                    <input type="checkbox" checked={picked.includes(i)} disabled={busy} onChange={() => toggle(i)} aria-label={`${label(name)} ${direct ? '完成' : '答對'}`} />
                    <span className="team-name">{label(name)}</span>
                  </label>
                ) : <span className="team-name">{label(name)}</span>}
                <span className="team-total" data-testid="team-total">{ranks.get(i)}・{view.totals[i]} 分</span>
                {canAdjust && (
                  <span className="team-adjust">
                    <button type="button" disabled={!ready} onClick={() => void send({ cmd: 'adjust', team: i, delta: -TEAM_ADJUST_STEP })} aria-label={`${label(name)} 減 ${TEAM_ADJUST_STEP} 分`}>−{TEAM_ADJUST_STEP}</button>
                    <button type="button" disabled={!ready} onClick={() => void send({ cmd: 'adjust', team: i, delta: TEAM_ADJUST_STEP })} aria-label={`${label(name)} 加 ${TEAM_ADJUST_STEP} 分`}>+{TEAM_ADJUST_STEP}</button>
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
        {foot}
      </div>
    </>
  );
}
