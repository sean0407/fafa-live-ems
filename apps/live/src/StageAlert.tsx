import { useEffect, useState } from 'react';

/** 大螢幕的狀況，一次只說最要緊的一件（AC-CON-05 的 S2、S3、S12） */
export function StageAlert({ active, count, sound, again, wake, canWake, open }: { /** 現在要不要說。控台自己斷線時不說，但要記得連上過 */ active: boolean; /** 連著幾台舞台；null 是還不知道 */ count: number | null; /** 沒有聲音的說明 */ sound: string; /** 變了就把按過「知道了」的提示再拿出來 */ again: number; /** 從這裡打開聲音；null 是現在不能按（正在抽獎） */ wake: (() => void) | null; /** 這個問題按「打開聲音」有用 */ canWake: boolean; open: () => void }) {
  /** 連著的舞台什麼時候不見的；這次還沒連過是 null */
  const [lostAt, setLostAt] = useState<number | null>(null);
  const [met, setMet] = useState(false);
  const [now, setNow] = useState(0);
  const [quiet, setQuiet] = useState('');
  useEffect(() => {
    if (count === null) return;
    if (count > 0) { setMet(true); setLostAt(null); } else if (met) setLostAt((v) => v ?? Date.now());
  }, [count, met]);
  useEffect(() => setQuiet(''), [again]);
  // 控台閃斷再連上時，聲音的說明會慢一兩秒才回來：等穩了才算真的好了
  useEffect(() => {
    if (sound || count === null) return;
    const t = setTimeout(() => setQuiet(''), 5000);
    return () => clearTimeout(t);
  }, [sound, count]);
  useEffect(() => {
    if (lostAt === null) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [lostAt]);
  // 舞台重新整理時會斷一下：兩秒內回來就不說
  const gone = lostAt === null ? 0 : Math.floor((now - lostAt) / 1000);
  if (!active) return null;
  if (count === 0 && (!met || gone >= 2)) {
    return (
      <div className="warn row con-alert" data-testid="stage-alert" data-k={met ? 'lost' : 'none'}>
        <span>{met ? <><strong role="status">大螢幕斷線了</strong>（{gone < 60 ? `${gone} 秒` : `${Math.floor(gone / 60)} 分鐘`}）。先看舞台那台電腦的網路和視窗。</> : <strong role="status">大螢幕還沒連上</strong>}</span>
        <button type="button" onClick={open} data-testid="stage-alert-open">{met ? '在這台開啟舞台視窗' : '開啟舞台視窗'}</button>
      </div>
    );
  }
  if (count && sound && quiet !== sound) {
    return <div className="warn row con-alert" role="status" data-testid="stage-alert" data-k="sound"><span>{sound}</span><span className="row">{canWake && <button type="button" className="primary" disabled={!wake} onClick={() => wake?.()} data-testid="stage-alert-wake">打開聲音</button>}<button type="button" onClick={() => setQuiet(sound)}>知道了</button></span></div>;
  }
  return null;
}
