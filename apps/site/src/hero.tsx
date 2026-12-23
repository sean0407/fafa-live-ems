import { draw, useDraws } from './draws';

const at = (i: number, r: number) => { const a = (i * Math.PI) / 6; return { cx: +(200 + r * Math.cos(a)).toFixed(1), cy: +(200 + r * Math.sin(a)).toFixed(1) }; };

/** 首屏：一張從上往下看的圓桌，盤子就是抽獎的按鈕。 */
export function Hero() {
  const s = useDraws();
  return (
    <>
      <svg viewBox="0 0 400 400" aria-hidden="true" focusable="false" data-phase={s.phase}>
        {Array.from({ length: 12 }, (_, i) => <circle key={i} {...at(i, 178)} r="21" className={s.phase === 'done' && i === (s.seq * 5) % 12 ? 'seat lit' : 'seat'} />)}
        <circle cx="200" cy="200" r="146" className="cloth" />
      </svg>
      <button type="button" className="plate" data-phase={s.phase} data-testid="hero-draw" aria-disabled={s.phase === 'spin'} onClick={() => draw()}>
        {s.phase === 'ready' ? <><b>抽一位</b><span>按下去試試看</span></>
          : s.phase === 'spin' ? <b>抽獎中</b>
            : <><span>頭獎</span><b key={s.seq}>{s.winner!.name}</b><span>{s.winner!.department}</span><i>再抽一次</i></>}
      </button>
      <p className="sr" role="status">{s.phase === 'done' ? `頭獎得獎者：${s.winner!.name}，${s.winner!.department}` : ''}</p>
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
