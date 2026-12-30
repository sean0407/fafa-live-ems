import type { PartyView } from '@fafa/protocol';
import { BINGO_FREE, bingoLines, bingoMarks, bingoMissing } from '@fafa/core/bingo';

/**
 * 手機的賓果卡（AC-GAM-06）：號碼開出來自動標記，看得到還差幾個。
 * 卡片由伺服器依「這一場＋這個人」算好送來，重新整理、換手機都是同一張；有沒有賓果以伺服器的判定為準，兩邊用同一份規則。
 */
export function BingoCard({ view, checked }: { view: PartyView; checked: boolean }) {
  const called = view.called ?? [], has = new Set(called), last = called.at(-1), goal = view.lines ?? 1;
  const card = checked && view.in !== false && view.phase !== 'ended' ? view.card : undefined;
  if (!card) {
    return (
      <section class="card stack quiz-card" data-testid="attendee-party" data-phase={view.phase}>
        <p class="muted" style="margin:0">賓果連線</p>
        <p style="margin:0" data-testid="bingo-wait">{!checked ? '先報到才能玩。' : view.phase === 'ended' ? '遊戲結束，謝謝你一起玩！' : view.phase === 'final' ? '贏家在大螢幕上，給他們一點掌聲！' : '這一場已經開始了，下一場再一起玩。'}</p>
      </section>
    );
  }
  const marks = bingoMarks(card, has), left = bingoMissing(marks, goal), won = left === 0;
  const text = won ? (view.phase === 'final' ? '恭喜，請上台！' : '等主持人公布贏家') : view.phase === 'final' ? '贏家在大螢幕上，給他們一點掌聲！'
    : called.length === 0 ? `號碼開出來會自動標記，連 ${goal} 條線就賓果` : `還差 ${left} 個號碼${goal > 1 ? `・已連 ${bingoLines(marks)} 條，要 ${goal} 條` : ''}`;
  return (
    <section class="card stack quiz-card" data-testid="attendee-party" data-phase={view.phase} data-won={won ? '' : undefined}>
      <div class="bingo-top">
        <div>
          <p class={won ? 'quiz-verdict' : 'muted'} style="margin:0">{won ? '賓果！' : '賓果連線'}</p>
          <p style="margin:0" role="status" data-testid="bingo-left">{text}</p>
        </div>
        {last !== undefined && <span class="bingo-last" data-testid="bingo-last" aria-label={`剛開的號碼 ${last}`}>{last}</span>}
      </div>
      <ol class="bingo" data-testid="bingo-card">
        {card.map((n, i) => {
          const on = i === BINGO_FREE || has.has(n);
          return <li key={i} data-on={on ? '' : undefined} data-new={n === last ? '' : undefined} data-free={i === BINGO_FREE ? '' : undefined} aria-label={i === BINGO_FREE ? '免費格' : on ? `${n}，開過了` : undefined}>{i === BINGO_FREE ? '免費' : n}</li>;
        })}
      </ol>
    </section>
  );
}
