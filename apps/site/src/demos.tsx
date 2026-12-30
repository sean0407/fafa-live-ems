import { useEffect, useRef, useState } from 'react';
import { THEME_LABELS, THEME_PRIMARY, THEMES } from '@fafa/core/color';
import { DEMO_QUIZ, DEMO_ROSTER } from '@fafa/core/demo';
import { optionLook } from '@fafa/core/quiz-look';
import { DEFAULT_WINNER_DISPLAY, maskName } from '@fafa/core/winner';
import type { DrawView, QuizView } from '@fafa/protocol';
import { StandbySheet, StageBox } from '@fafa/ui/stage-box';
import { StageDraw } from '@fafa/ui/stage-draw';
import { StageQuiz } from '@fafa/ui/stage-quiz';
import { StageWelcome } from '@fafa/ui/stage-welcome';
import { PhoneBand, PhoneBox, PhonePad, PhonePass } from '@fafa/ui/phone';
import { Qr } from '@fafa/ui/qr-code';
import { setMine, useMine } from './look';
import '@fafa/ui/parts.css';
import '@fafa/ui/stage.css';
import '@fafa/ui/phone.css';
import './demos.css';

// 大螢幕與手機並排的示範。舞台元件、手機樣式都是產品裡真的那一份；資料是虛構的，不連伺服器。

const ME = { name: '林志強', dept: '業務部', table: '12' };
const TOTAL = 300;
const PRIZE = { id: 'p1', name: '頭獎 旅遊券', animation: 'slot' as const, image: null, quantity: 1, left: 1, kind: 'normal' as const, provider: null };
type Scene = 'checkin' | 'draw' | 'quiz';
/** 其他人的作答：答對的 128 人，剩下 58 人分給其他選項（依其他選項有幾個） */
const OTHERS: Record<number, number[]> = { 1: [58], 2: [35, 23], 3: [27, 19, 12] };
const ANSWERED = 186;
const SCENES: [Scene, string][] = [['checkin', '報到'], ['draw', '抽獎'], ['quiz', '問答']];

export function Show() {
  const { look, name } = useMine();
  const [scene, setScene] = useState<Scene>('checkin');
  // 按下去之後那顆按鈕會換掉：焦點接到下一步，用鍵盤的人不必從頭再找
  const root = useRef<HTMLDivElement>(null);
  const want = useRef<string | null>(null);
  useEffect(() => {
    if (!want.current) return;
    root.current?.querySelector<HTMLElement>(`[data-testid="${want.current}"]`)?.focus({ preventScroll: true });
    want.current = null;
  });
  // 報到
  const [who, setWho] = useState(0);
  const [here, setHere] = useState(false);
  const [recent, setRecent] = useState(['陳怡君', '張家豪']);
  // 第一位是手機的主人，之後換名單上的人
  const guest = who === 0 ? ME : { name: DEMO_ROSTER[(who + 2) % DEMO_ROSTER.length]!.name, table: String(((who * 5) % 24) + 1) };
  const arrived = 212 + who + (here ? 1 : 0);
  // 抽獎
  const [phase, setPhase] = useState<'ready' | 'spinning' | 'revealed'>('ready');
  const [round, setRound] = useState(1);
  // 問答
  const [at, setAt] = useState(0);
  const [pick, setPick] = useState<number | null>(null);
  const [open, setOpen] = useState(true);
  const q = DEMO_QUIZ.questions[at]!;
  const right = pick !== null && pick === q.answer;

  const draw: DrawView = phase === 'ready' ? { phase, prize: PRIZE, count: 1, eligible: arrived }
    : phase === 'spinning' ? { phase, prize: PRIZE, count: 1, id: `d${round}`, seq: round, round, sample: DEMO_ROSTER.map((x) => x.name) }
      : { phase, prize: { ...PRIZE, left: 0 }, count: 1, id: `d${round}`, seq: round, round, winners: [{ id: 'w1', n: ME.name, d: ME.dept }] };
  // 其他人的作答是固定的假資料；加起來和「已作答」的人數一樣
  const rest = [...OTHERS[q.options.length - 1]!];
  const dist = q.options.map((_, i) => (i === q.answer ? 128 : rest.shift()!) + (i === pick ? 1 : 0));
  const quiz: QuizView = {
    game: 'site', name: DEMO_QUIZ.name, total: DEMO_QUIZ.questions.length, step: at * 2, idx: at, round: at + 1, phase: open ? 'open' : 'reveal', end: q.limit * 1000,
    count: ANSWERED + (pick === null ? 0 : 1), phones: 212, q: { kind: q.kind, text: q.text, options: [...q.options], limit: q.limit, points: q.points, image: null },
    ...(open ? {} : { answer: q.answer, dist }),
  };

  const stage = scene === 'checkin' ? (
    <StageBox look={look} eventName={name} tab="報到" view="welcome" fonts="system" seated={arrived / TOTAL} aside label={`大螢幕的歡迎牆：已報到 ${arrived} 位`}>
      <StageWelcome online qr={{ url: 'https://example.com/fafa-live-demo', checkin: 'open' }} feed={{ n: arrived, total: TOTAL, recent: (here ? [guest.name, ...recent] : recent).slice(0, 3).map(maskName) }} />
    </StageBox>
  ) : scene === 'draw' ? (
    <StageBox look={look} eventName={name} tab="抽獎" view="draw" fonts="system" seated={arrived / TOTAL} label={phase === 'revealed' ? `大螢幕揭曉：${PRIZE.name}，${ME.name}` : phase === 'spinning' ? '大螢幕：抽獎中，還沒公布' : `大螢幕：準備抽${PRIZE.name}`}><StageDraw draw={draw} display={DEFAULT_WINNER_DISPLAY} /></StageBox>
  ) : (
    <StageBox look={look} eventName={name} tab="問答" view="quiz" fonts="system" label={`大螢幕：${q.text}${open ? '' : `答案是 ${q.options[q.answer]}`}`}><StageQuiz view={quiz} skew={0} theme={look.theme} still /></StageBox>
  );

  const phone = scene === 'checkin' ? (
    here ? <PhonePass name={guest.name} table={guest.table} scene="歡迎！請看大螢幕。" />
      : (
        <div className="card stack">
          <strong>報到</strong>
          <span className="pv-field">員工編號<i>A{String(1024 + who)}</i></span>
          <span className="pv-field">姓名<i>{guest.name}</i></span>
          <button type="button" className="primary" data-testid="phone-checkin" onClick={() => { want.current = 'show-next'; setHere(true); }}>報到</button>
        </div>
      )
  ) : scene === 'draw' ? (
    phase === 'revealed' ? (
      <div className="card stack prize-won">
        <p className="prize-hello">恭喜中獎</p>
        <p className="big prize-name">{PRIZE.name}</p>
        <Qr text="fafa-live-demo" label="兌獎 QR 示意" className="redeem-qr" />
        <p className="prize-claim">九點半前到舞台左側領獎</p>
      </div>
    ) : <PhonePass name={ME.name} table={ME.table} scene={phase === 'spinning' ? '抽獎中，請看大螢幕。' : '等一下要抽獎，請看大螢幕。'} />
  ) : pick === null && open ? <PhonePad look={look} idx={at} total={quiz.total} limit={q.limit} options={q.options} onPick={(i) => { want.current = 'show-next'; setPick(i); }} />
    : (
      <div className="card stack quiz-card">
        {pick !== null && <p style={{ margin: 0 }}>你選了 <strong>{optionLook(pick, look.theme).letter}　{q.options[pick]}</strong></p>}
        {open ? <p style={{ margin: 0 }}>等主持人公布答案。</p> : (
          <div className="quiz-result" data-ok={pick === null ? undefined : String(right)}>
            <p className="quiz-verdict">{pick === null ? '沒有作答' : right ? '答對了！' : '答錯了'}</p>
            <p>{right ? `這題 +${q.points === 'double' ? 1840 : 920} 分` : `正確答案是 ${optionLook(q.answer, look.theme).letter}　${q.options[q.answer]}`}</p>
          </div>
        )}
      </div>
    );

  /** 大螢幕下面那一顆：和控台一樣，永遠是下一步 */
  const next: [string, () => void] | null = scene === 'checkin'
    ? (here ? ['換下一位', () => { setRecent([guest.name, ...recent].slice(0, 3)); setWho(who + 1); setHere(false); want.current = 'phone-checkin'; }] : null)
    : scene === 'draw'
      ? phase === 'ready' ? ['開始抽獎', () => setPhase('spinning')] : phase === 'spinning' ? ['揭曉', () => setPhase('revealed')] : ['重看一次', () => { setRound(round + 1); setPhase('ready'); }]
      : open ? ['公布答案', () => setOpen(false)] : [at + 1 < quiz.total ? '下一題' : '重新開始', () => { setAt((at + 1) % quiz.total); setPick(null); setOpen(true); }];
  const tip = scene === 'checkin' ? (here ? '歡迎牆的人數和姓名跟著更新了。' : '按手機上的「報到」。')
    : scene === 'draw' ? { ready: '這一顆就是控台上的按鈕。', spinning: '還沒揭曉，手機不會先知道。', revealed: '大螢幕揭曉之後，手機才通知。示範固定抽中這支手機。' }[phase]
      : open && pick === null ? '在手機上選一個答案。' : open ? '送出了，換主持人公布。' : '答對而且越快，分數越高。';

  return (
    <div className="demo" data-scene={scene} ref={root}>
      <div className="tabs" role="group" aria-label="看哪一段">
        {SCENES.map(([k, t]) => <button key={k} type="button" aria-pressed={scene === k} data-testid={`show-${k}`} onClick={() => setScene(k)}>{t}</button>)}
      </div>
      <div className="demo-stage"><div className="screen">{stage}</div></div>
      <div className="demo-next">
        {next && <button type="button" className="btn" data-testid="show-next" onClick={next[1]}>{next[0]}</button>}
        <p role="status">{tip}</p>
      </div>
      <div className="demo-phone"><PhoneBox look={look} testid="show-phone"><PhoneBand look={look} name={name} />{phone}</PhoneBox></div>
      <p className="hint">內容是虛構的。</p>
    </div>
  );
}

const SWATCHES: [string, string][] = [['#d9232e', '紅'], ['#1c4fb8', '藍'], ['#0f7a5a', '綠'], ['#f2a900', '黃'], ['#4b2a8c', '紫']];
const LOGO_MAX = 5 * 1024 * 1024;

export function LookPicker() {
  const { look, name, theme, primary, logo } = useMine();
  const [problem, setProblem] = useState('');
  const file = useRef<HTMLInputElement>(null);
  const chooser = useRef<HTMLButtonElement>(null);
  // 換掉或離開時放掉舊的圖
  useEffect(() => () => { if (logo) URL.revokeObjectURL(logo); }, [logo]);
  const choose = (f: File | undefined) => {
    if (!f) return;
    setProblem('');
    if (!/^image\/(png|jpeg|webp)$/.test(f.type) || f.size > LOGO_MAX) { setProblem('請選 5 MB 以內的 PNG、JPEG 或 WebP 圖片。'); return; }
    const url = URL.createObjectURL(f);
    const img = new Image();
    img.onload = () => setMine({ logo: url });
    img.onerror = () => { URL.revokeObjectURL(url); setProblem('這張圖打不開，請換一張 PNG、JPEG 或 WebP。'); };
    img.src = url;
  };
  return (
    <div className="picker">
      <div className="picker-view">
        <div className="screen"><StageBox look={look} eventName={name} tab="" view="standby" fonts="system" label={`大螢幕預覽：${THEME_LABELS[theme]}風格，${name}`}><StandbySheet name={name} logo={logo} hall={theme === 'roundtable'} /></StageBox></div>
        <PhoneBox look={look} label={`手機預覽：${THEME_LABELS[theme]}風格`} testid="look-phone"><PhoneBand look={look} name={name} /><PhonePass name={ME.name} table={ME.table} /></PhoneBox>
      </div>
      <div className="picker-set">
        <fieldset className="themes"><legend>風格</legend>
          {/* 「空白」要放自己的圖才看得出樣子，官網不列 */}
          {THEMES.filter((t) => t !== 'blank').map((t) => <label key={t}><input type="radio" name="site-theme" checked={theme === t} onChange={() => setMine({ theme: t })} data-testid={`look-${t}`} /><span>{THEME_LABELS[t]}</span></label>)}
        </fieldset>
        <fieldset className="colors"><legend>主色</legend>
          {SWATCHES.map(([c, label]) => <label key={c} style={{ background: c }} title={label}><input type="radio" name="site-color" aria-label={label} checked={(primary ?? THEME_PRIMARY[theme]) === c} onChange={() => setMine({ primary: c })} data-testid={`color-${c.slice(1)}`} /></label>)}
          <label className="any" title="自己選"><input type="color" aria-label="自己選顏色" value={look.primary} onChange={(e) => setMine({ primary: e.target.value })} /></label>
        </fieldset>
        <label className="line">活動名稱<input value={name} maxLength={40} onChange={(e) => setMine({ name: e.target.value })} data-testid="look-name" /></label>
        <div className="line"><span>公司 logo</span>
          <div className="play-row">
            <button type="button" className="btn ghost" ref={chooser} onClick={() => file.current?.click()}>{logo ? '換一張' : '選圖片'}</button>
            {logo && <button type="button" className="btn ghost" onClick={() => { setMine({ logo: null }); if (file.current) file.current.value = ''; chooser.current?.focus(); }}>拿掉</button>}
            <input ref={file} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => choose(e.target.files?.[0])} data-testid="look-logo" />
          </div>
          <small>圖片只留在你的瀏覽器，不會上傳。</small>
          {problem && <p className="problem" role="alert">{problem}</p>}
        </div>
      </div>
    </div>
  );
}
