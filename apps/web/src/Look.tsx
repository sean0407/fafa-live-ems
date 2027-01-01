import { useEffect, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from 'react';
import { BG_VIEW_LABELS, BG_VIEWS, bgOf, blankContrast, blankShadeFor, claimWebFont, MIN_TEXT_CONTRAST, type BgView, defaultPrimary, lookColors, normalizeHex, onPhoto, photoStyle, popColor, themeMark, scenePhoto, SCENE_LABELS, SCENE_OF, showVars, STAGE_TEXTS, THEME_LABELS, THEMES, titleSize, type StageTextKey, type Look, type Theme } from '@fafa/core';
import { upload, api } from './supabase';
import { useAsync } from './hooks';
import { useUnsaved } from './unsaved';
import { IMAGE_ACCEPT, makeBackground, makeLogo, makeStageImage } from '@fafa/ui/image';
import { Help } from './Help';
import { StageHall } from '@fafa/ui/stage-hall';
import { StandbySheet } from '@fafa/ui/stage-box';
import { PhoneBand, PhonePass } from '@fafa/ui/phone';
import { StageDraw } from '@fafa/ui/stage-draw';
import { StageScene, toShow } from '@fafa/ui/stage-scene';
import { useReducedMotion } from '@fafa/ui/motion';
import { StageRules, topName } from '@fafa/ui/stage-rules';
import { showsQr, StageWelcome } from '@fafa/ui/stage-welcome';
import { FreeStandby } from '@fafa/ui/stage-free';
import { StageIntro } from '@fafa/ui/stage-intro';
import { usePlaces } from './StagePlaces';
import { StageQuiz } from '@fafa/ui/stage-quiz';
import { useBrightSpots } from './photo-light';
import { StageFontPicker, StageTextsEditor } from './StageTexts';
import hallThumb from './stage-style/hall.webp';
import boxThumb from './stage-style/box.webp';
import wallThumb from './stage-style/wall.webp';
import { ClaimNoteEditor, DrawRulesEditor, WinnerDisplayEditor } from './WinnerDisplay';

export type LookPart = 'main' | 'texts' | 'place' | 'winner' | 'rules';
const PARTS: Record<LookPart, string> = { main: '主視覺', texts: '文字', place: '位置', winner: '得獎者', rules: '規則與領獎' };
/** 預覽用的得獎者：虛構的，跟名單無關。 */
const SAMPLE = { id: 'sample', n: '歐陽志強', d: '業務部', e: '123' };
/** 選單上三種立體場景的小圖（樣張頁拍的，見 design/ASSETS.md） */
const SCENE_THUMBS = { hall: hallThumb, box: boxThumb, wall: wallThumb };
const SAMPLE_PRIZE = { id: 'sample', name: '頭獎', animation: 'slot' as const, image: null, quantity: 1, left: 0, kind: 'normal' as const, provider: null };
const SAMPLE_DRAW = { phase: 'revealed' as const, prize: SAMPLE_PRIZE, count: 1, id: 'sample', seq: 1, round: 1, winners: [SAMPLE] };
const SAMPLE_CHEER = { ...SAMPLE_DRAW, count: 3, id: 'sample3', winners: [SAMPLE, { ...SAMPLE, id: 'sample-2', n: '林雅婷' }, { ...SAMPLE, id: 'sample-3', n: '陳冠宇' }] };

/**
 * 外觀設定（AC-PLT-09、AC-DRW-12、AC-DRW-13）：一個大預覽，點哪一塊就改哪一塊。還沒儲存的也看得到。
 * 預覽用的元件與樣式和舞台、參加者頁是同一套。
 */
/** 改哪一處文字，預覽就放哪一個畫面 */
const TEXT_VIEW: Record<StageTextKey, 'standby' | 'welcome' | 'rules' | 'winners' | 'draw'> = { title: 'standby', sub: 'standby', welcome: 'welcome', rules: 'rules', winners: 'winners', cheer: 'draw' };
const TABS = { welcome: '報到', intro: '出場', rules: '規則', winners: '得獎', draw: '抽獎', quiz: '問答' } as const;
/** 排出場頁時用的三種人：有照片、沒照片、名字與介紹很長 */
const FACE = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="400" viewBox="0 0 300 400"><rect width="300" height="400" rx="24" fill="#c9ced6"/><circle cx="150" cy="150" r="68" fill="#8b93a1"/><path d="M30 400c0-90 54-140 120-140s120 50 120 140z" fill="#8b93a1"/></svg>')}`;
const INTRO_PEOPLE = {
  photo: { kind: 'guest' as const, name: '林雅婷', title: '總經理', line: '帶著大家走過最好的一年', photo: FACE },
  text: { kind: 'guest' as const, name: '林雅婷', title: '總經理', line: '帶著大家走過最好的一年', photo: null },
  long: { kind: 'show' as const, name: '亞太區永續發展暨企業社會責任委員會跨部門熱舞社與吉他社聯合表演團', title: '年度最佳跨部門合作團隊得主', line: '去年的安可讓全場站起來，今年準備了三個月，請大家把手機的燈打開', photo: FACE },
};
const SAMPLE_QUIZ = { game: 'sample', name: '有獎問答', total: 5, step: 0, idx: 0, round: 1, phase: 'open' as const, end: 20_000, q: { kind: 'single' as const, text: '公司成立至今幾年？', options: ['十年', '十五年', '二十年', '五年'], limit: 20, points: 'standard' as const, image: null } };
const SAMPLE_RULES = ['要報到、人在現場才抽得到。', '中過獎的人不會再被抽到。', '中獎的人手機會收到通知。'];
const SAMPLE_FEED = { n: 168, total: 240, recent: [] as string[] };

export function LookEditor({ eventId, eventName, look, readOnly, onChanged, part, onPart, active, fontReady }: { /** 公司字型載好了沒 */ fontReady: boolean;
  eventId: string; eventName: string; look: Look; readOnly: boolean; onChanged: (look: Look) => void;
  part: LookPart; onPart: (p: LookPart) => void; /** 正在看外觀這一頁 */ active: boolean;
}) {
  const [winner, setWinner] = useState(look.winner);
  const [claim, setClaim] = useState(look.claim);
  const [rules, setRules] = useState<string[] | null>(null);
  /** 大螢幕的標題文字（還沒存的也算）；正在改哪一處 */
  const [texts, setTexts] = useState(look.texts);
  const [spot, setSpot] = useState<StageTextKey>('title');
  const frameAt = useRef<HTMLDivElement>(null);
  const places = usePlaces({ eventId, look, readOnly, onChanged, frame: () => frameAt.current });
  const editing = part === 'place';
  // 還沒儲存的主題與顏色也即時反映在預覽上
  const [theme, setTheme] = useState<Theme>(look.theme);
  /** 空白主題：正在換哪一個畫面的背景；null 是共用的那一張 */
  const [bgView, setBgView] = useState<BgView | null>(null);
  const view = editing ? places.view : part === 'main' ? (theme === 'blank' && bgView) || 'standby' : part === 'winner' ? 'draw' : part === 'rules' ? 'rules' : TEXT_VIEW[spot];
  // 改恭喜句時放三位得獎者：LED 牆只抽一位時底下不放這一句
  const sample = part === 'texts' ? SAMPLE_CHEER : SAMPLE_DRAW;
  /** 規則是自己寫的（照畫面上現在選的，不是照存起來的） */
  const [ownRules, setOwnRules] = useState(look.rules !== null);
  const root = useRef<HTMLElement>(null);
  /** 主辦把立體場景關掉（舞台用平面版） */
  const [flat, setFlat] = useState(look.flat);
  const [painted, setPainted] = useState(false);
  const reduced = useReducedMotion();
  const sceneOf = (t: Theme) => (flat ? null : SCENE_OF[t]);
  const [picked, setPicked] = useState<string | null>(null);
  const [typed, setTyped] = useState<string | null>(null);
  const { error, busy, run } = useAsync();
  const logoInput = useRef<HTMLInputElement>(null);
  const bgInput = useRef<HTMLInputElement>(null);
  const viewInput = useRef<HTMLInputElement>(null);
  // 存好的那一項才重設：存主題不會把還沒存的主色清掉，反過來也一樣
  useEffect(() => { setTheme(look.theme); setFlat(look.flat); }, [look.theme, look.flat]);
  // 沒有自己選主色的活動，換主題時 look.primary 會跟著變成新主題的預設色：那不算「主色存好了」
  const savedColor = look.custom ? look.primary : null;
  useEffect(() => { setPicked(null); setTyped(null); }, [savedColor]);

  // 沒有自己選主色的活動，主色跟著主題的預設走
  const saved = look.custom ? look.primary : defaultPrimary(theme, sceneOf(theme));
  const shown = lookColors(picked ?? saved, theme);
  const kind = sceneOf(theme);
  const named = (t: Theme) => { const s = sceneOf(t); return s ? SCENE_LABELS[s] : THEME_LABELS[t]; };
  const text = typed ?? saved;
  const dirty = shown.primary !== saved;
  const themeDirty = theme !== look.theme || flat !== look.flat;
  useUnsaved('主題', themeDirty);
  useUnsaved('主色', dirty);
  /** 畫一個舞台畫框要的顏色與標示（縮圖一律用系統字型，不為了縮圖多抓字型檔）。 */
  const frame = (t: Theme, fonts: 'web' | 'system') => {
    const primary = t === theme ? shown.primary : look.custom ? look.primary : null;
    const c = lookColors(primary, t, sceneOf(t));
    return { ...themeMark(t), 'data-fonts': fonts, style: { ...showVars(t, c.primary), ...(sceneOf(t) ? { '--pop': popColor(t, c.primary) } : {}), '--primary': c.primary, '--primary-text': c.onPrimary } as CSSProperties };
  };
  const fonts = look.font || claimWebFont(theme, kind) ? 'web' : 'system';

  /** 背景圖上的遮罩：拉的時候預覽跟著變，放開就存 */
  const [shade, setShade] = useState(look.shade);
  /** 正在調、還沒放開；等著存的值（上一筆還沒回來時又調了，回來後接著存最後那個） */
  const touching = useRef(false);
  /** 最後存成的值：存好到畫面更新之間離開滑桿，不會再存一次 */
  const kept = useRef(look.shade);
  useEffect(() => { kept.current = look.shade; }, [look.shade]);
  const wanted = useRef<number | null>(null);
  useEffect(() => { if (!touching.current && wanted.current === null) setShade(look.shade); }, [look.shade]);
  const saveShade = (to = shade) => {
    touching.current = false;
    if (wanted.current !== null) { wanted.current = to; return; }
    if (to === kept.current) return;
    wanted.current = to;
    let stored = kept.current;
    void run(async () => {
      try {
        for (let sent: number | null = null; wanted.current !== sent;) {
          sent = wanted.current;
          const { look: next } = await api<{ look: Look }>(`/events/${eventId}/look`, { method: 'PUT', body: JSON.stringify({ shade: sent }) });
          stored = kept.current = next.shade;
          onChanged(next);
        }
      } catch (e) {
        // 沒存成：滑桿回到存著的值，不要讓人以為已經改好了
        if (!touching.current) setShade(stored);
        throw e;
      } finally { wanted.current = null; }
    });
  };
  const save = (primary: string | null) => run(async () => {
    onChanged((await api<{ look: Look }>(`/events/${eventId}/look`, { method: 'PUT', body: JSON.stringify({ primary }) })).look);
  });
  const saveTheme = () => run(async () => {
    onChanged((await api<{ look: Look }>(`/events/${eventId}/look`, { method: 'PUT', body: JSON.stringify({ theme, ...(flat !== look.flat ? { flat } : {}) }) })).look);
  });
  const remove = (kind: 'logo' | 'bg' | `bg_${BgView}`) => run(async () => {
    onChanged((await api<{ look: Look }>(`/events/${eventId}/assets/${kind}`, { method: 'DELETE' })).look);
  });

  function pickLogo(file: File | undefined) {
    if (!file) return;
    void run(async () => {
      try { onChanged((await upload<{ look: Look }>(`/events/${eventId}/assets/logo`, await makeLogo(file))).look); } finally { if (logoInput.current) logoInput.current.value = ''; }
    });
  }
  function pickBackground(file: File | undefined) {
    if (!file) return;
    void run(async () => {
      try {
        const { bg, small } = await makeBackground(file);
        // 大螢幕用的大圖和手機用的小圖一次送出、一起寫入：失敗的話原本的背景原封不動
        const form = new FormData();
        form.set('bg', bg, 'bg.jpg');
        form.set('small', small, 'small.jpg');
        onChanged((await api<{ look: Look }>(`/events/${eventId}/background`, { method: 'PUT', body: form })).look);
      } finally {
        if (bgInput.current) bgInput.current.value = '';
      }
    });
  }

  function pickViewBackground(to: BgView, file: File | undefined) {
    if (!file) return;
    void run(async () => {
      try { onChanged((await upload<{ look: Look }>(`/events/${eventId}/backgrounds/${to}`, await makeStageImage(file))).look); } finally { if (viewInput.current) viewInput.current.value = ''; }
    });
  }

  /** 點預覽上的東西：跳到改它的那一欄。鍵盤用右邊的欄位就好，不必經過預覽。 */
  function jump(e: MouseEvent<HTMLElement>) {
    if (readOnly || editing) return;
    const el = e.target as Element;
    const at = part === 'texts' ? `[data-testid="text-${view === 'standby' && el.closest('.card-stub, [data-item="sub"]') ? 'sub' : spot === 'sub' ? 'title' : spot}"]`
      : part === 'winner' ? '[data-testid="winner-show"]'
      : part === 'rules' ? (el.closest('[data-edit="claim"]') || (!ownRules && el.closest('.rules-list > li:last-child')) ? '[data-testid="claim-text"]' : ownRules ? '[data-testid="rules-text"]' : '[data-testid="rules-editor"] input:checked')
        : el.closest('.logo-chip') ? '[data-edit-logo]'
          : onPhoto({ theme, bg }) && (el.classList.contains('stage-frame') || el.classList.contains('look-phone')) ? '[data-edit-bg]' : '[data-testid="theme-picker"] input:checked';
    root.current?.querySelector<HTMLElement>(at)?.focus();
  }
  /** 這個畫面現在的背景圖（空白主題每個畫面可以不同） */
  const bg = bgOf({ theme, bg: look.bg, bgs: look.bgs }, view);
  /** 空白主題：每個畫面現在用的圖，字放上去清不清楚。其他主題的遮罩一定夠深，不用提醒 */
  const used = theme === 'blank' ? BG_VIEWS.flatMap((v) => { const url = bgOf({ theme, bg: look.bg, bgs: look.bgs }, v); return url ? [{ v, url }] : []; }) : [];
  const spots = useBrightSpots(used.map((u) => u.url));
  const dim = used.filter((u) => spots[u.url] && blankContrast(spots[u.url]!, shade) < MIN_TEXT_CONTRAST);
  const deeper = Math.max(0, ...dim.map((u) => blankShadeFor(spots[u.url]!)));
  /** 自己排的位置：排位置時用還沒存的，其他分頁用存著的 */
  const placed = view === 'standby' || view === 'welcome' || view === 'intro' ? (editing ? places.place : look.layout[view]) : undefined;
  const free = { place: placed, logo: look.logo, edit: editing ? places.edit : undefined, onBoxes: editing ? places.onBoxes : undefined };
  // 排位置時 QR 與剛報到的人都放出來，才知道會不會疊到
  const qr = { url: editing ? location.origin : null, checkin: 'open' as const };
  const feed = editing ? { ...SAMPLE_FEED, recent: ['王○明', '林○君', '陳○宇', '張○強', '李○宏', '黃○筑'] } : SAMPLE_FEED;
  const person = INTRO_PEOPLE[places.intro];
  // 大預覽演的和舞台是同一個場景；只在看這一頁時才演
  const show = kind && active ? toShow({
    view, own: { texts, layout: placed ? { [view]: placed } : {} }, name: eventName, brand: shown.primary, font: look.font, fontReady, feed: SAMPLE_FEED, recent: feed.recent, qr: view === 'welcome' && showsQr(qr), intro: view === 'intro' ? { id: places.intro, ...person } : null,
    draw: view === 'draw' ? sample : null, photo: scenePhoto({ theme, primary: shown.primary, bg: look.bg, shade }), display: winner, reduced,
  }) : null;
  const canvas = kind && show ? <StageScene kind={kind} show={show} onLive={setPainted} /> : null;
  const live = canvas && painted ? kind : null;
  const sheet: ReactNode = view === 'standby' && !placed
    ? <StandbySheet name={eventName} texts={texts} logo={look.logo} hall={theme === 'roundtable' && !live} scene={canvas} testid="preview-panel" />
    : (
      <div className="stage-sheet">
        {canvas}
        {theme === 'roundtable' && !live && <StageHall seated={0.7} />}
        {!placed && <div className="stage-top">
          <div className="stage-top-left"><span className="stage-tab">{view !== 'standby' && TABS[view]}</span><span className="stage-ev">{topName(view, eventName, texts, rules)(live)}</span></div>
          {look.logo && <div className="stage-meta"><img className="logo-chip" src={look.logo} alt="" /></div>}
        </div>}
        {view === 'standby' ? <FreeStandby {...free} place={placed!} title={texts.title ?? eventName} sub={texts.sub ?? STAGE_TEXTS.sub.was} />
          : view === 'intro' ? <StageIntro key={places.intro} intro={person} photo={person.photo} {...free} />
          : view === 'quiz' ? <StageQuiz view={SAMPLE_QUIZ} skew={0} theme={theme} still />
          : view === 'draw' ? <StageDraw draw={sample} display={winner} cheer={texts.cheer} plain={theme === 'blank'} />
          : view === 'welcome' ? <StageWelcome qr={qr} feed={feed} online title={texts.welcome} {...free} />
            : view === 'winners' ? (
              <div className="stage-panel draw board-winners" data-phase="revealed">
                <div className="stage-card" data-band="得獎" data-stub="none"><div className="card-body"><p className="stage-title" data-size="m">{texts.winners ?? STAGE_TEXTS.winners.was}</p></div></div>
              </div>
            ) : <StageRules lines={part === 'main' ? rules ?? SAMPLE_RULES : rules} title={texts.rules} />}
      </div>
    );
  const phoneStyle = { ...frame(theme, 'system').style, ...(look.bgSmall && theme !== 'blank' ? { backgroundImage: `url("${look.bgSmall}")` } : {}) };

  return (
    <section ref={root} className="card stack" data-testid="look-editor">
      <h2 style={{ margin: 0 }}>外觀 <Help label="外觀說明">{readOnly ? '' : '點預覽上的東西就能改。'}主視覺會套用到舞台、參加者的手機、控台與報到站，文字會自動換成看得清楚的顏色。</Help></h2>
      <div className="seg" role="group" aria-label="要看哪一個畫面">
        {(Object.keys(PARTS) as LookPart[]).map((p) => <button key={p} type="button" data-testid={`look-${p}`} aria-pressed={part === p} onClick={() => onPart(p)}>{PARTS[p]}</button>)}
      </div>
      <div className="studio" data-single={readOnly && part === 'main' ? '' : undefined}>
        {/* 點預覽只是捷徑：同樣的欄位在旁邊都有，鍵盤與報讀軟體不必經過這裡 */}
        <div className="look-preview" data-testid="look-preview" {...themeMark(theme)} data-fonts="system" data-part={part} data-click={readOnly ? undefined : ''} role="group" aria-label="外觀預覽" onClick={jump}>
          <div className="stage-frame" data-testid="preview-stage" data-font={look.font ?? undefined} ref={frameAt} data-edit-place={editing && places.edit ? '' : undefined} {...(editing ? places.stage : {})} data-view={view} data-bg={onPhoto({ theme, bg }) ? '' : undefined} {...frame(theme, fonts)} {...(live && live !== 'box' ? { 'data-theme': live } : {})} data-live={live ?? undefined}
            style={{ ...frame(theme, fonts).style, ...photoStyle({ theme, primary: shown.primary, bg, shade }, kind !== null) }}>
            <span className="stage-marks">{look.trial && <span className="trial-mark">試用</span>}</span>
            {sheet}
            {editing && places.guides.v !== null && <span className="place-guide" data-line="v" style={{ left: `${places.guides.v}%` }} />}
            {editing && places.guides.h !== null && <span className="place-guide" data-line="h" style={{ top: `${places.guides.h}%` }} />}
          </div>
          {fonts === 'system' && <p className="muted" style={{ margin: 0, fontSize: 15 }} data-testid="preview-font-note">舞台會換成主題自己的字型。</p>}
          {(part === 'main' || part === 'rules') && (
            // 和參加者手機頁同一份樣式（packages/ui 的 phone.css）
            <div className="look-phone att" data-testid="preview-phone" {...themeMark(theme)} data-fonts="system" style={phoneStyle}>
              {part === 'main' ? (
                <>
                  <PhoneBand look={look} name={eventName} />
                  <PhonePass name="王小明" table="12" />
                </>
              ) : (
                <div className="card stack prize-won">
                  <p className="prize-hello">恭喜中獎</p>
                  <p className="big prize-name">頭獎</p>
                  <span className="qr-sample" aria-hidden="true">兌獎 QR</span>
                  <p style={{ margin: 0 }}>{claim ? '領獎時請出示這個 QR。' : '請到領獎處出示這個 QR 領獎。'}</p>
                  {claim && <p className="prize-claim" data-edit="claim" data-testid="preview-claim">{claim}</p>}
                </div>
              )}
            </div>
          )}
        </div>

      <div className="stack studio-form">
      <div className="stack" hidden={part !== 'main'}>
      {!readOnly && (
        <>
          <fieldset className="theme-picker" data-testid="theme-picker" disabled={busy}>
            <legend>主題</legend>
            <div className="theme-options">
              {THEMES.map((t) => (
                <label key={t} className="theme-option" data-testid={`theme-${t}`}>
                  <input type="radio" name={`theme-${eventId}`} value={t} checked={theme === t} onChange={() => setTheme(t)} />
                  {sceneOf(t) ? <img style={{ aspectRatio: '16 / 9' }} className="theme-thumb" src={SCENE_THUMBS[sceneOf(t)!]} width={480} height={270} alt="" /> : (
                    <span className="theme-thumb stage-frame" aria-hidden="true" data-view="standby" {...frame(t, 'system')}>
                      <StandbySheet name={eventName} hall={t === 'roundtable'} />
                    </span>
                  )}
                  <span className="theme-name">{named(t)}</span>
                </label>
              ))}
            </div>
          </fieldset>
          {SCENE_OF[theme] && (
            <div className="row">
              <label className="check"><input type="checkbox" checked={!flat} disabled={busy} onChange={(e) => setFlat(!e.target.checked)} data-testid="scene-on" />立體場景</label>
              <Help label="立體場景說明">大螢幕會動的場景。接大螢幕的電腦演不動時，會自動換成平面版；也可以在控台的「設備」關掉。</Help>
            </div>
          )}
          <div className="row">
            <button className="primary" disabled={busy || !themeDirty} onClick={() => void saveTheme()}>儲存主題</button>
            {themeDirty && <span className="muted" role="status" data-testid="theme-unsaved">預覽是「{named(theme)}」，還沒儲存。</span>}
          </div>

          <div className="row">
            <label>主色
              <input type="color" value={shown.primary} disabled={busy} onChange={(e) => { setPicked(e.target.value); setTyped(e.target.value); }} />
            </label>
            <label style={{ flex: '1 1 140px' }}>色碼
              <input
                value={text} maxLength={9} disabled={busy} spellCheck={false} inputMode="text" placeholder="#RRGGBB"
                aria-invalid={normalizeHex(text) === null} aria-describedby={normalizeHex(text) === null ? 'look-color-error' : undefined}
                onChange={(e) => { const v = e.target.value.trim(); setTyped(v); const ok = normalizeHex(v); if (ok) setPicked(ok); }}
              />
            </label>
            <button className="primary" style={{ alignSelf: 'end' }} disabled={busy || !dirty || normalizeHex(text) === null} onClick={() => void save(shown.primary)}>儲存主色</button>
            {look.custom && <button style={{ alignSelf: 'end' }} disabled={busy} onClick={() => void save(null)}>改回預設</button>}
          </div>
          {normalizeHex(text) === null && <p className="error" id="look-color-error" role="alert" style={{ margin: 0 }}>色碼請用 #RRGGBB，例如 {defaultPrimary(theme, kind)}。</p>}

          <div className="fields">
            <div className="stack">
              <label>Logo（PNG、JPEG 或 WebP）
                <input ref={logoInput} data-edit-logo type="file" accept={IMAGE_ACCEPT} disabled={busy} onChange={(e) => pickLogo(e.target.files?.[0])} />
              </label>
              {look.logo && <div className="row"><img className="thumb" src={look.logo} alt="目前的 logo" /><button disabled={busy} onClick={() => void remove('logo')}>移除 logo</button></div>}
            </div>
            <div className="stack" data-testid="look-bg">
              {theme === 'blank' && <strong>背景</strong>}
              {theme === 'blank' && (
                <div className="chips" role="group" aria-label="要換哪一個畫面的背景">
                  <button type="button" aria-pressed={bgView === null} data-testid="bg-all" onClick={() => setBgView(null)}>每個畫面</button>
                  {BG_VIEWS.map((v) => <button key={v} type="button" aria-pressed={bgView === v} data-testid={`bg-${v}`} data-own={look.bgs[v] ? '' : undefined} onClick={() => setBgView(v)}>{BG_VIEW_LABELS[v]}</button>)}
                </div>
              )}
              {theme === 'blank' && bgView ? (
                <>
                  <label>「{BG_VIEW_LABELS[bgView]}」自己的背景（建議 3840×2160 或 1920×1080）
                    <input key={bgView} ref={viewInput} type="file" accept={IMAGE_ACCEPT} disabled={busy} data-testid="bg-view-file" onChange={(e) => pickViewBackground(bgView, e.target.files?.[0])} />
                  </label>
                  {look.bgs[bgView]
                    ? <div className="row"><img className="thumb" src={look.bgs[bgView]} alt={`「${BG_VIEW_LABELS[bgView]}」的背景圖`} /><button disabled={busy} data-testid="bg-view-remove" onClick={() => void remove(`bg_${bgView}`)}>改用共用的那一張</button></div>
                    : <p className="muted" style={{ margin: 0 }}>{look.bg ? '現在用共用的那一張。' : '現在是主色的底。'}</p>}
                </>
              ) : (
                <>
                  <label>背景圖（建議 3840×2160 或 1920×1080）
                    <input ref={bgInput} data-edit-bg type="file" accept={IMAGE_ACCEPT} disabled={busy} onChange={(e) => pickBackground(e.target.files?.[0])} />
                  </label>
                  {look.bg && <div className="row"><img className="thumb" src={look.bgSmall ?? look.bg} alt="目前的背景圖" /><button disabled={busy} onClick={() => void remove('bg')}>移除背景圖</button></div>}
                </>
              )}
              {(look.bg || used.length > 0) && (
                <label>背景上的遮罩
                  <span className="row" style={{ flexWrap: 'nowrap' }}>
                    <span className="muted">淡</span>
                    <input type="range" min={0} max={100} step={5} value={shade} data-testid="look-shade" aria-valuetext={shade === 0 ? (theme === 'blank' ? '不蓋' : '最淡，字剛好看得清楚') : shade === 100 ? '最濃' : `${shade}%`} style={{ flex: '1 1 0', minWidth: 0 }}
                      onChange={(e) => { touching.current = true; setShade(Number(e.target.value)); }} onPointerUp={() => saveShade()} onKeyUp={() => saveShade()} onBlur={() => saveShade()} />
                    <span className="muted">濃</span>
                  </span>
                </label>
              )}
              {dim.length > 0 && (
                <div className="row" role="status" data-testid="bg-dim">
                  <span>{dim.length === BG_VIEWS.length ? '背景太亮，字會看不清楚。' : `${dim.map((u) => `「${BG_VIEW_LABELS[u.v]}」`).join('')}的背景太亮，字會看不清楚。`}</span>
                  <button disabled={busy} data-testid="bg-deepen" onClick={() => { setShade(deeper); saveShade(deeper); }}>自動加深</button>
                </div>
              )}
            </div>
          </div>
          {busy && <p className="muted" role="status" style={{ margin: 0 }}>處理中…</p>}
          {error && <p className="error" role="alert">{error}</p>}
        </>
      )}

      </div>
      <div className="stack" hidden={part !== 'texts'}><StageFontPicker fontReady={fontReady} eventId={eventId} look={look} readOnly={readOnly} onChanged={onChanged} /><StageTextsEditor eventId={eventId} eventName={eventName} look={look} readOnly={readOnly} onChanged={onChanged} onDraft={setTexts} onSpot={setSpot} /></div>
      <div hidden={!editing}>{places.panel}</div>
      <div hidden={part !== 'winner'}><WinnerDisplayEditor eventId={eventId} look={look} readOnly={readOnly} onChanged={onChanged} onDraft={setWinner} /></div>
      <div className="stack" hidden={part !== 'rules'}>
        <DrawRulesEditor eventId={eventId} look={look} claim={claim} active={active && part === 'rules'} readOnly={readOnly} onChanged={onChanged} onDraft={(lines, own) => { if (lines) setRules(lines); setOwnRules(own); }} />
        <ClaimNoteEditor eventId={eventId} look={look} readOnly={readOnly} onChanged={onChanged} onDraft={setClaim} />
      </div>
      </div>
      </div>
    </section>
  );
}
