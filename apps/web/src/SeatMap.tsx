import { createElement, useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactElement } from 'react';
import { SEAT_AISLES, SEAT_COLS_MAX, SEAT_LAYOUTS, SEAT_MARK_SIZE, SEAT_MARKS, SEAT_MARKS_MAX, SEAT_NAME_MAX, SEAT_TABLES_MAX, SEAT_W, seatGaps, seatKey, seatNames, seatOf, seatOverlaps, toSeatMap, type SeatLabel, type SeatLayout, type SeatMap, type SeatMarkKind } from '@fafa/core/seats';
import { addTables, autoSeats, blockCell, cellToward, closeGaps, dropAt, dropTable, hasGaps, insertAt, loosen, moveMark, moveTo, nudge, seatCells, seatSpots, setFree, setHead, setLayout, setRow, swapHeads, tidy, type SeatDrop } from '@fafa/core/seat-plan';
import { WELCOME_RANGE, WELCOME_TIMES, type WelcomeTimes } from '@fafa/core/seat-welcome';
import { seatMapWith } from '@fafa/ui/seat-map';
import '@fafa/ui/seat-map.css';
import { api } from './supabase';
import { useAsync } from './hooks';
import { useUnsaved } from './unsaved';
import { Help } from './Help';

const View = seatMapWith(createElement as unknown as (type: string, props: Record<string, unknown> | null, ...children: unknown[]) => ReactElement);
interface Seats { map: SeatMap | null; locked: boolean; labels: SeatLabel[] }
const SECONDS = [3, 4, 5, 6, 8, 10, 12, 15, 20, 30, 45, 60];
const STEPS: Record<string, [number, number]> = { ArrowLeft: [-10, 0], ArrowRight: [10, 0], ArrowUp: [0, -10], ArrowDown: [0, 10] };
const ARROWS: [string, string, string][] = [['ArrowLeft', '←', '往左'], ['ArrowUp', '↑', '往上'], ['ArrowDown', '↓', '往下'], ['ArrowRight', '→', '往右']];
const clamp = (v: number, lo: number, hi: number) => Math.round(Math.min(hi, Math.max(lo, v)));

/** 座位圖（AC-SEA-01、02、13～17）：填桌數自動排好；拖一桌是互換或插隊，放手就對齊，不會亂。墊著平面圖時才自己擺。 */
export function SeatMapCard({ eventId, total, turn, image, closed }: { eventId: string; /** 名單改過幾次：人數沒變、只換桌次也要重讀 */ turn: number; /** 名單人數：變了就重讀桌次 */ total: number; /** 上傳的平面圖 */ image: string | null; closed: boolean }) {
  const [data, setData] = useState<Seats | null>(null);
  const [map, setMap] = useState<SeatMap | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [count, setCount] = useState('');
  const [fresh, setFresh] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [saved, setSaved] = useState(false);
  const past = useRef<(SeatMap | null)[]>([]);
  const [undos, setUndos] = useState(0);
  const tag = useRef<string | null>(null);
  const drag = useRef<{ id: string; x: number; y: number; at: { x: number; y: number }; moved: boolean } | null>(null);
  /** 正拖著的那一個在哪裡、放手會到哪裡（有排法時，放手才算數） */
  const [live, setLive] = useState<{ id: string; x: number; y: number; drop: SeatDrop | null } | null>(null);
  const [note, setNote] = useState('');
  const canvas = useRef<HTMLDivElement>(null);
  const { error, busy, run } = useAsync();

  const stored = JSON.stringify(data?.map ?? null);
  const dirty = data !== null && JSON.stringify(map) !== stored;
  const editing = useRef(false);
  editing.current = dirty;
  const take = useCallback((d: Seats) => { setData(d); setMap(d.map); past.current = []; setUndos(0); tag.current = null; }, []);
  const load = useCallback(() => run(async () => {
    const d = await api<Seats>(`/events/${eventId}/seats`);
    // 正在排的時候只更新名單上的桌次，不蓋掉還沒存的
    if (editing.current) setData((was) => (was ? { ...was, labels: d.labels } : d)); else take(d);
  }), [eventId, run, take]);
  useEffect(() => { void load(); }, [load, total, turn]);
  const off = closed || !!data?.locked;
  useUnsaved('座位圖', dirty && !off);

  if (!data) {
    return (
      <section className="card stack" data-testid="seat-card">
        <h2 style={{ margin: 0 }}>座位圖</h2>
        {error ? <><p className="error" role="alert" style={{ margin: 0 }}>{error}</p><div className="row"><button disabled={busy} onClick={() => void load()}>再試一次</button></div></> : <p className="muted" role="status" style={{ margin: 0 }}>載入中…</p>}
      </section>
    );
  }
  /** 同一件事連著做（拖一次、連按方向鍵、打字）只算一步 */
  const change = (next: SeatMap | null, what: string | null = null) => {
    if (what === null || what !== tag.current) { past.current = [...past.current.slice(-49), map]; setUndos(past.current.length); }
    tag.current = what;
    setSaved(false); setNote('');
    setMap(next);
  };
  const undo = () => { const was = past.current.pop(); setUndos(past.current.length); tag.current = null; setSaved(false); setNote(''); if (was !== undefined) { setMap(was); setPicked(null); } };
  const known = new Set(data.labels.filter((l) => l.t.trim()).map((l) => seatKey(l.t))).size;
  const n = Number(count || known || 10);
  const okCount = Number.isInteger(n) && n >= 1 && n <= SEAT_TABLES_MAX;
  const arrange = () => { change(autoSeats(seatNames(data.labels, n))); setPicked(null); setFresh(false); };

  const gaps = map ? seatGaps(map, data.labels) : null;
  const bad = map ? seatOverlaps(map) : [];
  const i = picked && map ? Number(picked.slice(1)) : -1;
  const table = picked?.[0] === 't' ? map?.tables[i] : undefined;
  const mark = picked?.[0] === 'm' ? map?.marks[i] : undefined;
  const spot = table ?? mark;
  const plan = map?.plan;
  const at = map && plan ? seatCells(map) : [];
  const spots = map && plan ? seatSpots(map) : [];
  const cell = picked?.[0] === 'c' ? i : -1;
  const mine = table ? at.indexOf(i) : -1;
  const cellName = (c: number) => `第 ${spots[c]!.row + 1} 排第 ${c - spots.findIndex((s) => s.row === spots[c]!.row) + 1} 格`;
  /** 照排法動一下；選著的那一桌跟著走。做不到就說原因，不改 */
  const apply = (next: SeatMap | null, why = '排不下了，桌子會小到看不清楚。', what: string | null = null) => {
    if (!next) { setNote(why); return; }
    change(next, what);
    if (table) { const j = next.tables.findIndex((t) => t.n === table.n); setPicked(j < 0 ? null : `t${j}`); } else if (picked?.[0] === 'c') setPicked(null);
  };
  const twice = table && map ? map.tables.some((t, j) => j !== i && seatKey(t.n) === seatKey(table.n)) : false;
  const valid = map === null || toSeatMap(map) !== null;

  /** 換一個位置；整個圖形都留在畫面裡 */
  const place = (id: string, x: number, y: number, what: string) => {
    if (!map) return;
    const k = Number(id.slice(1));
    if (id[0] === 't') { const r = map.r; change({ ...map, tables: map.tables.map((t, j) => (j === k ? { ...t, x: clamp(x, r, SEAT_W - r), y: clamp(y, r, map.h - r) } : t)) }, what); return; }
    const [w, h] = SEAT_MARK_SIZE[map.marks[k]!.k];
    change({ ...map, marks: map.marks.map((m, j) => (j === k ? { ...m, x: clamp(x, w / 2, SEAT_W - w / 2), y: clamp(y, h / 2, map.h - h / 2) } : m)) }, what);
  };
  const step = (key: string) => {
    const d = STEPS[key];
    if (d && map && plan && spot && picked) {
      const [dx, dy] = d;
      if (mark) { change(moveMark(map, i, mark.x + dx * 5, dy ? (dy < 0 ? 0 : map.h) : mark.y), `step:${picked}`); return; }
      if (plan.free) { apply(nudge(map, i, spot.x + dx / 2, spot.y + dy / 2), '', `step:${picked}`); return; }
      if (table?.head) { const next = swapHeads(map, i, i + (Math.sign(dx + dy))); if (next) apply(next); return; }
      const to = cellToward(map, mine, Math.sign(dx), Math.sign(dy)), next = to < 0 ? null : moveTo(map, i, to);
      if (next) apply(next);
      return;
    }
    if (d && spot && picked) place(picked, spot.x + d[0], spot.y + d[1], `step:${picked}`);
  };
  /** 靠近別桌的同一排、同一列就對齊；不然對到 10 的倍數 */
  const snap = (v: number, id: string, axis: 'x' | 'y') => {
    const near = map!.tables.filter((_, j) => `t${j}` !== id).map((t) => t[axis]).sort((a, b) => Math.abs(a - v) - Math.abs(b - v))[0];
    return near !== undefined && Math.abs(near - v) <= 12 ? near : Math.round(v / 10) * 10;
  };
  const down = (e: PointerEvent<HTMLDivElement>) => {
    const id = (e.target as Element).closest<SVGGElement>('[data-seat]')?.dataset.seat ?? null;
    if (off || busy || e.button !== 0) return;
    setPicked(id);
    const at = id && map && id[0] !== 'c' ? (id[0] === 't' ? map.tables[Number(id.slice(1))] : map.marks[Number(id.slice(1))]) : null;
    if (!id || !at) return;
    drag.current = { id, x: e.clientX, y: e.clientY, at: { x: at.x, y: at.y }, moved: false };
    tag.current = null;
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current, svg = canvas.current?.querySelector('svg');
    if (!d || !svg || !map) return;
    if (!d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 4) return;
    d.moved = true;
    const k = SEAT_W / svg.getBoundingClientRect().width;
    if (map.plan) {
      const x = d.at.x + (e.clientX - d.x) * k, y = d.at.y + (e.clientY - d.y) * k, t = d.id[0] === 't' ? map.tables[Number(d.id.slice(1))] : undefined;
      setLive({ id: d.id, x, y, drop: t && !t.head && !tiny(map, d.id, x, y) ? dropAt(map, x, y) : null });
      return;
    }
    place(d.id, snap(d.at.x + (e.clientX - d.x) * k, d.id, 'x'), snap(d.at.y + (e.clientY - d.y) * k, d.id, 'y'), `drag:${d.id}`);
  };
  /** 自由微調時只挪一點點：不算換位子 */
  const tiny = (m: SeatMap, id: string, x: number, y: number) => { const home = m.plan?.free ? seatSpots(m)[seatCells(m).indexOf(Number(id.slice(1)))] : undefined; return !!home && Math.hypot(home.x - x, home.y - y) <= m.r * 1.1; };
  const cancel = () => { drag.current = null; tag.current = null; setLive(null); };
  const up = () => {
    const l = live;
    cancel();
    if (!l || !map?.plan) return;
    const k = Number(l.id.slice(1));
    if (l.id[0] === 'm') { change(moveMark(map, k, l.x, l.y)); return; }
    const t = map.tables[k];
    if (!t) return;
    const over = t.head ? map.tables.findIndex((o, j) => j !== k && !!o.head && Math.hypot(o.x - l.x, o.y - l.y) <= map.r * 1.2) : -1;
    const next = over >= 0 ? swapHeads(map, k, over) : l.drop ? (l.drop.insert ? insertAt(map, k, l.drop.cell) : moveTo(map, k, l.drop.cell)) : t.head || tiny(map, l.id, l.x, l.y) ? nudge(map, k, l.x, l.y) : null;
    if (next) apply(next);
  };
  const keys = (e: KeyboardEvent<HTMLDivElement>) => { if (!off && !busy && spot && STEPS[e.key]) { e.preventDefault(); step(e.key); } };

  /** 新的一桌放在不會壓到別桌的地方；真的沒位子就放中間 */
  const addTable = (name: string) => {
    if (!map) return;
    if (map.plan) { const next = addTables(map, [name.slice(0, SEAT_NAME_MAX)]); if (!next) { setNote('排不下了，桌子會小到看不清楚。'); return; } change(next); setPicked(`t${next.tables.length - 1}`); return; }
    let at = { x: SEAT_W / 2, y: Math.round(map.h / 2) };
    find: for (let y = map.h - map.r - 10; y >= map.r; y -= map.r) for (let x = map.r + 10; x <= SEAT_W - map.r; x += map.r) {
      if (map.tables.every((t) => Math.hypot(t.x - x, t.y - y) >= map.r * 2.2) && map.marks.every((m) => Math.abs(m.x - x) > SEAT_MARK_SIZE[m.k][0] / 2 + map.r || Math.abs(m.y - y) > SEAT_MARK_SIZE[m.k][1] / 2 + map.r)) { at = { x: Math.round(x), y: Math.round(y) }; break find; }
    }
    change({ ...map, tables: [...map.tables, { n: name.slice(0, SEAT_NAME_MAX), ...at }] });
    setPicked(`t${map.tables.length}`);
  };
  const nextName = () => { for (let k = 1; ; k++) if (map && seatOf(map, String(k)) < 0) return String(k); };
  const addMark = (k: SeatMarkKind) => { if (map) { const next = { ...map, marks: [...map.marks, { k, x: SEAT_W / 2, y: Math.round(map.h / 2) }] }; change(plan ? moveMark(next, map.marks.length, SEAT_W / 2, k === 'stage' ? 0 : map.h) : next); setPicked(`m${map.marks.length}`); } };
  const addMissing = () => {
    if (!map || !gaps) return;
    if (map.plan) { apply(addTables(map, gaps.missing.map((m) => m.t).slice(0, SEAT_TABLES_MAX - map.tables.length))); return; }
    // 一次補好幾桌：在下面多開幾排
    const names = gaps.missing.map((m) => m.t).slice(0, SEAT_TABLES_MAX - map.tables.length), gap = map.r * 2.5, cols = Math.floor(SEAT_W / gap), rows = Math.ceil(names.length / cols);
    const h = Math.min(2000, Math.round(map.h + rows * gap));
    change({ ...map, h, tables: [...map.tables, ...names.map((t, j) => ({ n: t, x: Math.round(gap * ((j % cols) + 0.5)), y: Math.min(h - map.r, Math.round(map.h + gap * (Math.floor(j / cols) + 0.4))) }))] });
  };
  const remove = () => {
    if (!map || !spot) return;
    if (table && plan) { const next = dropTable(map, i); if (next) { change(next); setPicked(null); } return; }
    change(table ? { ...map, tables: map.tables.filter((_, j) => j !== i) } : { ...map, marks: map.marks.filter((_, j) => j !== i) });
    setPicked(null);
  };
  const edit = (patch: { n?: string; head?: boolean }) => map && change({ ...map, tables: map.tables.map((t, j) => { if (j !== i) return t; const { head: was, ...rest } = t; return { ...rest, n: patch.n ?? t.n, ...((patch.head ?? was) ? { head: true as const } : {}) }; }) }, patch.n !== undefined ? `name:${i}` : null);
  /** 用平面圖當底：高度照圖的比例，桌子跟著等比例移 */
  const underlay = (on: boolean) => {
    if (!map) return;
    const { bg: _, ...rest } = map;
    // 收起平面圖：照現在的位置整理成一排一排
    if (!on || !image) { apply(tidy(rest)); return; }
    const pic = new Image();
    pic.onload = () => {
      const h = clamp((SEAT_W * pic.naturalHeight) / pic.naturalWidth, 400, 2000), k = h / map.h;
      change({ ...loosen(rest), bg: true, h, tables: map.tables.map((t) => ({ ...t, y: clamp(t.y * k, 0, h) })), marks: map.marks.map((m) => ({ ...m, y: clamp(m.y * k, 0, h) })) });
    };
    pic.src = image;
  };
  const save = (next: SeatMap | null) => run(async () => {
    take(await api<Seats>(`/events/${eventId}/seats`, { method: 'PUT', body: JSON.stringify({ map: next, was: data.map }) }));
    setPicked(null); setRemoving(false); setSaved(true);
  });

  const times: WelcomeTimes = map?.show ?? WELCOME_TIMES;
  const showFor = (show: WelcomeTimes) => map && change({ ...map, show }, 'show');
  // 拖的時候畫在手指下面，放手才真的換
  const shown = map && live ? { ...map, tables: map.tables.map((t, j) => (live.id === `t${j}` ? { ...t, x: Math.round(live.x), y: Math.round(live.y) } : t)), marks: map.marks.map((m, j) => (live.id === `m${j}` ? { ...m, x: Math.round(live.x), y: Math.round(live.y) } : m)) } : map;

  const form = (
    <form className="row" onSubmit={(e) => { e.preventDefault(); if (okCount) arrange(); }}>
      <label style={{ flex: '0 1 160px' }}>幾桌
        <input type="number" inputMode="numeric" min={1} max={SEAT_TABLES_MAX} value={count} placeholder={String(known || 10)} onChange={(e) => setCount(e.target.value)} data-testid="seat-count" />
      </label>
      <button className={map ? undefined : 'primary'} disabled={busy || !okCount} data-testid="seat-auto">自動排好</button>
      {map && <button type="button" onClick={() => setFresh(false)}>先不要</button>}
    </form>
  );
  return (
    <section className="card stack" data-testid="seat-card" data-dirty={dirty || undefined}>
      <h2 style={{ margin: 0 }}>座位圖 <Help label="座位圖說明">填桌數先自動排好。把一桌拖到另一桌上會互換，拖到兩桌中間會插進去，放手就對齊。賓客報到後，手機上會亮起自己那一桌；看不到別人坐哪裡。桌名要和名單的「桌次」一樣，「3」和「第 3 桌」算同一桌。</Help></h2>
      {data.locked && <p className="muted" style={{ margin: 0 }}>彩排用的是正式活動的座位圖，請回到正式活動修改。</p>}
      {!map && (off ? <p className="muted" style={{ margin: 0 }}>沒有排座位圖。</p> : form)}
      {map && (
        <div className="seat-edit">
          <div className="stack seat-board">
          <div ref={canvas} className="seat-canvas" tabIndex={off ? -1 : 0} role="group" aria-label="座位圖，選一個之後用方向鍵移動" data-plan={plan?.k} data-testid="seat-canvas" data-off={off || undefined}
            onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={cancel} onKeyDown={keys}>
            <View map={shown!} image={image} label={`會場座位圖，${map.tables.length} 桌`} picked={picked} bad={live ? [] : bad.flat()} drop={live?.drop ?? null}
              slots={off ? [] : spots.flatMap((s, c) => (at[c] === -1 ? [{ i: c, x: s.x, y: s.y, off: plan!.cells[c] === 'x' }] : []))} />
          </div>
          {/* 用鍵盤移桌的人看不到圖：唸出現在在第幾排第幾格 */}
          <p className="sr-only" role="status" data-testid="seat-said">{table && mine >= 0 && spots[mine] ? `${table.n}，${cellName(mine)}` : ''}</p>
          {plan && !off && (
            <div className="stack" role="group" aria-label="排法" data-testid="seat-plan">
              <div className="seat-choice"><span>排法</span>{(Object.keys(SEAT_LAYOUTS) as SeatLayout[]).map((k) => <button key={k} type="button" aria-pressed={plan.k === k} disabled={busy} onClick={() => plan.k !== k && apply(setLayout(map, { k }))} data-testid={`seat-layout-${k}`}>{SEAT_LAYOUTS[k]}</button>)}</div>
              <div className="seat-choice"><span>走道</span>{SEAT_AISLES.map((name, a) => <button key={name} type="button" aria-pressed={plan.a === a} disabled={busy} onClick={() => plan.a !== a && apply(setLayout(map, { a: a as 0 | 1 | 2 }))} data-testid={`seat-aisle-${a}`}>{name}</button>)}</div>
              <details>
                <summary>每排幾桌</summary>
                <ol className="seat-rows">
                  {plan.rows.map((n, r) => (
                    <li key={r}><span>第 {r + 1} 排</span>
                      <button type="button" aria-label={`第 ${r + 1} 排少一桌`} disabled={busy || n <= 1} onClick={() => apply(setRow(map, r, n - 1), undefined, `row:${r}`)} data-testid={`seat-row-less-${r}`}>−</button>
                      <output>{n}</output>
                      <button type="button" aria-label={`第 ${r + 1} 排多一桌`} disabled={busy || n >= SEAT_COLS_MAX} onClick={() => apply(setRow(map, r, n + 1), undefined, `row:${r}`)} data-testid={`seat-row-more-${r}`}>＋</button>
                    </li>
                  ))}
                </ol>
              </details>
              <div className="row">
                <label className="check"><input type="checkbox" checked={!!plan.free} disabled={busy} onChange={(e) => apply(setFree(map, e.target.checked))} data-testid="seat-free" />自由微調</label>
                {plan.free && <button type="button" disabled={busy} onClick={() => apply(tidy(map))} data-testid="seat-tidy">整理對齊</button>}
                {hasGaps(map) && <button type="button" disabled={busy} onClick={() => apply(closeGaps(map))} data-testid="seat-close">補滿空格</button>}
              </div>
            </div>
          )}
          {note && <p className="error" role="alert" style={{ margin: 0 }} data-testid="seat-note">{note}</p>}
          </div>
          <div className="stack seat-side">
            {gaps!.missing.length > 0 && (
              <div className="warn stack" role="status" data-testid="seat-missing">
                <p style={{ margin: 0 }}><strong>名單上有、圖上沒有：</strong>{gaps!.missing.slice(0, 12).map((m) => `${m.t}（${m.n} 人）`).join('、')}{gaps!.missing.length > 12 && `，還有 ${gaps!.missing.length - 12} 個`}</p>
                {!off && map.tables.length < SEAT_TABLES_MAX && <div className="row"><button disabled={busy} onClick={addMissing} data-testid="seat-add-missing">全部加到圖上</button></div>}
              </div>
            )}
            {gaps!.none > 0 && <p className="muted" style={{ margin: 0 }} data-testid="seat-none">{gaps!.none} 人還沒填桌次，手機會請他們洽報到台。</p>}
            {bad.length > 0 && <p className="error" role="status" style={{ margin: 0 }} data-testid="seat-overlap">{bad.slice(0, 3).map(([a, b]) => `「${map.tables[a]!.n}」和「${map.tables[b]!.n}」`).join('、')}疊在一起了。</p>}
            {!off && <>
              <label>要調哪一個
                <select value={picked ?? ''} disabled={busy} onChange={(e) => setPicked(e.target.value || null)} data-testid="seat-pick">
                  <option value="">點圖上的桌子，或在這裡選</option>
                  {map.tables.map((t, j) => <option key={`t${j}`} value={`t${j}`}>{t.n || '（沒有名字）'}</option>)}
                  {spots.flatMap((_, c) => (at[c] === -1 ? [<option key={`c${c}`} value={`c${c}`}>{cellName(c)}（{plan!.cells[c] === 'x' ? '不放桌子' : '空著'}）</option>] : []))}
                  {map.marks.map((m, j) => <option key={`m${j}`} value={`m${j}`}>{SEAT_MARKS[m.k]}</option>)}
                </select>
              </label>
              {cell >= 0 && spots[cell] && (
                <div className="stack seat-picked" data-testid="seat-cell">
                  {plan!.cells[cell] !== 'x' && <label>{cellName(cell)}，把哪一桌移過來<select value="" disabled={busy} onChange={(e) => apply(moveTo(map, Number(e.target.value), cell))} data-testid="seat-fill"><option value="">選一桌</option>{at.filter((t) => t >= 0).map((t) => <option key={t} value={t}>{map.tables[t]!.n}</option>)}</select></label>}
                  <label className="check"><input type="checkbox" checked={plan!.cells[cell] === 'x'} disabled={busy} onChange={(e) => { const next = blockCell(map, cell, e.target.checked); if (next) { change(next); if (cell >= next.plan!.cells.length) setPicked(null); } }} data-testid="seat-block" />這格不放桌子</label>
                </div>
              )}
              {spot && (
                <div className="stack seat-picked" data-testid="seat-picked">
                  {table && <label>桌名<input value={table.n} maxLength={SEAT_NAME_MAX} disabled={busy} aria-invalid={twice || !table.n.trim()} onChange={(e) => edit({ n: e.target.value })} data-testid="seat-name" /></label>}
                  {twice && <p className="error" role="alert" style={{ margin: 0 }}>已經有這一桌了，請換一個名字。</p>}
                  {table && !table.n.trim() && <p className="error" role="alert" style={{ margin: 0 }}>桌名不能空白。</p>}
                  <div className="row">
                    {table && <label className="check"><input type="checkbox" checked={!!table.head} disabled={busy} onChange={(e) => (plan ? apply(setHead(map, i, e.target.checked)) : edit({ head: e.target.checked }))} data-testid="seat-head" />主桌</label>}
                    {ARROWS.map(([k, sign, name]) => <button key={k} type="button" className="arrow" aria-label={`${name}移`} disabled={busy} onClick={() => step(k)}>{sign}</button>)}
                    {(!table || map.tables.length > 1) && <button type="button" disabled={busy} onClick={remove} data-testid="seat-remove">拿掉</button>}
                  </div>
                  {plan && table && (() => {
                    const others = map.tables.flatMap((t, j) => (j !== i && !!t.head === !!table.head ? [j] : []));
                    return (
                      <div className="row">
                        {others.length > 0 && <label style={{ flex: '1 1 150px' }}>和哪一桌互換<select value="" disabled={busy} onChange={(e) => { const j = Number(e.target.value); apply(table.head ? swapHeads(map, i, j) : moveTo(map, i, at.indexOf(j))); }} data-testid="seat-swap"><option value="">選一桌</option>{others.map((j) => <option key={j} value={j}>{map.tables[j]!.n}</option>)}</select></label>}
                        {mine >= 0 && <button type="button" disabled={busy} onClick={() => apply(blockCell(map, mine, true))} data-testid="seat-block-here">這格不放桌子</button>}
                      </div>
                    );
                  })()}
                </div>
              )}
              <div className="chips" role="group" aria-label="加到圖上">
                <button type="button" disabled={busy || map.tables.length >= SEAT_TABLES_MAX} onClick={() => addTable(nextName())} data-testid="seat-add">＋ 一桌</button>
                {(Object.keys(SEAT_MARKS) as SeatMarkKind[]).map((k) => <button key={k} type="button" disabled={busy || map.marks.length >= SEAT_MARKS_MAX} onClick={() => addMark(k)} data-testid={`seat-mark-${k}`}>＋ {SEAT_MARKS[k]}</button>)}
              </div>
              {!plan && <label>桌子大小<input type="range" min={20} max={80} value={Math.min(80, map.r)} disabled={busy} onChange={(e) => change({ ...map, r: Number(e.target.value) }, 'size')} data-testid="seat-size" /></label>}
              {(image || map.bg) && <label className="check"><input type="checkbox" checked={!!map.bg} disabled={busy || (!image && !map.bg)} onChange={(e) => underlay(e.target.checked)} data-testid="seat-bg" />用會場平面圖墊在下面</label>}
              <label className="check"><input type="checkbox" checked={!!map.on} disabled={busy || (!map.on && gaps!.missing.length > 0)} onChange={(e) => { const { on: _, ...rest } = map; change(e.target.checked ? { ...rest, on: true } : rest); }} data-testid="seat-on" />排好了，給賓客看</label>
              <fieldset className="seat-picked stack" disabled={busy} data-testid="seat-show">
                <legend>大螢幕歡迎 <Help label="大螢幕歡迎說明">勾了「給賓客看」之後，大螢幕的歡迎牆會換成整張座位圖：剛報到的人名字放大，那一桌亮起來。主桌排到下一位、停久一點。名字怎麼寫在「自助報到與歡迎牆」選；名單的「上大螢幕」填否的人不會播。</Help></legend>
                <label className="check"><input type="checkbox" checked={!times.off} onChange={(e) => showFor(e.target.checked ? { s: times.s, h: times.h } : { ...times, off: true })} data-testid="seat-show-on" />剛報到的人一位一位歡迎</label>
                {!times.off && <div className="row">
                  {([['s', '一般幾秒'], ['h', '主桌幾秒']] as const).map(([k, name]) => (
                    <label key={k} style={{ flex: '1 1 100px' }}>{name}<select value={times[k]} onChange={(e) => showFor({ ...times, [k]: Number(e.target.value) })} data-testid={`seat-show-${k}`}>{SECONDS.filter((n) => n <= WELCOME_RANGE[k][1]).map((n) => <option key={n} value={n}>{n} 秒</option>)}</select></label>
                  ))}
                </div>}
              </fieldset>
              {fresh ? form : (
                <div className="row">
                  <button className="primary" disabled={busy || !dirty || !valid || (!!map.on && gaps!.missing.length > 0)} onClick={() => void save(map)} data-testid="seat-save">儲存座位圖</button>
                  <button disabled={busy || undos === 0} onClick={undo} data-testid="seat-undo">上一步</button>
                  <button disabled={busy} onClick={() => setFresh(true)} data-testid="seat-again">重新排</button>
                  {data.map && <a className="btn" href={`/app/seats/${eventId}`} target="_blank" rel="noopener" data-testid="seat-print">列印入口座位圖</a>}
                  {data.map && !removing && <button disabled={busy} onClick={() => setRemoving(true)} data-testid="seat-delete">移除座位圖</button>}
                </div>
              )}
              {dirty && <span className="muted" role="status">還沒儲存。</span>}
              {removing && (
                <div className="row" role="group" aria-label="確認移除座位圖">
                  <span>移除後，手機只顯示桌次。</span>
                  <button className="danger" disabled={busy} onClick={() => void save(null)} data-testid="seat-delete-yes">確定移除</button>
                  <button disabled={busy} onClick={() => setRemoving(false)}>取消</button>
                </div>
              )}
            </>}
          </div>
        </div>
      )}
      {!dirty && saved && <p className="notice" role="status" style={{ margin: 0 }}>{map ? (map.on ? '已儲存，賓客看得到了。' : '已儲存。勾「排好了，給賓客看」再存一次，手機才會顯示。') : '已移除。'}</p>}
      {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
    </section>
  );
}
