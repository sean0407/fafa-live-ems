import { useCallback, useEffect, useRef, useState } from 'react';
import { ADDONS, DISCOUNT_LABELS, isListed, LISTED_MAX, ntd, ORG_DISCOUNTS, PRICES_TENTATIVE, quote, type AddonKey, type DiscountKind, type OrgDiscount, type TierKey } from '@fafa/core';
import { Help } from './Help';
import { api } from './supabase';
import { useAsync } from './hooks';

// 開通與付款（AC-PLT-04、AC-PLT-05、AC-PLT-14）：選人數級距與加購 → 匯款 → 回報末五碼 → 平台確認後開通。
// 畫面上的金額只是試算；實際金額由伺服器依價格表算，下單後以訂單上的為準。

interface Tier { key: TierKey; max: number; price: number; open: boolean; label: string }
interface Order {
  id: string; tier: TierKey; people: number; addons: AddonKey[]; base: number; discount: DiscountKind | null; sessionFee: number;
  addonTotal: number; total: number; status: 'pending' | 'reported' | 'paid' | 'cancelled'; last5: string | null; createdAt: string; confirmedAt: string | null;
}
interface Info {
  trial: boolean; status: string; rehearsal: boolean; limit: number | null; usableUntil: string | null; roster: number; orgDiscount: OrgDiscount;
  tiers: Tier[]; orders: Order[]; transfer: { placeholder: boolean; bank: string; bankCode: string; account: string; name: string };
}

const TAIPEI = { timeZone: 'Asia/Taipei' } as const;
/** 使用期限是「第 8 天 00:00」；給人看的寫成前一天 23:59 */
export const lastMinute = (iso: string) => {
  const d = new Date(Date.parse(iso) - 60_000);
  return `${d.toLocaleDateString('zh-TW', { ...TAIPEI, year: 'numeric', month: 'numeric', day: 'numeric' })} 23:59`;
};
/** 單選、勾選：框固定在左邊，文字在右邊換行（窄螢幕不會把框和文字拆成兩行） */
const CHOICE = { minHeight: 44, padding: '10px 0', boxSizing: 'border-box', display: 'flex', alignItems: 'flex-start', gap: 8 } as const;
const addonNames = (keys: readonly string[]) => ADDONS.filter((a) => keys.includes(a.key)).map((a) => a.label).join('、');

/**
 * refreshKey：活動頁的日期、狀態、名單人數。這些變了就重新讀一次（期限、可選級距跟著變）。
 */
export function OrderPanel({ eventId, trial, refreshKey, onActivated }: { eventId: string; /** 活動頁現在當它是試用的 */ trial: boolean; refreshKey: string; onActivated: () => void }) {
  const [info, setInfo] = useState<Info | null>(null);
  const [tier, setTier] = useState<TierKey | ''>('');
  const [addons, setAddons] = useState<AddonKey[]>([]);
  const [last5, setLast5] = useState('');
  const [notice, setNotice] = useState('');
  const [confirmCancel, setConfirmCancel] = useState(false);
  /** 下單前畫面上的試算合計：和伺服器算出來的不同時要提醒（例如剛好跨過早鳥截止） */
  const [quoted, setQuoted] = useState<number | null>(null);
  const { error, busy, run } = useAsync();
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const wasTrial = useRef(trial);

  const fetchInfo = useCallback(async () => {
    const next = await api<Info>(`/events/${eventId}/order`);
    if (!alive.current) return;
    setInfo(next);
    // 平台剛確認收款：活動頁的上限與試用字樣跟著更新
    if (wasTrial.current && !next.trial) onActivated();
    wasTrial.current = next.trial;
  }, [eventId, onActivated]);
  const load = useCallback(() => run(fetchInfo), [run, fetchInfo]);
  useEffect(() => { void load(); }, [load, refreshKey]);
  // 回到這個分頁時重新讀一次：平台可能已經確認收款，或同組織的人剛下了單
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === 'visible') void fetchInfo().catch(() => undefined); };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [fetchInfo]);

  if (!info) {
    return (
      <section className="card stack" data-testid="order-panel">
        <h2 style={{ margin: 0 }}>開通與付款</h2>
        {error ? <><p className="error" role="alert">{error}</p><div className="row"><button onClick={() => void load()}>再試一次</button></div></> : <p className="muted" role="status">載入中…</p>}
      </section>
    );
  }
  if (info.rehearsal) return null;

  const open = info.orders.find((o) => o.status === 'pending' || o.status === 'reported') ?? null;
  const paid = info.orders.find((o) => o.status === 'paid') ?? null;
  const closed = info.status === 'ended' || info.status === 'readonly';
  // 操作成功：重新讀取；讀取失敗要講清楚操作已經完成。
  // 操作失敗（例如別人剛確認或取消了這張訂單）：錯誤留著，畫面也重新讀，才不會停在過時的狀態。
  const act = (fn: () => Promise<string>) => run(async () => {
    setNotice('');
    let msg: string;
    try {
      msg = await fn();
    } catch (e) {
      setConfirmCancel(false);
      await fetchInfo().catch(() => undefined);
      throw e;
    }
    if (!alive.current) return;
    setConfirmCancel(false);
    try {
      await fetchInfo();
      setNotice(msg);
    } catch {
      setInfo(null);
      throw new Error(`${msg}但畫面沒有更新成功，請按「再試一次」或重新整理。`);
    }
  });

  // 已開通
  if (!info.trial) {
    return (
      <section className="card stack" data-testid="order-panel">
        <h2 style={{ margin: 0 }}>開通與付款</h2>
        <p style={{ margin: 0 }} data-testid="order-activated">
          已開通{paid ? `：${info.tiers.find((t) => t.key === paid.tier)?.label ?? paid.tier}，名單上限 ${paid.people.toLocaleString('en-US')} 人（現場新增可以再多 10%）` : ''}。
        </p>
        {info.usableUntil && (
          info.status === 'readonly'
            ? <p className="muted" style={{ margin: 0 }} data-testid="order-expired">使用期限到 {lastMinute(info.usableUntil)}（台北時間）。</p>
            : <p className="muted" style={{ margin: 0 }} data-testid="order-until">可以使用到 {lastMinute(info.usableUntil)}（台北時間），之後只能查看與匯出。</p>
        )}
        {paid && <OrderSummary order={paid} tiers={info.tiers} />}
      </section>
    );
  }

  // 有一張還沒付款的訂單
  if (open) {
    return (
      <section className="card stack" data-testid="order-panel">
        <h2 style={{ margin: 0 }}>開通與付款</h2>
        <OrderSummary order={open} tiers={info.tiers} />
        {quoted !== null && quoted !== open.total && (
          <p className="warn" style={{ margin: 0 }} data-testid="order-price-changed">
            訂單金額是 <strong>{ntd(open.total)}</strong>，和下單前的試算 {ntd(quoted)} 不同（早鳥看伺服器收到訂單的時間，可能剛好過了截止）。請以 {ntd(open.total)} 為準；不同意可以取消重下。
          </p>
        )}
        {closed ? (
          // 活動已結束：這張訂單不能再開通，不要再叫人匯款
          <p className="warn" style={{ margin: 0 }} data-testid="order-closed">活動已經結束，這張訂單不能再開通。{open.status === 'reported' ? '已經匯款的話請與我們聯絡退款。' : '請取消這張訂單。'}</p>
        ) : open.status === 'reported' ? (
          <p className="notice" style={{ margin: 0 }} data-testid="order-reported">已回報匯款帳號末五碼 {open.last5}，等我們確認入帳後就會開通。末五碼填錯可以在下面更正。</p>
        ) : info.transfer.placeholder ? (
          <div className="stack" data-testid="transfer-info">
            <p className="warn" style={{ margin: 0 }} data-testid="transfer-placeholder">正式收款帳戶還沒設定，<strong>請先不要匯款</strong>；設定好之後這裡會顯示匯款帳號。</p>
            <span className="muted">（範例）{info.transfer.bank}（{info.transfer.bankCode}）帳號 {info.transfer.account} 戶名 {info.transfer.name}</span>
          </div>
        ) : (
          <div className="stack" data-testid="transfer-info">
            <strong>請匯款 {ntd(open.total)} 到：</strong>
            <span>{info.transfer.bank}（{info.transfer.bankCode}）</span>
            <span>帳號 {info.transfer.account}</span>
            <span>戶名 {info.transfer.name}</span>
            <span className="muted">匯款後請填你的匯款帳號末五碼，方便我們對帳。</span>
          </div>
        )}
        {!closed && (
          <form className="row" onSubmit={(e) => { e.preventDefault(); void act(async () => {
            await api(`/events/${eventId}/order/${open.id}/report`, { method: 'POST', body: JSON.stringify({ last5 }) });
            setLast5('');
            return open.status === 'reported' ? '末五碼已更正。' : '已回報。';
          }); }}>
            <label className="stack" style={{ gap: 4 }}>
              <span>匯款帳號末五碼</span>
              <input inputMode="numeric" autoComplete="off" maxLength={5} pattern="[0-9０-９]{5}" required value={last5} onChange={(e) => setLast5(e.target.value)} data-testid="order-last5" style={{ width: '8em' }} />
            </label>
            <button className="primary" type="submit" disabled={busy}>{open.status === 'reported' ? '更正末五碼' : '回報匯款'}</button>
          </form>
        )}
        {open.status === 'reported'
          ? <p className="muted" style={{ margin: 0 }}>已經回報匯款，不能自己取消；要改級距或退款請與我們聯絡。</p>
          : !confirmCancel
          ? <div className="row"><button disabled={busy} onClick={() => setConfirmCancel(true)}>取消這張訂單…</button></div>
          : (
            <div className="warn stack" role="alertdialog" aria-label="確認取消訂單">
              <span>取消後要重新下單才能開通。</span>
              <div className="row">
                <button className="danger" disabled={busy} onClick={() => void act(async () => {
                  await api(`/events/${eventId}/order/${open.id}/cancel`, { method: 'POST' });
                  return '訂單已取消。';
                })}>確定取消訂單</button>
                <button disabled={busy} autoFocus onClick={() => setConfirmCancel(false)}>先不要</button>
              </div>
            </div>
          )}
        {error && <p className="error" role="alert">{error}</p>}
        {notice && <p className="notice" role="status">{notice}</p>}
      </section>
    );
  }

  // 試用中：選級距與加購
  const picked = info.tiers.find((t) => t.key === tier && t.open && t.max >= info.roster) ?? null;
  const preview = picked ? quote({ tier: picked.key, addons, orgDiscount: info.orgDiscount, at: Date.now() }) : null;
  const anyOpen = info.tiers.some((t) => t.open);
  return (
    <section className="card stack" data-testid="order-panel">
      <h2 style={{ margin: 0 }}>開通與付款</h2>
      <p style={{ margin: 0 }}>這場活動是<strong>試用</strong>：名單最多 20 人，大螢幕會標示「試用」。開通後名單上限變成購買的人數級距，可以用到活動日後第 7 天。</p>
      {closed && <p className="warn" style={{ margin: 0 }}>活動已經結束，不能再下單。</p>}
      {!closed && (
        <>
          <fieldset className="stack" style={{ border: 0, padding: 0, margin: 0 }}>
            <legend><strong>人數級距</strong>（看名單人數，現在名單 {info.roster} 人）</legend>
            {PRICES_TENTATIVE && <span data-testid="order-tentative">目前是<strong>暫定價格</strong>，加購也是。</span>}
            {info.tiers.map((t) => {
              const small = t.max < info.roster;
              return (
                <label key={t.key} style={{ ...CHOICE, opacity: t.open && !small ? 1 : 0.6 }} data-testid="tier-choice">
                  <input type="radio" name="tier" value={t.key} disabled={!t.open || small} checked={tier === t.key} onChange={() => setTier(t.key)} style={{ flex: 'none', margin: '0.2em 0 0' }} />
                  <span style={{ minWidth: 0 }}>{t.label}｜{!t.open && !isListed(t) ? '客製洽談' : ntd(t.price)}{!t.open ? (isListed(t) ? '（請洽詢）' : '') : small ? '（名單人數已超過）' : ''}</span>
                </label>
              );
            })}
            <span className="muted">超過 {LISTED_MAX} 人是客製洽談；想要還沒開放的級距，也請與我們聯絡。</span>
          </fieldset>
          <fieldset className="stack" style={{ border: 0, padding: 0, margin: 0 }}>
            <legend><strong>加購</strong>（由我們的人員提供服務，下單前請先確認檔期）</legend>
            <span className="muted">以活動進行 3 小時估算。我們的人員要由你加入組織才能協助。</span>
            {ADDONS.map((a) => (
              <div key={a.key} style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
              <label style={{ ...CHOICE, minWidth: 0 }} data-testid="addon-choice">
                <input type="checkbox" checked={addons.includes(a.key)} style={{ flex: 'none', margin: '0.2em 0 0' }}
                  onChange={(e) => setAddons((s) => (e.target.checked ? [...s, a.key] : s.filter((k) => k !== a.key)))} />
                <span style={{ minWidth: 0 }}>{a.label}｜{ntd(a.price)}</span>
              </label>
              <Help label={`${a.short}做什麼`}>{a.note}</Help>
              </div>
            ))}
          </fieldset>
          {info.orgDiscount !== 'none' && <p className="muted" style={{ margin: 0 }}>你的組織適用：{ORG_DISCOUNTS[info.orgDiscount].label}。</p>}
          {preview && (
            <div className="stack" data-testid="order-preview">
              <span>場次費 {ntd(preview.base)}{preview.discount ? ` → ${DISCOUNT_LABELS[preview.discount]} ${ntd(preview.sessionFee)}` : ''}</span>
              {preview.addonTotal > 0 && <span>加購 {ntd(preview.addonTotal)}（不打折）</span>}
              <strong>合計 {ntd(preview.total)}（含稅）</strong>
              <span className="muted">折扣不疊加，取較優惠的一個；早鳥看下單時間。實際金額以下單後的訂單為準。</span>
            </div>
          )}
          {!anyOpen && <p className="muted" style={{ margin: 0 }}>目前還沒有開放自助下單的級距，請與我們聯絡。</p>}
          <p style={{ margin: 0 }} data-testid="order-reschedule">{info.status === 'draft' ? '想保留「免費改期一次」，請先付款開通，再開放報到。' : '這場已經開放報到，付款後不能免費改期。'}</p>
          <div className="row">
            <button className="primary" disabled={busy || !picked} data-testid="order-submit" onClick={() => void act(async () => {
              const total = preview!.total;
              await api(`/events/${eventId}/order`, { method: 'POST', body: JSON.stringify({ tier: picked!.key, addons }) });
              setQuoted(total);
              setTier('');
              setAddons([]);
              return '已下單。';
            })}>下單</button>
          </div>
        </>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="notice" role="status">{notice}</p>}
    </section>
  );
}

function OrderSummary({ order, tiers }: { order: Order; tiers: Tier[] }) {
  return (
    <div className="stack" data-testid="order-summary">
      <span>級距：{tiers.find((t) => t.key === order.tier)?.label ?? order.tier}｜場次費 {ntd(order.base)}
        {order.discount ? `，${DISCOUNT_LABELS[order.discount]} ${ntd(order.sessionFee)}` : ''}</span>
      {order.addons.length > 0 && <span>加購：{addonNames(order.addons)}（{ntd(order.addonTotal)}）</span>}
      <strong data-testid="order-total">合計 {ntd(order.total)}（含稅）</strong>
    </div>
  );
}
