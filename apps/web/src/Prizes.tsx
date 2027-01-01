import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { AUTO_REVEAL_MAX, AUTO_REVEAL_MIN, CATEGORY_LABELS, DEFAULT_RULES, PRIZE_TYPES, prizeRulesText, VALUE_BASES, type Category, type PublicLook, type PrizeRules } from '@fafa/core';
import { ApiError, api, upload } from './supabase';
import { useAsync, useQuietReload } from './hooks';
import { okToLeave, useUnsaved } from './unsaved';
import { IMAGE_ACCEPT, makePrizeImage } from '@fafa/ui/image';
import { Help } from './Help';
import { useReorder } from '@fafa/ui/reorder';
import { PrizePreview, useEligible } from './Previews';

interface Prize {
  id: string; name: string; quantity: number; perDraw: number; provider: string | null; value: number | null;
  /** 清冊用（選填）：獎品類型、價值依據 */
  type: string | null; basis: string | null;
  animation: string; rules: PrizeRules; image: string | null; drawn: number; rounds: number; eligible: number | null; version: number;
  /** bonus：現場加碼時在控台新增的 */
  kind: 'normal' | 'bonus';
  /** 開始後幾秒自動揭曉；null 是手動 */
  autoReveal: number | null;
}
interface PrizeList { pending: boolean; departments: string[]; tags: string[]; prizes: Prize[] }
interface Draft { id: string | null; version: number | null; name: string; quantity: string; perDraw: string; provider: string; value: string; type: string; basis: string; animation: string; rules: PrizeRules; kind: Prize['kind']; autoReveal: number | null }

/** 舞台動畫（AC-DRW-08）：每個獎項各自選。 */
export const ANIMATION_LABELS: Record<string, string> = { slot: '拉霸', cards: '翻牌牆', balls: '彩球機' };

const EMPTY: Draft = { id: null, version: null, name: '', quantity: '1', perDraw: '1', provider: '', value: '', type: '', basis: '', animation: 'slot', rules: DEFAULT_RULES, kind: 'normal', autoReveal: null };
/** 自動揭曉可以選的秒數 */
const AUTO_SECONDS = Array.from({ length: AUTO_REVEAL_MAX - AUTO_REVEAL_MIN + 1 }, (_, i) => AUTO_REVEAL_MIN + i);
/** 比有沒有改過用：勾掉再勾回來，順序不同不算改過 */
const sameText = (d: Draft | null): string => JSON.stringify(d, (_, v: unknown) => (Array.isArray(v) ? [...v].sort() : v));
const toggle = <T,>(list: T[], item: T): T[] => (list.includes(item) ? list.filter((x) => x !== item) : [...list, item]);

/**
 * 獎項設定（AC-DRW-03）：名稱、圖片、數量、每次抽幾位、提供者、價值、資格。
 * 「符合人數」是照現在的名單與報到狀況算的；有一輪抽獎還沒揭曉時不顯示。
 */
export function PrizesPanel({ eventId, eventName, look, closed, refresh, focus }: { eventId: string; eventName: string; look: PublicLook; closed: boolean; refresh?: number; /** 控台從流程點過來的那一個：直接打開它來改 */ focus?: { n: number; id: string } | null }) {
  const [data, setData] = useState<PrizeList | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  /** 表單剛打開時的內容：和現在的比，才知道有沒有改過 */
  const [opened, setOpened] = useState<Draft | null>(null);
  /** 存的時候發現別人先改過：要看得到最新的清單 */
  const [clash, setClash] = useState(false);
  const begin = (d: Draft) => { setOpened(d); setDraft(d); setClash(false); };
  useUnsaved('獎項', draft !== null && sameText(draft) !== sameText(opened));
  const [removing, setRemoving] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const { error, busy, run } = useAsync();
  const fileInput = useRef<HTMLInputElement>(null);
  const imageFor = useRef<string | null>(null);
  const formRef = useRef<HTMLFormElement>(null);

  const load = useCallback(() => run(async () => setData(await api<PrizeList>(`/events/${eventId}/prizes`))), [eventId, run]);
  useEffect(() => { void load(); }, [load]);
  // 名單變了（匯入、復原、改資料）：安靜地重讀一次，符合人數與部門、標籤的選項才會是新的。填到一半的表單不動。
  useQuietReload<PrizeList | null>(refresh, data, () => api<PrizeList>(`/events/${eventId}/prizes`), setData);
  useEffect(() => { if (draft) formRef.current?.scrollIntoView({ block: 'nearest' }); }, [draft?.id, draft === null]);
  // 打開表單：焦點到第一欄，不用 Tab 過其他獎項的按鈕才進得了表單（觸控的不聚焦，免得鍵盤彈出來把畫面推走）
  useEffect(() => { if (draft && !matchMedia('(pointer: coarse)').matches) formRef.current?.querySelector('input')?.focus({ preventScroll: true }); }, [draft?.id, draft === null]);
  // 關掉表單（儲存、取消、Esc）：焦點回到打開它的那一顆。存的時候按鈕還按不動，等處理完；這段時間點了別的地方就不動
  const opener = useRef<string | null>(null);
  useEffect(() => {
    if (draft) { opener.current = draft.id ?? 'new'; return; }
    if (!opener.current || busy) return;
    if (document.activeElement === document.body) document.querySelector<HTMLElement>(`[data-prize-edit="${opener.current}"]`)?.focus({ preventScroll: true });
    opener.current = null;
  }, [draft?.id, draft === null, busy]);

  const edit = (p: Prize) => { if (!okToLeave('獎項')) return; setNotice(''); setRemoving(null); begin({ id: p.id, version: p.version, name: p.name, quantity: String(p.quantity), perDraw: String(p.perDraw), provider: p.provider ?? '', value: p.value === null ? '' : String(p.value), type: p.type ?? '', basis: p.basis ?? '', animation: p.animation, rules: p.rules, kind: p.kind, autoReveal: p.autoReveal }); };
  // 流程點了哪一個就打開哪一個：清單讀到之後才開得了；同一下只開一次
  const went = useRef(0), asked = useRef(0);
  useEffect(() => {
    // 正在存：等存完再開，不然會被存完那一下關掉
    if (!focus || !data || busy || went.current === focus.n) return;
    const p = data.prizes.find((x) => x.id === focus.id);
    // 別人剛加的：先重讀一次再找
    if (!p && asked.current !== focus.n) { asked.current = focus.n; void load(); return; }
    went.current = focus.n;
    if (p && !closed && draft?.id !== p.id) edit(p);
  }, [focus?.n, data, busy]);
  const prizes = data?.prizes ?? [];
  /** 抽過的：公布過的內容與資格不能再改（AC-ONE-09）；伺服器也會擋 */
  const fixed = (p: Prize) => p.rounds > 0 && !look.rehearsal;
  const lockedOne = prizes.find((p) => p.id === draft?.id && fixed(p));
  const locked = lockedOne !== undefined;
  /** 控台上一次只看一個：表單開著時清單收起來 */
  const alone = focus !== undefined && draft !== null && !clash;
  const setRules = (patch: Partial<PrizeRules>) => setDraft((d) => (d ? { ...d, rules: { ...d.rules, ...patch } } : d));

  function save(e: FormEvent) {
    e.preventDefault();
    if (!draft) return;
    void run(async () => {
      const body = JSON.stringify({
        name: draft.name, quantity: Number(draft.quantity), perDraw: Number(draft.perDraw), provider: draft.provider,
        value: draft.value.trim() === '' ? null : Number(draft.value), type: draft.type || null, basis: draft.basis || null, animation: draft.animation, rules: draft.rules,
        // 現場加碼的獎項一律手動揭曉，不送這個欄位
        ...(draft.kind === 'normal' ? { autoReveal: draft.autoReveal } : {}),
        ...(draft.id ? { version: draft.version } : {}),
      });
      try {
        setData(draft.id
          ? await api<PrizeList>(`/events/${eventId}/prizes/${draft.id}`, { method: 'PUT', body })
          : await api<PrizeList>(`/events/${eventId}/prizes`, { method: 'POST', body }));
      } catch (e) {
        if (!(e instanceof ApiError) || e.code !== 'prize_changed' || !draft.id) throw e;
        // 別人先改過了：不覆蓋。把清單換成最新的，表單留著；看過上面最新的內容後再按一次才會存
        const latest = await api<PrizeList>(`/events/${eventId}/prizes`);
        setData(latest);
        const now = latest.prizes.find((p) => p.id === draft.id);
        if (!now) { setDraft(null); throw new Error('這個獎項已經被別人刪除了。'); }
        setDraft({ ...draft, version: now.version });
        setClash(true);
        throw new Error('這個獎項剛剛被別人改過，還沒有儲存。上面的清單已經是最新的內容；確認你填的沒問題後，再按一次「儲存獎項」。');
      }
      setNotice(draft.id ? '已儲存。' : `已新增「${draft.name.trim()}」。`);
      setDraft(null);
    });
  }

  const reorder = (ids: string[]) => void run(async () => {
    const before = data!;
    // 先照新的順序顯示，存不成再換回來
    setData({ ...before, prizes: ids.map((id) => before.prizes.find((p) => p.id === id)!) });
    try {
      setData(await api<PrizeList>(`/events/${eventId}/prizes/order`, { method: 'PUT', body: JSON.stringify({ ids }) }));
    } catch (e) {
      setData(before);
      throw e;
    }
  });
  const move = (index: number, by: -1 | 1) => {
    const ids = data!.prizes.map((p) => p.id);
    const j = index + by;
    [ids[index], ids[j]] = [ids[j]!, ids[index]!];
    reorder(ids);
  };

  const pickImage = (prizeId: string) => { imageFor.current = prizeId; fileInput.current?.click(); };
  const onFile = (file: File | undefined) => {
    const prizeId = imageFor.current;
    if (!file || !prizeId) return;
    void run(async () => {
      try { setData(await upload<PrizeList>(`/events/${eventId}/prizes/${prizeId}/image`, await makePrizeImage(file))); } finally { if (fileInput.current) fileInput.current.value = ''; }
    });
  };

  const drag = useReorder(prizes.map((p) => p.id), reorder);
  const eligible = useEligible(eventId, draft?.rules ?? null, draft?.id ?? null, refresh);
  // 抽過幾位就只剩幾位：這一輪最多抽剩下的
  const thisRound = draft ? Math.min(Number(draft.perDraw) || 1, Math.max(0, (Number(draft.quantity) || 1) - (prizes.find((p) => p.id === draft.id)?.drawn ?? 0))) : 0;
  return (
    <section className="card stack" data-testid="prizes-panel">
      <h2 style={{ margin: 0 }}>獎項（{prizes.length} 個）<Help label="獎項說明">活動當天從控台照這個順序抽，每個獎項可以分幾輪抽完。得獎者在按下「開始」的當下由系統抽出，沒有任何方式能事先指定。</Help></h2>
      {data?.pending && <p className="notice" role="status" style={{ margin: 0 }}>有一輪抽獎還沒揭曉，這段時間不顯示符合人數。</p>}
      <input ref={fileInput} type="file" accept={IMAGE_ACCEPT} hidden onChange={(e) => onFile(e.target.files?.[0])} />
      {data && prizes.length === 0 && <p className="muted" style={{ margin: 0 }}>還沒有獎項。</p>}
      {prizes.length > 0 && !alone && (
        <ul className="prize-list" data-testid="prize-list" data-reorder="">
          {prizes.map((p, i) => (
            <li key={p.id} data-testid="prize-row" {...drag.item(p.id)}>
              <div className="prize-head">
                {!closed && prizes.length > 1 && !busy && drag.grip(p.id)}
                {p.image && <img className="thumb" src={p.image} alt="" />}
                <div className="prize-text">
                  <strong>{p.name}{p.kind === 'bonus' && <span className="tag" data-testid="prize-bonus">加碼</span>}</strong>
                  <span>共 {p.quantity} 個，每次抽 {p.perDraw} 位・{ANIMATION_LABELS[p.animation] ?? '拉霸'}{p.autoReveal ? `・開始後 ${p.autoReveal} 秒自動揭曉` : ''}{p.drawn > 0 ? `；已抽出 ${p.drawn} 位` : ''}</span>
                  {(p.provider || p.value !== null) && <span className="muted">{[p.provider && `提供：${p.provider}`, p.value !== null && `價值 ${p.value.toLocaleString('zh-TW')} 元`].filter(Boolean).join('・')}</span>}
                  {(p.type || p.basis) && <span className="muted">{[p.type && PRIZE_TYPES[p.type], p.basis && `依${VALUE_BASES[p.basis]}金額`].filter(Boolean).join('・')}</span>}
                  <span className="muted">{prizeRulesText(p.rules)}</span>
                  {p.eligible !== null && <span data-testid="prize-eligible">現在符合資格：<strong>{p.eligible}</strong> 人{p.eligible < Math.min(p.perDraw, p.quantity - p.drawn) ? '（比這一輪要抽的人數少）' : ''}</span>}
                </div>
              </div>
              {!closed && (removing === p.id ? (
                <div className="warn stack">
                  <span>確定刪除「{p.name}」？</span>
                  <div className="row">
                    <button className="danger" disabled={busy} onClick={() => void run(async () => { setData(await api<PrizeList>(`/events/${eventId}/prizes/${p.id}`, { method: 'DELETE' })); setRemoving(null); setNotice(`已刪除「${p.name}」。`); })}>確定刪除</button>
                    <button disabled={busy} onClick={() => setRemoving(null)}>先不要</button>
                  </div>
                </div>
              ) : (
                <div className="row">
                  <button data-prize-edit={p.id} disabled={busy} onClick={() => edit(p)} aria-label={`修改 ${p.name}`}>修改</button>
                  {!fixed(p) && <button disabled={busy} onClick={() => pickImage(p.id)} aria-label={`${p.image ? '換圖片' : '上傳圖片'}：${p.name}`}>{p.image ? '換圖片' : '上傳圖片'}</button>}
                  {p.image && !fixed(p) && <button disabled={busy} onClick={() => void run(async () => setData(await api<PrizeList>(`/events/${eventId}/prizes/${p.id}/image`, { method: 'DELETE' })))} aria-label={`移除圖片：${p.name}`}>移除圖片</button>}
                  <button disabled={busy || i === 0} onClick={() => move(i, -1)} aria-label={`${p.name} 往前移`}>↑</button>
                  <button disabled={busy || i === prizes.length - 1} onClick={() => move(i, 1)} aria-label={`${p.name} 往後移`}>↓</button>
                  {p.rounds === 0 && <button disabled={busy} onClick={() => { if (!okToLeave('獎項')) return; setNotice(''); setDraft(null); setRemoving(p.id); }} aria-label={`刪除 ${p.name}`}>刪除</button>}
                </div>
              ))}
            </li>
          ))}
        </ul>
      )}
      {!closed && !draft && <div className="row"><button className="primary" data-prize-edit="new" disabled={busy || prizes.length >= 100} onClick={() => { setNotice(''); setRemoving(null); begin(EMPTY); }}>新增獎項</button></div>}
      {!closed && draft && (
        <form ref={formRef} className="stack prize-form" onSubmit={save} data-testid="prize-form"
          onKeyDown={(e) => { if (e.key === 'Escape' && !e.nativeEvent.isComposing && !busy && okToLeave('獎項')) setDraft(null); }}>
          <h3 style={{ margin: 0 }}>{draft.id ? '修改獎項' : '新增獎項'}</h3>
          {locked && <p className="warn" role="status" style={{ margin: 0 }} data-testid="prize-locked">已經抽過：名稱、圖片、提供者和抽獎資格不能再改，數量只能增加。</p>}
          <div className="with-pv">
          <div className="stack">
          <label>獎項名稱<input value={draft.name} maxLength={60} required disabled={locked} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="例如：頭獎 iPhone" /></label>
          {alone && draft.id && !locked && (() => {
            const p = prizes.find((x) => x.id === draft.id);
            return p && (
              <div className="row">
                {p.image && <img className="thumb" src={p.image} alt="" />}
                <button type="button" disabled={busy} onClick={() => pickImage(p.id)}>{p.image ? '換圖片' : '上傳圖片'}</button>
                {p.image && <button type="button" disabled={busy} onClick={() => void run(async () => setData(await api<PrizeList>(`/events/${eventId}/prizes/${p.id}/image`, { method: 'DELETE' })))}>移除圖片</button>}
              </div>
            );
          })()}
          <div className="fields">
            <label>數量<input type="number" inputMode="numeric" min={lockedOne?.quantity ?? 1} max={5000} required value={draft.quantity} onChange={(e) => setDraft({ ...draft, quantity: e.target.value })} /></label>
            <label>每次抽幾位<input type="number" inputMode="numeric" min={1} max={300} required value={draft.perDraw} onChange={(e) => setDraft({ ...draft, perDraw: e.target.value })} /></label>
            <label>舞台動畫
              <select value={draft.animation} data-testid="prize-animation" onChange={(e) => setDraft({ ...draft, animation: e.target.value })}>
                {Object.entries(ANIMATION_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            </label>
            {draft.kind === 'normal' && (
              <label>揭曉方式
                <select value={draft.autoReveal ?? ''} data-testid="prize-auto-reveal" onChange={(e) => setDraft({ ...draft, autoReveal: e.target.value === '' ? null : Number(e.target.value) })}>
                  <option value="">手動揭曉（在控台按）</option>
                  {AUTO_SECONDS.map((n) => <option key={n} value={n}>開始後 {n} 秒自動揭曉</option>)}
                </select>
              </label>
            )}
          </div>
          {draft.kind === 'normal' && draft.autoReveal !== null && <p className="muted" style={{ margin: 0 }}>控台上隨時可以提早揭曉，或改成手動。</p>}
          <div className="fields">
            <label>提供者（選填）<input value={draft.provider} maxLength={60} disabled={locked} onChange={(e) => setDraft({ ...draft, provider: e.target.value })} placeholder="例如：董事長" /></label>
            <label>價值（元，選填）<input type="number" inputMode="numeric" min={0} max={100000000} value={draft.value} onChange={(e) => setDraft({ ...draft, value: e.target.value })} /></label>
          </div>
          <div className="fields">
            <label>獎品類型（選填）
              <select value={draft.type} onChange={(e) => setDraft({ ...draft, type: e.target.value })}>
                <option value="">沒有選</option>
                {Object.entries(PRIZE_TYPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            </label>
            <label>價值依據（選填）
              <select value={draft.basis} onChange={(e) => setDraft({ ...draft, basis: e.target.value })}>
                <option value="">沒有選</option>
                {Object.entries(VALUE_BASES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            </label>
          </div>
          <fieldset className="stack" disabled={locked}>
            <legend>誰可以抽</legend>
            <label className="check"><input type="checkbox" checked={draft.rules.requireCheckedIn} onChange={(e) => setRules({ requireCheckedIn: e.target.checked })} />要已報到（人在現場）才能抽</label>
            <label className="check"><input type="checkbox" checked={draft.rules.excludeWinners} onChange={(e) => setRules({ excludeWinners: e.target.checked })} />已經中過獎的人不再抽</label>
            <label className="check"><input type="checkbox" checked={draft.rules.requireEligible} onChange={(e) => setRules({ requireEligible: e.target.checked })} />名單上「抽獎資格」是「否」的人不能抽</label>
            <div className="stack">
              <span>身分類別（都不勾＝不限）</span>
              <div className="row prize-options">
                {(Object.keys(CATEGORY_LABELS) as Category[]).map((c) => (
                  <label key={c} className="check"><input type="checkbox" checked={draft.rules.categories.includes(c)} onChange={() => setRules({ categories: toggle(draft.rules.categories, c) })} />{CATEGORY_LABELS[c]}</label>
                ))}
              </div>
            </div>
            {((data?.departments.length ?? 0) > 0 || draft.rules.departments.length > 0) && (
              <div className="stack">
                <span>部門（都不勾＝不限）</span>
                <div className="row prize-options">
                  {[...new Set([...(data?.departments ?? []), ...draft.rules.departments])].map((d) => (
                    <label key={d} className="check"><input type="checkbox" checked={draft.rules.departments.includes(d)} onChange={() => setRules({ departments: toggle(draft.rules.departments, d) })} />{d}</label>
                  ))}
                </div>
              </div>
            )}
            {((data?.tags.length ?? 0) > 0 || draft.rules.tags.length > 0) && (
              <div className="stack">
                <span>標籤（有其中一個就可以；都不勾＝不限）</span>
                <div className="row prize-options">
                  {[...new Set([...(data?.tags ?? []), ...draft.rules.tags])].map((t) => (
                    <label key={t} className="check"><input type="checkbox" checked={draft.rules.tags.includes(t)} onChange={() => setRules({ tags: toggle(draft.rules.tags, t) })} />{t}</label>
                  ))}
                </div>
              </div>
            )}
            <label>年資：這一天（含）以前到職的人才能抽（選填）
              <input type="date" value={draft.rules.hiredOnOrBefore ?? ''} onChange={(e) => setRules({ hiredOnOrBefore: e.target.value || null })} />
            </label>
            {draft.rules.hiredOnOrBefore && <span className="muted">名單上沒有填到職日的人不符合這個條件。</span>}
            <p className="pool" role="status" data-testid="draft-eligible">
              {eligible === null ? '有一輪抽獎還沒揭曉，先不顯示符合人數。' : eligible === undefined ? '符合資格的人數計算中…' : eligible === 'failed' ? '符合人數暫時算不出來，會自動再試。'
                : <><span>現在符合資格 <strong>{eligible}</strong> 人</span>{eligible < thisRound && <span className="warn-text">比這一輪要抽的 {thisRound} 位少</span>}</>}
            </p>
          </fieldset>
          </div>
          <PrizePreview key={draft.id ?? 'new'} look={look} eventName={eventName} eligible={typeof eligible === 'number' ? eligible : null}
            prize={{ name: draft.name, quantity: Number(draft.quantity), perDraw: Number(draft.perDraw), provider: draft.provider, animation: draft.animation, bonus: draft.kind === 'bonus', image: prizes.find((p) => p.id === draft.id)?.image ?? null }} />
          </div>
          <div className="row">
            <button className="primary" disabled={busy}>{draft.id ? '儲存獎項' : '新增這個獎項'}</button>
            <button type="button" disabled={busy} onClick={() => setDraft(null)}>取消</button>
          </div>
        </form>
      )}
      {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
      {notice && <p className="notice" role="status" style={{ margin: 0 }}>{notice}</p>}
    </section>
  );
}
