import { useState } from 'react';
import { RUN_SHEET, RUN_START, runTime, stationsFor } from '@fafa/core/planner';
import { scorePoints } from '@fafa/core/quiz';

// 指南頁的小工具。算式都在 core，和網頁的純文字版（apps/api/src/site/articles.ts）同一份。

const NUMBERS = [
  { key: 'people', label: '最擠時段人數', unit: '人', max: 9999 },
  { key: 'minutes', label: '這段時間多長', unit: '分鐘', max: 240 },
  { key: 'seconds', label: '每人報到時間', unit: '秒', max: 300 },
] as const;

/** 報到站試算：清空欄位時留著上一個算得出來的數字。 */
export function Stations() {
  const [n, setN] = useState({ people: 300, minutes: 30, seconds: 10 });
  const [typed, setTyped] = useState<{ key: string; v: string } | null>(null);
  const type = (key: (typeof NUMBERS)[number]['key'], max: number, v: string) => {
    // 欄位上看到的就是拿來算的：開頭的 0 不收，超過上限馬上變成上限
    const x = Math.min(max, Number(v));
    setTyped({ key, v: x ? String(x) : '' });
    if (x) setN({ ...n, [key]: x });
  };
  return (
    <div className="calc">
      <div className="calc-in">
        {NUMBERS.map((f) => (
          <label key={f.key} className="people"><span>{f.label}</span><span className="people-n"><input inputMode="numeric" value={typed?.key === f.key ? typed.v : String(n[f.key])} onChange={(e) => type(f.key, f.max, e.target.value.replace(/\D/g, '').slice(0, 4))} onBlur={() => setTyped(null)} data-testid={`stations-${f.key}`} /> <span className="unit">{f.unit}</span></span></label>
        ))}
      </div>
      <div className="price-out" aria-live="polite" data-testid="stations-out"><p>至少要開</p><p className="total">{stationsFor(n.people, n.minutes, n.seconds)}<small> 站</small></p></div>
    </div>
  );
}

const LIMIT = 20;
/** 計分：拉作答時間，看拿幾分。 */
export function Score() {
  const [half, setHalf] = useState(10);
  const s = half / 2;
  return (
    <div className="calc">
      <label className="calc-in"><b>{LIMIT} 秒的題目，{s} 秒答對</b><input type="range" min={0} max={LIMIT * 2} value={half} onChange={(e) => setHalf(Number(e.target.value))} aria-valuetext={`${s} 秒`} data-testid="score-range" /></label>
      <div className="price-out" aria-live="polite" data-testid="score-out"><p>得分</p><p className="total">{scorePoints(true, s * 1000, LIMIT * 1000, 'standard')}<small> 分</small></p></div>
    </div>
  );
}

/** 流程表：改入席時間，每一列跟著移。清空時留著上一個時間。 */
export function Run() {
  const [typed, setTyped] = useState(RUN_START);
  const [start, setStart] = useState(RUN_START);
  const change = (v: string) => { setTyped(v); if (runTime(v, 0)) setStart(v); };
  return (
    <>
      <label className="when">入席時間 <input type="time" value={typed} onChange={(e) => change(e.target.value)} data-testid="run-start" /></label>
      <table className="grid" data-testid="run">
        <thead><tr><th scope="col">時間</th><th scope="col">做什麼</th><th scope="col">大螢幕</th><th scope="col">誰負責</th></tr></thead>
        <tbody>{RUN_SHEET.map((r) => <tr key={r.at}><th scope="row">{runTime(start, r.at)}</th><td data-l="做什麼">{r.what}</td><td data-l="大螢幕">{r.screen}</td><td data-l="誰負責">{r.who}</td></tr>)}</tbody>
      </table>
      <p className="sr" role="status">{start === RUN_START ? '' : `流程表已改成 ${start} 入席`}</p>
    </>
  );
}
