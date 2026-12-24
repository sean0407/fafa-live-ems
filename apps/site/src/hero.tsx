import { draw, useDraws } from './draws';

/** 首屏的抽獎：按下去，後面的宴會廳、摸彩箱或燈牆會真的抽一次。 */
export function Hero() {
  const s = useDraws();
  return (
    <>
      <button type="button" className="btn alt" data-phase={s.phase} data-testid="hero-draw" aria-disabled={s.phase === 'spin'} onClick={() => draw()}>
        {s.phase === 'ready' ? '抽一位看看' : s.phase === 'spin' ? '抽獎中' : '再抽一位'}
      </button>
      <p className="won" role="status" data-testid="hero-won">{s.phase === 'done' && <><b key={s.seq}>{s.winner!.name}</b><span>頭獎，{s.winner!.department}</span></>}</p>
    </>
  );
}

/** 抽獎紀錄：首屏抽過的也在這裡。 */
export function Log() {
  const s = useDraws();
  const shown = s.log.slice(-6);
  return (
    <>
      <div className="play-row">
        <button type="button" className="btn" data-testid="log-draw" aria-disabled={s.phase === 'spin'} onClick={() => draw()}>{s.phase === 'spin' ? '抽獎中' : '抽一位'}</button>
        <button type="button" className="btn ghost" data-testid="log-redo" aria-disabled={s.phase !== 'done'} onClick={() => draw(true)}>人不在場，重抽</button>
      </div>
      <ol className="log" data-testid="log">
        {shown.length === 0 && <li className="empty">按「抽一位」，看紀錄怎麼留下來。</li>}
        {shown.map((e) => <li key={e.id}><time>{e.at}</time><b>{e.text}</b><small>{e.note}</small></li>)}
      </ol>
      <p className="hint">名字是虛構的。</p>
    </>
  );
}
