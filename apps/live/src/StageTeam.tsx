import { rankTotals, tableText, TEAM_GAME_UNIT } from '@fafa/core';
import { optionLook } from '@fafa/core/quiz-look';
import type { Theme } from '@fafa/core/color';
import type { TeamView } from '@fafa/protocol';
import { QuizName, QuizQuestion, QuizTitle } from '@fafa/ui/stage-quiz';
import { useServerNow } from './StageSound';
import { optionLong } from '@fafa/ui/stage-fit';

const POINT_TEXT = { standard: '', double: '雙倍分數', none: '不計分' } as const;
/** 分數板最多列幾隊（隊伍很多時其他的在總成績看） */
const SCOREBOARD_ROWS = 12;

/**
 * 舞台模式問答的大螢幕（AC-QUZ-08）：題目只出在這裡，各桌或各隊舉牌作答，不需要手機。
 * 正解要等控台按「公布答案」才會送到舞台。
 */
const HOW = { supply: '拿出大螢幕上的東西，最快完成的桌得分' } as const;
const DOING = { supply: '最快完成的桌得分' } as const;

export function StageTeam({ view, theme, skew = 0 }: { view: TeamView; theme: Theme; skew?: number }) {
  const now = useServerNow(!!view.kind && view.phase === 'question', skew);
  const unit = view.kind ? TEAM_GAME_UNIT[view.kind] : '題';
  if (view.phase === 'lobby' || view.phase === 'ended') {
    return <QuizTitle {...(view.kind ? { band: '遊戲', unit } : {})} testid="stage-team" phase={view.phase} name={view.name} total={view.total} note={view.phase === 'lobby' ? view.kind ? HOW[view.kind] : `${view.teams.length} 隊・題目看大螢幕，各隊舉牌作答` : '謝謝大家參與！'} />;
  }
  const ranks = rankTotals(view.teams, view.totals);
  if (view.phase === 'scores' || view.phase === 'final') {
    // 總成績列前 3 名（並列的一起）；分數板列前 12 隊。超過 12 隊的不擠上畫面，告訴大家還有幾隊
    const pool = view.phase === 'final' ? ranks.filter((t) => t.r <= 3) : ranks;
    const rows = pool.slice(0, SCOREBOARD_ROWS);
    const cols = rows.length > 6 ? 2 : 1;
    const more = pool.length - rows.length;
    return (
      <div className="stage-panel quiz list" data-testid="stage-team" data-phase={view.phase}>
        <p className="quiz-heading">{view.phase === 'final' ? '總成績' : `分數板・第 ${view.idx + 1}／${view.total} ${unit}後`}</p>
        <ol className={view.phase === 'final' ? 'quiz-podium' : 'quiz-rows'} data-testid="stage-team-board" data-cols={cols}
          style={{ '--rows': Math.ceil(rows.length / cols) } as React.CSSProperties}>
          {rows.map((t) => {
            const gained = view.phase === 'scores' ? view.gained?.[t.i] ?? 0 : 0;
            return (
              <li key={t.i} data-rank={t.r}>
                <span className="quiz-rank">{view.phase === 'final' ? `第 ${t.r} 名` : t.r}</span>
                <QuizName name={view.kind ? tableText(t.name) : t.name} />
                <span className="quiz-score">{t.s}{gained > 0 ? <small className="team-gain">+{gained}</small> : null}</span>
              </li>
            );
          })}
        </ol>
        {more > 0 && <p className="stage-sub" data-testid="stage-team-more">{view.phase === 'final' ? `另有 ${more} 隊並列` : `還有 ${more} 隊`}</p>}
      </div>
    );
  }
  // 顯示題目、公布答案
  const q = view.q;
  const revealed = view.phase === 'answer' && view.answer !== undefined;
  if (view.kind) {
    const len = [...(q?.text ?? '')].length;
    const left = q && view.at !== undefined ? Math.max(0, Math.ceil((view.at + q.limit * 1000 - now) / 1000)) : null;
    return (
      <div className="stage-panel quiz question team-task" data-testid="stage-team" data-phase={view.phase} data-kind={view.kind} data-len={len <= 7 ? 's' : len <= 13 ? 'm' : 'l'} data-foot="">
        <QuizQuestion unit={unit} idx={view.idx} total={view.total} note={q ? POINT_TEXT[q.points] : ''} text={q?.text} textTestid="stage-team-text"
          clock={left === 0 ? <span className="quiz-timer" data-done="">時間到</span> : <span className="quiz-timer" data-testid="stage-team-left">{left ?? ''}</span>} />
        <div className="stage-foot" data-tab="遊戲">
          <p className="stage-sub">{DOING[view.kind]}</p>
          <p className="stage-sub quiz-count"><strong>{view.teams.length}</strong> 隊</p>
        </div>
      </div>
    );
  }
  return (
    <div className="stage-panel quiz question" data-testid="stage-team" data-phase={view.phase} data-image={q?.image ? '' : undefined} data-foot="">
      <QuizQuestion idx={view.idx} total={view.total} note={q ? POINT_TEXT[q.points] : ''} text={q?.text} image={q?.image} textTestid="stage-team-text"
        clock={<span className="quiz-timer" data-done="">{revealed ? '答案' : '舉牌'}</span>} />
      {q && (
        <div className="quiz-grid" data-n={q.options.length}>
          {q.options.map((o, i) => {
            const look = optionLook(i, theme);
            const state = revealed ? (i === view.answer ? 'right' : 'wrong') : undefined;
            return (
              <div key={i} className="quiz-opt" data-state={state} data-long={optionLong(o)} data-testid={state === 'right' ? 'stage-team-right' : undefined}
                style={{ '--opt-bg': look.bg, '--opt-fg': look.fg } as React.CSSProperties}>
                <span className="quiz-key"><span className="qopt-letter">{look.letter}</span><span className="qshape" data-shape={look.shape} aria-hidden="true" /></span>
                <span className="qopt-text">{o}</span>
              </div>
            );
          })}
        </div>
      )}
      <div className="stage-foot" data-tab="問答">
        <p className="stage-sub">{revealed ? '公布答案' : '各隊舉牌作答'}</p>
        <p className="stage-sub quiz-count"><strong>{view.teams.length}</strong> 隊</p>
      </div>
    </div>
  );
}
