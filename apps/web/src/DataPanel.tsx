import { useCallback, useEffect, useState } from 'react';
import { api } from './supabase';
import { useAsync } from './hooks';
import { forgetLocalEvent } from './local-data';
import { Help } from './Help';

// 資料保存與刪除（AC-PLT-06）、支援模式（AC-PLT-07）。

interface Data {
  purgeAt: string; winnersPurgeAt: string; trialDeleteAt: string | null; purgedAt: string | null; winnersPurgedAt: string | null;
  deleteWhole: boolean; canDelete: boolean; canSupport: boolean; supportUntil: string | null;
}

const TAIPEI = { timeZone: 'Asia/Taipei' } as const;
/** 90 天與中獎清冊的刪除時間都是某天 00:00；給人看的寫成前一天（「保存到 X」） */
export const keptUntil = (iso: string) => new Date(Date.parse(iso) - 60_000).toLocaleDateString('zh-TW', { ...TAIPEI, year: 'numeric', month: 'numeric', day: 'numeric' });
const at = (iso: string) => new Date(iso).toLocaleString('zh-TW', { ...TAIPEI, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const WEEK = 7 * 24 * 3600_000;

/** 試用的刪除時間是建立後 30 天的那一刻（不是整天）：寫到分鐘。已經過了的（排程還沒跑到）寫「隨時」。 */
export function trialDeleteText(iso: string): string {
  return Date.parse(iso) <= Date.now()
    ? '試用期已到，沒開通的話隨時會整場刪除'
    : `試用期到 ${at(iso)}（台北時間），沒開通會整場刪除`;
}

/** 到了這個時間重新讀一次（支援模式到期）；超過 24 天的不設（setTimeout 的上限） */
function useReloadAt(iso: string | null, reload: () => void) {
  useEffect(() => {
    if (!iso) return;
    const ms = Date.parse(iso) - Date.now() + 1000;
    if (ms > 2_000_000_000) return;
    const t = setTimeout(reload, Math.max(ms, 0));
    return () => clearTimeout(t);
  }, [iso, reload]);
}

export function DataPanel({ eventId, eventName, refreshKey, onDeleted, onPurged }: {
  eventId: string; eventName: string; refreshKey: string; onDeleted: () => void; onPurged: () => void;
}) {
  const [data, setData] = useState<Data | null>(null);
  const [step, setStep] = useState<'none' | 'list' | 'confirm'>('none');
  const [typed, setTyped] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const { error, busy, run } = useAsync();

  const load = useCallback(() => run(async () => { setData(await api<Data>(`/events/${eventId}/data`)); }), [eventId, run]);
  useEffect(() => { void load(); }, [load, refreshKey]);
  // 別的成員可能改了支援模式；回到這個分頁時重讀
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === 'visible') void load(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [load]);
  const reload = useCallback(() => { void load(); }, [load]);
  useReloadAt(data?.supportUntil ?? null, reload);

  if (!data) return error ? <section className="card"><p className="error" role="alert">{error}</p><button onClick={reload}>重試</button></section> : null;

  const trialSoon = data.trialDeleteAt && Date.parse(data.trialDeleteAt) - Date.now() < WEEK;
  const allGone = !!data.purgedAt && !!data.winnersPurgedAt;
  const remove = () => void run(async () => {
    try {
      const r = await api<{ deleted: boolean; cleared: boolean }>(`/events/${eventId}/delete`, {
        method: 'POST', body: JSON.stringify({ confirmName: typed, whole: data.deleteWhole }),
      });
      setStep('none'); setTyped('');
      // 這台電腦存的活動副本（主視覺、配對）也清掉
      await forgetLocalEvent(eventId);
      if (r.deleted) { onDeleted(); return; }
      setNotice(r.cleared
        ? '名單等個資與中獎清冊的姓名都刪掉了，現場畫面的暫存也清掉了。'
        : '名單等個資與中獎清冊的姓名已經從資料庫刪除。現場畫面的暫存這次沒清到，系統每小時會再清一次。');
      onPurged();
      await load();
    } catch (e) {
      // 範圍變了（例如訂單狀態改變）：重讀，讓主辦重新看一次會刪什麼
      setStep('list'); setTyped('');
      await load();
      throw e;
    }
  });

  return (
    <section className="card stack" data-testid="data-panel">
      <h3 style={{ margin: 0 }}>資料保存與刪除</h3>
      {data.trialDeleteAt && (
        <p className={trialSoon ? 'warn' : 'muted'} style={{ margin: 0 }} data-testid="trial-delete">
          這是試用活動：{trialDeleteText(data.trialDeleteAt)}（名單、獎項、抽獎紀錄、中獎清冊都不留）。下面的保存期限是開通之後才適用。
        </p>
      )}
      {data.purgedAt ? (
        <p style={{ margin: 0 }} data-testid="purged">名單等個資已在 {at(data.purgedAt)} 刪除，這場活動只能查看。</p>
      ) : (
        <p style={{ margin: 0 }}>名單、報到、問答作答等個資保存到 <b>{keptUntil(data.purgeAt)}</b>（活動日後 90 天），之後自動刪除。</p>
      )}
      {data.winnersPurgedAt ? (
        <p className="muted" style={{ margin: 0 }}>中獎清冊的姓名已在 {at(data.winnersPurgedAt)} 刪除，只留獎項、順位與身分類別。</p>
      ) : (
        <p className="muted" style={{ margin: 0 }}>中獎清冊（報稅用）的姓名保存到 {keptUntil(data.winnersPurgeAt)}。需要的話請在這之前匯出。</p>
      )}

      {data.canDelete && !allGone && (
        step === 'none' ? (
          <div className="row"><button onClick={() => { setStep('list'); setNotice(null); }} data-testid="delete-start">提早刪除…</button></div>
        ) : (
          <div className="stack warn" data-testid="delete-confirm">
            {data.deleteWhole ? (
              <p style={{ margin: 0 }}>這場試用活動會<b>整場刪除</b>：名單、獎項、抽獎紀錄、<b>中獎清冊</b>、問答、設定都不留，無法復原。報稅要用的清冊請先匯出。</p>
            ) : (
              <>
                <p style={{ margin: 0 }}>會刪掉（無法復原）：</p>
                <ul style={{ margin: 0, paddingLeft: 20 }}>
                  {!data.purgedAt && <li>參加者名單、報到紀錄、問答作答、匯入快照、離線紀錄的內容、座位圖、出場頁</li>}
                  {!data.purgedAt && <li>報到站、工作人員連結、彩排分身</li>}
                  <li><b>中獎清冊上的姓名、員工編號、部門</b>（報稅要用的請先匯出）</li>
                </ul>
                <p className="muted" style={{ margin: 0 }}>會留下：活動、獎項、訂單、操作紀錄。活動會轉成只能查看。</p>
              </>
            )}
            {step === 'list' ? (
              <div className="row">
                <button className="danger" onClick={() => setStep('confirm')}>我了解，下一步</button>
                <button onClick={() => setStep('none')}>先不要</button>
              </div>
            ) : (
              <>
                <label className="stack" style={{ gap: 4 }}>
                  <span style={{ overflowWrap: 'anywhere' }}>請輸入活動名稱「{eventName}」來確認</span>
                  <input value={typed} disabled={busy} onChange={(e) => setTyped(e.target.value)} autoComplete="off" data-testid="delete-name" />
                </label>
                <div className="row">
                  <button className="danger" disabled={busy || typed !== eventName} onClick={remove} data-testid="delete-go">{busy ? '刪除中，請勿離開…' : '確定刪除'}</button>
                  <button disabled={busy} onClick={() => { setStep('none'); setTyped(''); }}>先不要</button>
                </div>
              </>
            )}
          </div>
        )
      )}
      {!data.canDelete && !allGone && <p className="muted" style={{ margin: 0 }}>只有擁有者可以提早刪除。</p>}

      {/* 名單刪了但授權還在（清冊還有姓名）時，仍要能關閉 */}
      {(!allGone || data.supportUntil) && (
        <div className="stack" data-testid="support-panel" style={{ borderTop: '1px solid var(--line, #ddd)', paddingTop: 12 }}>
          <h4 style={{ margin: 0 }}>支援模式</h4>
          {data.supportUntil ? (
            <>
              <p style={{ margin: 0 }} data-testid="support-on">已開啟到 {at(data.supportUntil)}：平台客服可以查看這場活動的名單與中獎資料（不能修改），每次查看都會記在操作紀錄。</p>
              <div className="row">
                <button disabled={busy} onClick={() => void run(async () => { await api(`/events/${eventId}/support`, { method: 'DELETE' }); setData((d) => (d ? { ...d, supportUntil: null } : d)); setNotice('支援模式已關閉。'); await load(); })}>現在關閉</button>
              </div>
            </>
          ) : data.canSupport ? (
            <>
              <p className="muted" style={{ margin: 0 }}>平台客服平常看不到名單。 <Help label="支援模式說明">需要協助查資料時開啟 24 小時，時間到自動關閉。</Help></p>
              <div className="row">
                <button disabled={busy} onClick={() => void run(async () => { const r = await api<{ until: string }>(`/events/${eventId}/support`, { method: 'POST', body: JSON.stringify({ hours: 24 }) }); setData((d) => (d ? { ...d, supportUntil: r.until } : d)); setNotice('支援模式已開啟 24 小時。'); await load(); })} data-testid="support-open">開啟支援模式 24 小時</button>
              </div>
            </>
          ) : (
            <p className="muted" style={{ margin: 0 }} data-testid="support-owner-only">平台客服平常看不到名單。只有擁有者可以開啟支援模式。</p>
          )}
        </div>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="notice" role="status">{notice}</p>}
    </section>
  );
}
