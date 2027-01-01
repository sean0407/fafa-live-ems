import './summary.css';
import { useEffect, useState, type ReactNode } from 'react';
import {
  commonRules, drawGroups, drawTotals, drawTotalsText, percentText, poolNotes, prizeSource, quarterText, roundNotes, roundRules, summaryTime, type DrawGroup, type EventSummary, type SummaryDraw,
} from '@fafa/core';
import { api } from './supabase';
import { Help } from './Help';
import { keptUntil, trialDeleteText } from './trial';

type View = 'result' | 'draws';
const VIEWS: Record<View, string> = { result: '活動成果', draws: '抽獎說明' };

/**
 * 活動成果（給老闆）與抽獎說明（給員工）：另外開一頁，直接列印或存成 PDF。只有統計與規則，沒有姓名、員工編號。
 * 名單到期刪除後，報到與問答的數字就沒有了，寫清楚，不寫成 0。網址：/app/summary/{活動}?view=draws
 */
export function Summary({ eventId }: { eventId: string }) {
  const [data, setData] = useState<EventSummary | null>(null);
  const [until, setUntil] = useState<{ purgeAt: string; trialDeleteAt: string | null } | null>(null);
  const [error, setError] = useState('');
  const [view, setView] = useState<View>(() => (new URLSearchParams(location.search).get('view') === 'draws' ? 'draws' : 'result'));
  useEffect(() => {
    api<EventSummary>(`/events/${eventId}/summary`).then(setData, (e: Error) => setError(e.message));
    // 數字留到哪一天；讀不到（例如彩排）就不寫
    api<{ purgeAt: string; trialDeleteAt: string | null }>(`/events/${eventId}/data`).then(setUntil, () => undefined);
  }, [eventId]);
  // 存成 PDF 時瀏覽器拿標題當檔名
  useEffect(() => { if (data) document.title = `${VIEWS[view]}－${data.name}`; }, [data, view]);

  if (error) return <main className="page"><p className="error" role="alert">{error}</p></main>;
  if (!data) return <main className="page"><p className="muted" role="status">載入中…</p></main>;

  const pick = (v: View) => { setView(v); history.replaceState(null, '', v === 'draws' ? '?view=draws' : location.pathname); };
  const over = data.status === 'ended' || data.status === 'readonly';
  return (
    <main className="sum-page">
      <header className="sum-bar card stack">
        <div className="chips" role="group" aria-label="看哪一份">
          {(Object.keys(VIEWS) as View[]).map((v) => <button key={v} type="button" aria-pressed={view === v} data-testid={`summary-${v}`} onClick={() => pick(v)}>{VIEWS[v]}</button>)}
        </div>
        <div className="row">
          <button className="primary" onClick={() => window.print()}>列印</button>
          <Help label="列印說明">在列印視窗選「另存為 PDF」就能存檔。兩份都沒有姓名與員工編號。</Help>
        </div>
        {!over && <p className="muted" data-testid="summary-running">活動還沒結束，數字會再變。</p>}
        {data.reconcile > 0 && <p className="warn" data-testid="summary-reconcile">離線紀錄還有 {data.reconcile} 筆沒處理，處理完數字可能會變。</p>}
        {/* 沒開通的試用活動整場刪除，抽獎紀錄也不留，所以兩份都寫 */}
        {until?.trialDeleteAt ? <p className="muted" data-testid="summary-until">{trialDeleteText(until.trialDeleteAt)}，請先存檔。</p>
          : view === 'result' && until && !data.purgedAt && <p className="muted" data-testid="summary-until">報到與問答的數字保存到 {keptUntil(until.purgeAt)}，請在這之前存檔。</p>}
      </header>
      <article className="sum-sheet" data-testid="summary-sheet">
        <header className="sum-head">
          <h1>{data.name}</h1>
          <p>{VIEWS[view]}・{data.date.replaceAll('-', '/')}{data.rehearsal && '・彩排'}</p>
          {(!over || data.reconcile > 0) && <p data-testid="summary-late">補傳離線紀錄後，次數可能改變。</p>}
        </header>
        {view === 'result' ? <Result data={data} /> : <Draws data={data} />}
      </article>
    </main>
  );
}

/** 控台結束後的「成果」（AC-ONE-15）：同一份數字，列印與抽獎說明另外開。 */
export function EventResult({ eventId, data }: { eventId: string; data: EventSummary }) {
  return (
    <section className="card stack" data-testid="end-result">
      <Result data={data} />
      <div className="row">
        <a className="btn" href={`/app/summary/${eventId}`} target="_blank" rel="noopener">列印活動成果</a>
        <a className="btn" href={`/app/summary/${eventId}?view=draws`} target="_blank" rel="noopener">看抽獎說明</a>
      </div>
    </section>
  );
}

/** 一格數字。沒有資料時 value 是 null，只寫原因。 */
function Stat({ id, name, value, children }: { id: string; name: string; value: string | null; children?: ReactNode }) {
  return (
    <div className="sum-stat" data-testid={`stat-${id}`} data-empty={value === null || undefined}>
      <dt>{name}</dt>
      <dd>{value !== null && <strong>{value}</strong>}<span>{children}</span></dd>
    </div>
  );
}

const GONE = '名單已刪除，這個數字沒有保留';

function Result({ data }: { data: EventSummary }) {
  const { checkin, prizes, quiz } = data;
  const solo = quiz.games.filter((g) => g.mode === 'solo');
  const sum = (k: 'answers' | 'correct') => solo.reduce((n, g) => n + (g[k] ?? 0), 0);
  const departments = [...(checkin?.departments ?? [])].sort((a, b) => b.total - a.total || Number(!a.name) - Number(!b.name) || a.name.localeCompare(b.name, 'zh-TW', { numeric: true }));
  const extra = [prizes.assigned && `指定頒獎 ${prizes.assigned} 人次`, prizes.contest && `問答頒獎 ${prizes.contest} 人次`].filter(Boolean).join('、');
  return (
    <>
      <dl className="sum-stats">
        {!checkin ? <Stat id="checkin" name="報到率" value={null}>{GONE}</Stat>
          : checkin.total === 0 ? <Stat id="checkin" name="報到率" value={null}>還沒有名單</Stat>
            : checkin.checkedIn === 0 ? <Stat id="checkin" name="報到率" value={null}>應到 {checkin.total} 人，沒有報到紀錄</Stat>
              : (
                <Stat id="checkin" name="報到率" value={percentText(checkin.checkedIn, checkin.total)}>
                  實到 {checkin.checkedIn} 人／應到 {checkin.total} 人{checkin.walkIns > 0 && `（含現場新增 ${checkin.walkIns} 人）`}
                </Stat>
              )}
        {checkin?.peak && <Stat id="peak" name="最多人報到的時段" value={quarterText(checkin.peak.at, data.date)}>15 分鐘內 {checkin.peak.n} 人</Stat>}
        {prizes.awarded === 0 ? <Stat id="prizes" name="得獎" value={null}>沒有得獎紀錄</Stat> : (
          <>
            <Stat id="prizes" name="得獎" value={`${prizes.awarded} 人次`}>{prizes.prizes} 個獎項{extra && `，其中${extra}`}</Stat>
            {prizes.tracked
              ? <Stat id="claimed" name="領獎率" value={percentText(prizes.claimed, prizes.awarded)}>已領 {prizes.claimed}／{prizes.awarded} 份</Stat>
              : <Stat id="claimed" name="領獎率" value={null}>沒有領獎紀錄</Stat>}
          </>
        )}
        {solo.length > 0 && (quiz.players === null ? <Stat id="quiz" name="問答" value={null}>{GONE}</Stat>
          : quiz.players === 0 ? <Stat id="quiz" name="問答" value={null}>沒有人作答</Stat> : (
            <>
              <Stat id="quiz" name="問答參與" value={`${quiz.players} 人`}>{solo.length} 場，每人只算一次</Stat>
              {sum('answers') > 0 && <Stat id="correct" name="答對率" value={percentText(sum('correct'), sum('answers'))}>答對 {sum('correct')}／作答 {sum('answers')} 題次</Stat>}
            </>
          ))}
      </dl>
      {checkin && checkin.checkedIn > 0 && departments.length > 0 && (
        <section className="sum-part">
          <h2>各部門到場</h2>
          <table className="sum-table" data-testid="summary-departments">
            <thead><tr><th scope="col">部門</th><th scope="col">實到／應到</th><th scope="col">報到率</th></tr></thead>
            <tbody>
              {departments.map((d) => (
                <tr key={d.name}><th scope="row">{d.name || '沒有填部門'}</th><td>{d.checkedIn}／{d.total}</td><td>{percentText(d.checkedIn, d.total)}</td></tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
      {quiz.games.length > 0 && (
        <section className="sum-part">
          <h2>問答</h2>
          <table className="sum-table" data-testid="summary-games">
            <thead><tr><th scope="col">場次</th><th scope="col">參與</th><th scope="col">答對率</th></tr></thead>
            <tbody>
              {quiz.games.map((g, i) => (
                <tr key={i}>
                  <th scope="row">{g.name}<small>{g.questions} 題{g.mode === 'stage' && '・舞台模式'}{g.running && '・還沒結束'}</small></th>
                  <td>{g.mode === 'stage' ? `${g.teams} 隊` : g.players === null ? '沒有保留' : `${g.players} 人`}</td>
                  <td>{g.mode === 'solo' && g.answers === null ? '沒有保留' : percentText(g.correct ?? 0, g.answers ?? 0) ?? '－'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </>
  );
}

function Draws({ data }: { data: EventSummary }) {
  const { prizes, awards } = drawGroups(data.draws);
  if (data.draws.length === 0) return <p data-testid="draws-empty">這場還沒有抽獎或頒獎的紀錄。</p>;
  const total = drawTotals(data.draws);
  const common = commonRules(prizes);
  return (
    <>
      {prizes.length > 0 && (
        <section className="sum-part">
          <h2>怎麼抽</h2>
          <ul className="sum-how" data-testid="summary-how">
            <li>同一輪裡，符合資格的每個人機會一樣。</li>
            {total.offline < total.rounds && <li>按下開始時，伺服器就隨機決定結果並存好。揭曉前任何畫面都看不到；轉動時跑的名字只是動畫。</li>}
            {total.offline > 0 && <li>寫著離線模式的那幾輪，由主控電腦抽出，不是伺服器。</li>}
            {common && <li data-testid="summary-common">資格：{common}。資格不同的獎項另外寫。</li>}
            {poolNotes(data.draws).map((n) => <li key={n} data-testid="summary-pool">{n}</li>)}
            <li>取消、作廢、重抽都照實列在下面。</li>
            {data.purgedAt && <li>名單已刪除，得獎者有沒有報到已經查不到。</li>}
          </ul>
          <p className="sum-total" data-testid="summary-total">{drawTotalsText(total)}</p>
        </section>
      )}
      {prizes.map((g) => <Prize key={g.prizeId} g={g} date={data.date} common={common} />)}
      {awards.length > 0 && (
        <section className="sum-part" data-testid="summary-awards">
          <h2>不是抽獎的頒獎</h2>
          <p>得獎者由主辦指定，或依問答名次決定，沒有抽籤。</p>
          <ol className="sum-rounds">
            {awards.map((d) => (
              <Round key={d.n} d={d} date={data.date}><strong>{d.prize}</strong><span>{prizeSource(d.type)}・{d.count} 位</span></Round>
            ))}
          </ol>
        </section>
      )}
    </>
  );
}

function Prize({ g, date, common }: { g: DrawGroup; date: string; common: string | null }) {
  return (
    <section className="sum-part sum-prize" data-testid="summary-prize">
      <h2>{g.prize}{prizeSource(g.type) && <small>{prizeSource(g.type)}</small>}</h2>
      {g.rules && g.rules !== common && <p>資格：{g.rules}</p>}
      <ol className="sum-rounds">
        {g.rounds.map((d) => (
          <Round key={d.n} d={d} date={date} rules={g.rules === null} renamed={g.renamed}><span>符合資格 <b>{d.pool}</b> 人，抽 <b>{d.count}</b> 位</span></Round>
        ))}
      </ol>
    </section>
  );
}

/** 一輪：第幾次、時間、內容、要另外說明的事。編號和抽獎稽核紀錄的「抽獎序號」一樣。 */
function Round({ d, date, rules = false, renamed = false, children }: { d: SummaryDraw; date: string; rules?: boolean; renamed?: boolean; children: ReactNode }) {
  const notes = roundNotes(d);
  return (
    <li data-testid="summary-round" data-state={d.state}>
      <span className="sum-no">第 {d.n} 次</span>
      <time dateTime={d.at}>{summaryTime(d.at, date)}</time>
      <div className="sum-what">
        <div className="sum-line">{children}</div>
        {renamed && <p>當時名稱：{d.prize}</p>}
        {rules && <p>資格：{roundRules(d)}</p>}
        {notes.length > 0 && <ul className="sum-notes">{notes.map((n) => <li key={n}>{n}</li>)}</ul>}
      </div>
    </li>
  );
}
