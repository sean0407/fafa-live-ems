import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import {
  LAYOUT_ITEMS, LAYOUT_START, LAYOUT_VIEWS, movePlace, nudge, overlaps, realign, sizeRange, snapTo,
  type Align, type Box, type LayoutView, type Look, type Place, type StageLayout, type ViewLayout,
} from '@fafa/core';
import { boxIn, SOLID } from '@fafa/ui/stage-free';
import { api } from './supabase';
import { useAsync } from './hooks';
import { useUnsaved } from './unsaved';
import { Help } from './Help';

const VIEW_NAMES: Record<LayoutView, string> = { standby: '待機', welcome: '歡迎牆', intro: '出場頁' };
const ALIGNS: [Align, string][] = [['l', '靠左'], ['c', '置中'], ['r', '靠右']];
const STEPS: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
const ARROWS: [string, string, string][] = [['ArrowLeft', '←', '往左'], ['ArrowUp', '↑', '往上'], ['ArrowDown', '↓', '往下'], ['ArrowRight', '→', '往右']];
/** 出場頁換著看的三種樣子：排好的位置每一位共用 */
export const INTRO_SAMPLES = { photo: '有照片', text: '沒照片', long: '名字很長' } as const;
export type IntroSample = keyof typeof INTRO_SAMPLES;

export interface Places {
  view: LayoutView; intro: IntroSample;
  /** 這個畫面自己排的位置；沒有就是照主題 */ place: ViewLayout | undefined; edit: { picked: string; bad: string[] } | undefined;
  onBoxes: (b: Record<string, Box>) => void; guides: { v: number | null; h: number | null };
  stage: { onPointerDown: (e: PointerEvent<HTMLElement>) => void; onPointerMove: (e: PointerEvent<HTMLElement>) => void; onPointerUp: () => void; onPointerCancel: () => void; onKeyDown: (e: KeyboardEvent<HTMLElement>) => void };
  panel: ReactNode;
}

/** 大螢幕自己排位置（AC-CUS-06、07、08）：在預覽上拖，或在旁邊的欄位調。 */
export function usePlaces({ eventId, look, readOnly, onChanged, frame }: { eventId: string; look: Look; readOnly: boolean; onChanged: (l: Look) => void; frame: () => HTMLElement | null }): Places {
  const [layout, setLayout] = useState<StageLayout>(look.layout);
  const [view, setView] = useState<LayoutView>('standby');
  const [intro, setIntro] = useState<IntroSample>('photo');
  const [picked, setPicked] = useState('title');
  const [boxes, setBoxes] = useState<Record<string, Box>>({});
  const [guides, setGuides] = useState<Places['guides']>({ v: null, h: null });
  const past = useRef<StageLayout[]>([]);
  const [undos, setUndos] = useState(0);
  const tag = useRef<string | null>(null);
  const drag = useRef<{ key: string; x: number; y: number; place: Place; box: Box } | null>(null);
  const { error, busy, run } = useAsync();
  const stored = JSON.stringify(look.layout);
  useEffect(() => { setLayout(JSON.parse(stored) as StageLayout); past.current = []; setUndos(0); tag.current = null; }, [stored]);
  const dirty = JSON.stringify(layout) !== stored;
  useUnsaved('大螢幕的位置', dirty && !readOnly);

  const place = layout[view];
  const names: Record<string, string> = LAYOUT_ITEMS[view];
  const shown = Object.keys(names).filter((k) => boxes[k]);
  const at = shown.includes(picked) ? picked : shown[0] ?? Object.keys(names)[0]!;
  /** 疊到的兩塊：疊到 QR、人數、照片的不能存，其他的只提醒 */
  const pairs = !place ? [] : shown.flatMap((a, i) => shown.slice(i + 1).filter((b) => overlaps(boxes[a]!, boxes[b]!)).map((b) => [a, b] as const));
  const solid = pairs.filter((p) => p.some((k) => SOLID.includes(k)));
  /** 每個畫面、每種出場內容上次量的結果：沒在看的那個疊到了，一樣不能存 */
  const [seen, setSeen] = useState<Record<string, { view: LayoutView; name: string; sig: string; bad: boolean }>>({});
  const spot = view === 'intro' ? `intro:${intro}` : view;
  const others = Object.entries(seen).filter(([k, v]) => k !== spot && v.bad && layout[v.view] && JSON.stringify(layout[v.view]) === v.sig).map(([, v]) => v.name);
  const blocked = solid.length > 0 || others.length > 0;
  const measured = (b: Record<string, Box>) => {
    setBoxes((was) => (JSON.stringify(was) === JSON.stringify(b) ? was : b));
    if (!place) return;
    const keys = Object.keys(b), sig = JSON.stringify(place), bad = keys.some((k) => SOLID.includes(k) && keys.some((o) => o !== k && overlaps(b[o]!, b[k]!)));
    setSeen((was) => (was[spot]?.sig === sig && was[spot].bad === bad ? was : { ...was, [spot]: { view, name: view === 'intro' ? `出場頁（${INTRO_SAMPLES[intro]}）` : VIEW_NAMES[view], sig, bad } }));
  };

  /** 換成新的位置；同一件事連著做（拖一次、連按方向鍵）只算一步 */
  const change = (next: StageLayout, what: string | null) => {
    if (what === null || what !== tag.current) { past.current = [...past.current.slice(-49), layout]; setUndos(past.current.length); }
    tag.current = what;
    setLayout(next);
  };
  const put = (key: string, p: Place, what: string | null) => place && change({ ...layout, [view]: { ...place, [key]: p } }, what);
  const undo = () => { const was = past.current.pop(); setUndos(past.current.length); tag.current = null; if (was) setLayout(was); };
  const reset = () => { const { [view]: _, ...rest } = layout; change(rest, null); };
  const step = (key: string, arrow: string, far: boolean) => {
    const p = place?.[key], b = boxes[key], d = STEPS[arrow];
    if (!p || !b || !d) return;
    const k = far ? 5 : 1, m = { l: b.l + d[0] * k, r: b.r + d[0] * k, t: b.t + d[1] * k, b: b.b + d[1] * k }, back = nudge(m);
    put(key, movePlace(p, d[0] * k + back.x, d[1] * k + back.y), `step:${view}:${key}`);
  };
  const save = () => run(async () => {
    onChanged((await api<{ look: Look }>(`/events/${eventId}/look`, { method: 'PUT', body: JSON.stringify({ layout }) })).look);
  });

  const stage: Places['stage'] = {
    onPointerDown(e) {
      const el = (e.target as Element).closest<HTMLElement>('.free-item'), on = frame(), key = el?.dataset.item;
      if (!el || !on || !key || !place?.[key] || readOnly || busy || e.button !== 0) return;
      setPicked(key);
      drag.current = { key, x: e.clientX, y: e.clientY, place: place[key]!, box: boxIn(el, on) };
      tag.current = null;
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    onPointerMove(e) {
      const d = drag.current, on = frame();
      if (!d || !on) return;
      const r = on.getBoundingClientRect(), dx = ((e.clientX - d.x) / r.width) * 100, dy = ((e.clientY - d.y) / r.height) * 100;
      // 只是點一下、手抖一點點不算拖
      if (tag.current === null && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 4) return;
      const moved = { l: d.box.l + dx, r: d.box.r + dx, t: d.box.t + dy, b: d.box.b + dy };
      const snap = snapTo(moved), near = { l: moved.l + snap.x, r: moved.r + snap.x, t: moved.t + snap.y, b: moved.b + snap.y }, back = nudge(near);
      setGuides({ v: back.x ? null : snap.v, h: back.y ? null : snap.h });
      put(d.key, movePlace(d.place, dx + snap.x + back.x, dy + snap.y + back.y), `drag:${view}:${d.key}`);
    },
    onPointerUp() { drag.current = null; tag.current = null; setGuides({ v: null, h: null }); },
    onPointerCancel() { drag.current = null; tag.current = null; setGuides({ v: null, h: null }); },
    onKeyDown(e) {
      const key = (e.target as Element).closest<HTMLElement>('.free-item')?.dataset.item;
      if (!key || readOnly || busy) return;
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setPicked(key); return; }
      if (!STEPS[e.key]) return;
      e.preventDefault();
      setPicked(key);
      step(key, e.key, e.shiftKey);
    },
  };

  const p = place?.[at];
  /** 放大後會超出畫面的話，連位置一起推回來：存的就是看到的 */
  const resize = (s: number) => {
    const b = boxes[at];
    if (!p || !b) return;
    const k = s / p.s, w = (b.r - b.l) * k, h = (b.b - b.t) * k, l = p.a === 'l' ? b.l : p.a === 'r' ? b.r - w : (b.l + b.r - w) / 2, t = (b.t + b.b - h) / 2;
    const back = nudge({ l, r: l + w, t, b: t + h });
    put(at, movePlace({ ...p, s }, back.x, back.y), `size:${view}:${at}`);
  };
  const [lo, hi] = sizeRange(view, at);
  const panel = (
    <section className="stack" data-testid="places-editor">
      <h3 style={{ margin: 0 }}>位置 <Help label="位置說明">在預覽上用滑鼠或手指拖；點一下再按方向鍵可以微調，按住 Shift 移動比較多。靠近中線和邊界會自動對齊。出場頁的排法每一位共用。</Help></h3>
      <div className="chips" role="group" aria-label="要排哪一個畫面">
        {LAYOUT_VIEWS.map((v) => <button key={v} type="button" aria-pressed={view === v} data-testid={`place-${v}`} onClick={() => { if (v === view) return; setView(v); setBoxes({}); setPicked(Object.keys(LAYOUT_ITEMS[v])[0]!); tag.current = null; }}>{VIEW_NAMES[v]}</button>)}
      </div>
      {!readOnly && (
        <div className="row" role="radiogroup" aria-label={`${VIEW_NAMES[view]}怎麼排`}>
          <label className="check"><input type="radio" name={`place-${eventId}`} checked={!place} disabled={busy} onChange={reset} data-testid="place-theme" />照主題排</label>
          <label className="check"><input type="radio" name={`place-${eventId}`} checked={!!place} disabled={busy} onChange={() => { if (!place) change({ ...layout, [view]: LAYOUT_START[view] }, null); }} data-testid="place-own" />自己排</label>
        </div>
      )}
      {view === 'intro' && (
        <div className="chips" role="group" aria-label="用哪一種內容看">
          {(Object.keys(INTRO_SAMPLES) as IntroSample[]).map((s) => <button key={s} type="button" aria-pressed={intro === s} data-testid={`place-sample-${s}`} onClick={() => setIntro(s)}>{INTRO_SAMPLES[s]}</button>)}
        </div>
      )}
      {place && !readOnly && (
        <>
          <div className="chips" role="group" aria-label="要調哪一塊">
            {shown.map((k) => <button key={k} type="button" aria-pressed={at === k} data-testid={`place-item-${k}`} onClick={() => setPicked(k)}>{names[k]}</button>)}
          </div>
          {!look.logo && <p className="muted" style={{ margin: 0 }}>還沒上傳 Logo；上傳後會放在排好的地方。</p>}
          {p && (
            <>
              <label>大小（{p.s}%）
                <input type="range" min={lo} max={hi} step={5} value={p.s} disabled={busy} data-testid="place-size" onChange={(e) => resize(Number(e.target.value))} />
              </label>
              <div className="chips" role="group" aria-label="對齊">
                {ALIGNS.map(([a, name]) => <button key={a} type="button" aria-pressed={p.a === a} disabled={busy} data-testid={`place-align-${a}`} onClick={() => { if (boxes[at]) put(at, realign(p, a, boxes[at]), null); }}>{name}</button>)}
              </div>
              <div className="row" role="group" aria-label={`移動${names[at]}`}>
                {ARROWS.map(([k, sign, name]) => <button key={k} type="button" className="arrow" aria-label={`${name}移`} disabled={busy} data-testid={`place-${k}`} onClick={() => step(at, k, false)}>{sign}</button>)}
              </div>
            </>
          )}
          {solid.length > 0
            ? <p className="error" role="alert" data-testid="place-bad">{solid.map(([a, b]) => `「${names[a]}」和「${names[b]}」疊在一起`).join('；')}，移開才能儲存。</p>
            : pairs.length > 0 && <p className="muted" role="status" data-testid="place-warn">{pairs.map(([a, b]) => `「${names[a]}」和「${names[b]}」疊在一起`).join('；')}。</p>}
        </>
      )}
      {!readOnly && (
        <div className="row">
          <button className="primary" disabled={busy || !dirty || blocked} onClick={() => void save()} data-testid="place-save">儲存位置</button>
          <button disabled={busy || undos === 0} onClick={undo} data-testid="place-undo">上一步</button>
          <button disabled={busy || Object.keys(layout).length === 0} onClick={() => change({}, null)} data-testid="place-reset">全部照主題排</button>
          {dirty && <span className="muted" role="status">還沒儲存。</span>}
        </div>
      )}
      {!readOnly && others.length > 0 && <p className="error" role="alert" data-testid="place-bad-other">{others.join('、')}有東西疊在一起，移開才能儲存。</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
  return { view, intro, place, edit: place && !readOnly ? { picked: at, bad: solid.flat() } : undefined, onBoxes: measured, guides, stage, panel };
}
