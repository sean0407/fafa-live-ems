import { taipeiToday } from './dates';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ADDONS, DISCOUNT_LABELS, LISTED_MAX, ntd, ORG_DISCOUNTS, TIERS, type DiscountKind, type OrgDiscount } from '@fafa/core';
import { api, ApiError } from './supabase';
import type { SiteStyle } from '@fafa/core/site-style';
import { PlatformAlerts } from './PlatformAlerts';
import { PlatformInquiries } from './PlatformInquiries';
import { PlatformSite } from './PlatformSite';
import { PlatformToday } from './PlatformToday';
import { useAsync } from './hooks';
import { STATUS_LABELS } from './event-row';

// 平台後台（AC-PLT-12、AC-PLT-14）：只有平台管理員進得來（伺服器每個請求都檢查）。
// 清單只有組織、活動、訂單與人數，沒有參加者的個資；「洽詢」有洽詢的人自己留的聯絡方式。

interface OrgRow { id: string; name: string; discount: OrgDiscount; owner_email: string | null; members: number; events: number }
interface EventRow { id: string; org_name: string; name: string; event_date: string; status: string; trial: boolean; attendee_limit: number | null; roster: number; walk_ins: number; usable_until: string | null; support_until: string | null; purged: boolean }
interface SupportView { attendees: { name: string; employeeNo: string | null; department: string | null; category: string; checkedIn: boolean }[]; winners: { prize: string; name: string | null; position: number }[]; total: number; truncated: boolean; event: { until: string } }
interface OrderRow {
  id: string; org_name: string; event_name: string; event_date: string; tier: string; addons: string[]; discount: DiscountKind | null;
  total: number; status: 'pending' | 'reported' | 'paid' | 'cancelled'; transfer_last5: string | null; created_at: string; confirmed_at: string | null;
}
interface TierRow { key: string; max_people: number; price: number; open: boolean; report: string | null; rehearsal_date: string | null; changed_at: string | null }
interface Overview { orgs: OrgRow[]; events: EventRow[]; orders: OrderRow[]; tiers: TierRow[]; /** 剛換版的幾秒內可能問到還沒有這一項的伺服器 */ site?: { style: SiteStyle; changed_at: string | null } }

const ORDER_STATUS = { pending: '等匯款', reported: '已回報末五碼', paid: '已付款', cancelled: '已取消' } as const;
const time = (iso: string) => new Date(iso).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
/** 伺服器最多列的筆數（已完成的訂單、活動）；到了就標示只列了一部分 */
const LIST_CAP = 500;
const WRAP = { overflowWrap: 'anywhere' } as const;
const tierLabel = (key: string) => TIERS.find((t) => t.key === key)?.label ?? key;
const addonNames = (keys: string[]) => ADDONS.filter((a) => keys.includes(a.key)).map((a) => a.label).join('、');

export function Platform() {
  const [data, setData] = useState<Overview | null>(null);
  const [notice, setNotice] = useState('');
  /** 正在確認的那一張：要確認收款，或要取消 */
  const [confirming, setConfirming] = useState<{ id: string; kind: 'paid' | 'cancel' } | null>(null);
  const [support, setSupport] = useState<{ id: string; view: SupportView } | null>(null);
  // 支援授權到期就把已載入的名單清掉；清單重讀後主辦已關閉的也清掉（授權結束後畫面上不留個資）
  useEffect(() => {
    if (!support) return;
    const ms = Date.parse(support.view.event.until) - Date.now();
    const t = setTimeout(() => setSupport(null), Math.max(ms, 0));
    return () => clearTimeout(t);
  }, [support]);
  useEffect(() => {
    if (support && data && !data.events.some((e) => e.id === support.id && e.support_until)) setSupport(null);
  }, [data, support]);
  const { error, busy, run } = useAsync();
  const alive = useRef(true);
  const errorRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  // 手機上操作的位置常在清單深處：出錯時把錯誤捲進畫面
  useEffect(() => { if (error) errorRef.current?.scrollIntoView({ block: 'center' }); }, [error]);

  const fetchOverview = useCallback(async () => {
    try {
      const next = await api<Overview>('/platform/overview');
      if (alive.current) setData(next);
    } catch (e) {
      // 權限被撤銷或換了登入帳號：清掉畫面上的平台資料
      if (e instanceof ApiError && (e.status === 401 || e.status === 403)) { setData(null); setConfirming(null); }
      throw e;
    }
  }, []);
  const load = useCallback(() => run(fetchOverview), [run, fetchOverview]);
  useEffect(() => { void load(); }, [load]);

  // 成功或失敗（例如別人剛處理過這張）都重新讀一次清單，不留過時的按鈕
  const act = (fn: () => Promise<string>) => run(async () => {
    setNotice('');
    let msg: string;
    try {
      msg = await fn();
    } catch (e) {
      setConfirming(null);
      await fetchOverview().catch(() => undefined);
      throw e;
    }
    if (!alive.current) return;
    setConfirming(null);
    try {
      await fetchOverview();
      setNotice(msg);
    } catch {
      throw new Error(`${msg}但清單沒有更新成功，請重新整理。`);
    }
  });

  const todo = data?.orders.filter((o) => o.status === 'pending' || o.status === 'reported') ?? [];
  const done = data?.orders.filter((o) => o.status === 'paid' || o.status === 'cancelled') ?? [];

  return (
    <main className="page">
      <header className="row" style={{ justifyContent: 'space-between' }}>
        <h1 style={{ margin: 0 }}>平台後台</h1>
        <a href="/app/" className="tap">回主辦後台</a>
      </header>
      {error && <p className="error" role="alert" ref={errorRef}>{error}</p>}
      {notice && <p className="notice" role="status">{notice}</p>}
      {!data && !error && <p className="muted" role="status">載入中…</p>}
      {data && (
        <>
          <PlatformToday />
          <PlatformInquiries />
          <PlatformAlerts />
          {data.site && <PlatformSite style={data.site.style} busy={busy} act={act} />}

          <section className="card stack" data-testid="platform-todo">
            <h2 style={{ margin: 0 }}>待確認的訂單（{todo.length}）</h2>
            {todo.length === 0 && <p className="muted" style={{ margin: 0 }}>沒有待確認的訂單。</p>}
            <ul className="stack" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
              {todo.map((o) => (
                <li key={o.id} className="stack" aria-label={`${o.org_name} ${o.event_name} 的訂單`} style={{ borderTop: '1px solid var(--line, #ddd)', paddingTop: 8 }}>
                  <strong style={WRAP}>{o.org_name}｜{o.event_name}（{o.event_date}）</strong>
                  <span style={WRAP}>{tierLabel(o.tier)}{o.addons.length ? `＋${addonNames(o.addons)}` : ''}{o.discount ? `｜${DISCOUNT_LABELS[o.discount]}` : ''}</span>
                  <span style={WRAP}>應收 <strong>{ntd(o.total)}</strong>｜{ORDER_STATUS[o.status]}{o.transfer_last5 ? `，末五碼 ${o.transfer_last5}` : ''}｜下單 {time(o.created_at)}</span>
                  {confirming?.id === o.id && confirming.kind === 'paid' ? (
                    <div className="warn stack" role="alertdialog" aria-label="確認收款">
                      <span style={WRAP}>確認已經收到 {ntd(o.total)}（末五碼 {o.transfer_last5}）？確認後活動馬上開通，不能從這裡撤回。</span>
                      <div className="row">
                        <button className="primary" disabled={busy} onClick={() => void act(async () => {
                          // 帶畫面上看到的末五碼：主辦剛好更正過，伺服器會擋下
                          await api(`/platform/orders/${o.id}/confirm`, { method: 'POST', body: JSON.stringify({ last5: o.transfer_last5 }) });
                          return `已確認收款，「${o.event_name}」已開通。`;
                        })}>確定已收款並開通</button>
                        <button disabled={busy} autoFocus onClick={() => setConfirming(null)}>先不要</button>
                      </div>
                    </div>
                  ) : confirming?.id === o.id && confirming.kind === 'cancel' ? (
                    <div className="warn stack" role="alertdialog" aria-label="確認取消訂單">
                      <span style={WRAP}>
                        取消「{o.org_name}｜{o.event_name}」的訂單（{ntd(o.total)}）？
                        {o.status === 'reported' ? <strong>主辦已回報匯款（末五碼 {o.transfer_last5}），取消前請先確認款項與退款。試用已滿 30 天的活動，取消後 7 天會自動刪除，請告訴主辦。</strong> : '主辦要重新下單才能開通。'}
                      </span>
                      <div className="row">
                        <button className="danger" disabled={busy} onClick={() => void act(async () => {
                          await api(`/platform/orders/${o.id}/cancel`, { method: 'POST' });
                          return '訂單已取消。';
                        })}>確定取消訂單</button>
                        <button disabled={busy} autoFocus onClick={() => setConfirming(null)}>先不要</button>
                      </div>
                    </div>
                  ) : (
                    <div className="row">
                      {o.status === 'reported'
                        ? <button className="primary" disabled={busy} onClick={() => setConfirming({ id: o.id, kind: 'paid' })}>確認收款…</button>
                        : <span className="muted">等主辦回報匯款末五碼</span>}
                      <button disabled={busy} onClick={() => setConfirming({ id: o.id, kind: 'cancel' })}>取消訂單…</button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </section>

          <section className="card stack" data-testid="platform-tiers">
            <h2 style={{ margin: 0 }}>人數級距的開放</h2>
            <p className="muted" style={{ margin: 0 }}>壓測與實機彩排都通過的級距才開放；沒開放時，{LISTED_MAX} 人以內顯示「請洽詢」，超過的顯示「客製洽談」、不顯示價格。開放後，所有主辦都看得到那一級的價格，下單金額也固定是這個價格。</p>
            <ul className="stack" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
              {data.tiers.map((t) => <TierItem key={t.key} tier={t} busy={busy} act={act} />)}
            </ul>
          </section>

          <section className="card stack" data-testid="platform-orgs">
            <h2 style={{ margin: 0 }}>組織（{data.orgs.length}）</h2>
            <p className="muted" style={{ margin: 0 }}>改折扣只影響之後的新訂單；已經下的訂單要取消重下才會套用。</p>
            <ul className="stack" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
              {data.orgs.map((o) => (
                <li key={o.id} className="row" aria-label={o.name} style={{ justifyContent: 'space-between', borderTop: '1px solid var(--line, #ddd)', paddingTop: 8 }}>
                  <span style={{ overflowWrap: 'anywhere' }}><strong>{o.name}</strong><br /><span className="muted">{o.owner_email ?? '（沒有擁有者）'}・成員 {o.members}・活動 {o.events}</span></span>
                  <label className="side-label">
                    <span>折扣</span>
                    <select value={o.discount} disabled={busy} aria-label={`${o.name} 的折扣`} onChange={(e) => {
                      // 先記下選的值：送出與成功訊息用同一個（受控的下拉選單之後可能先跳回原值）
                      const picked = e.target.value as OrgDiscount;
                      void act(async () => {
                        await api(`/platform/orgs/${o.id}/discount`, { method: 'POST', body: JSON.stringify({ discount: picked }) });
                        return `「${o.name}」的折扣已改為：${ORG_DISCOUNTS[picked].label}。`;
                      });
                    }}>
                      {(Object.keys(ORG_DISCOUNTS) as OrgDiscount[]).map((k) => <option key={k} value={k}>{ORG_DISCOUNTS[k].label}</option>)}
                    </select>
                  </label>
                </li>
              ))}
            </ul>
          </section>

          <section className="card stack" data-testid="platform-events">
            <h2 style={{ margin: 0 }}>活動（{data.events.length >= LIST_CAP ? `最近 ${LIST_CAP} 場` : data.events.length}）</h2>
            <ul className="stack" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
              {data.events.map((e) => (
                <li key={e.id} className="stack" style={{ gap: 2, borderTop: '1px solid var(--line, #ddd)', paddingTop: 8 }}>
                  <strong style={{ overflowWrap: 'anywhere' }}>{e.name}</strong>
                  <span className="muted" style={{ overflowWrap: 'anywhere' }}>
                    {e.org_name}・{e.event_date}・{STATUS_LABELS[e.status] ?? e.status}・{e.trial ? '試用' : `已開通（上限 ${e.attendee_limit ?? '?'} 人）`}・名單 {e.roster} 人{e.walk_ins ? `＋現場新增 ${e.walk_ins} 人` : ''}
                    {e.usable_until ? `・可用到 ${time(new Date(Date.parse(e.usable_until) - 60_000).toISOString())}` : ''}
                    {e.purged ? '・個資已刪除' : ''}
                  </span>
                  {e.support_until && (
                    <div className="row" data-testid="support-row">
                      <span className="warn-text">主辦開了支援模式，到 {time(e.support_until)}</span>
                      {support?.id === e.id ? <button onClick={() => setSupport(null)}>收起</button> : (
                        <button disabled={busy} onClick={() => void run(async () => {
                          setSupport({ id: e.id, view: await api<SupportView>(`/platform/events/${e.id}/support`) });
                        })} data-testid="support-view">查看名單（會記錄）</button>
                      )}
                    </div>
                  )}
                  {support?.id === e.id && e.support_until && (
                    <div className="stack" data-testid="support-data" style={{ gap: 4 }}>
                      <span className="muted">唯讀。每次查看都記在主辦的操作紀錄。</span>
                      <div className="table-wrap">
                        <table>
                          <thead><tr><th>姓名</th><th>員工編號</th><th>部門</th><th>報到</th></tr></thead>
                          <tbody>
                            {support.view.attendees.map((a, i) => (
                              <tr key={i}><td>{a.name}</td><td>{a.employeeNo ?? ''}</td><td>{a.department ?? ''}</td><td>{a.checkedIn ? '已報到' : ''}</td></tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                      {support.view.truncated && <span className="muted">名單共 {support.view.total} 位，這裡只列出前 5000 位。</span>}
                      <strong>得獎者（已揭曉，{support.view.winners.length}）</strong>
                      <ul style={{ margin: 0, paddingLeft: 20 }}>
                        {support.view.winners.map((w, i) => <li key={i} style={{ overflowWrap: 'anywhere' }}>{w.prize}・第 {w.position} 位・{w.name ?? '（姓名已刪除）'}</li>)}
                      </ul>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </section>

          <section className="card stack">
            <h2 style={{ margin: 0 }}>已付款與已取消的訂單（{done.length >= LIST_CAP ? `最近 ${LIST_CAP} 張` : done.length}）</h2>
            <ul className="stack" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
              {done.map((o) => (
                <li key={o.id} style={{ borderTop: '1px solid var(--line, #ddd)', paddingTop: 8, overflowWrap: 'anywhere' }}>
                  {o.org_name}｜{o.event_name}｜{tierLabel(o.tier)}｜{ntd(o.total)}｜{ORDER_STATUS[o.status]}{o.confirmed_at ? `（${time(o.confirmed_at)}）` : ''}
                </li>
              ))}
            </ul>
          </section>
        </>
      )}
    </main>
  );
}

function TierItem({ tier, busy, act }: { tier: TierRow; busy: boolean; act: (fn: () => Promise<string>) => Promise<void> }) {
  const [report, setReport] = useState('');
  const [date, setDate] = useState('');
  const [closing, setClosing] = useState(false);
  const label = tierLabel(tier.key);
  return (
    <li className="stack" aria-label={label} style={{ borderTop: '1px solid var(--line, #ddd)', paddingTop: 8 }}>
      <span><strong>{label}</strong>｜{ntd(tier.price)}｜{tier.open ? '已開放' : '未開放'}</span>
      {tier.open ? (
        <>
          <span className="muted" style={{ overflowWrap: 'anywhere' }}>依據：{tier.report}・實機彩排 {tier.rehearsal_date}</span>
          {closing ? (
            <div className="warn stack" role="alertdialog" aria-label="確認關閉級距">
              <span>關閉後就不能線上下單；已經下的訂單不受影響。</span>
              <div className="row">
                <button className="danger" disabled={busy} onClick={() => void act(async () => {
                  setClosing(false);
                  await api(`/platform/tiers/${tier.key}`, { method: 'POST', body: JSON.stringify({ open: false }) });
                  return `「${label}」已關閉，不能線上下單。`;
                })}>確定關閉</button>
                <button disabled={busy} autoFocus onClick={() => setClosing(false)}>先不要</button>
              </div>
            </div>
          ) : (
            <div className="row"><button disabled={busy} onClick={() => setClosing(true)}>關閉…</button></div>
          )}
        </>
      ) : (
        <form className="stack" onSubmit={(e) => { e.preventDefault(); void act(async () => {
          await api(`/platform/tiers/${tier.key}`, { method: 'POST', body: JSON.stringify({ open: true, report, rehearsalDate: date }) });
          return `「${label}」已開放自助下單。`;
        }); }}>
          <label className="stack" style={{ gap: 4 }}>
            <span>壓測報告（名稱或連結）</span>
            <input required maxLength={300} value={report} onChange={(e) => setReport(e.target.value)} />
          </label>
          <label className="stack" style={{ gap: 4 }}>
            <span>實機彩排日期（已經做過的）</span>
            <input type="date" required value={date} max={taipeiToday()} onChange={(e) => setDate(e.target.value)} />
          </label>
          <div className="row"><button className="primary" type="submit" disabled={busy}>開放這個級距</button></div>
        </form>
      )}
    </li>
  );
}
